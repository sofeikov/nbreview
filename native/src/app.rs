//! The review window: the pull request bar, the file list and the diff of the selected file,
//! with review threads and the comment box drawn inside the diff.

use crate::core::anchor::{self, NewThread, Side};
use crate::core::diff::CellStatus;
use crate::core::notebook::{CellType, OutputKind};
use crate::github::{GitHub, PrFile, PrInfo, ReviewEvent, ReviewThreads, Thread};
use crate::model::{self, FileBody, FileData, ThreadSpot};
use gpui_kit::component::{
    ActiveTheme as _, Sizable as _, StyledExt as _,
    button::{Button, ButtonVariants as _},
    checkbox::Checkbox,
    diff::{Diff, DiffAnnotation, DiffFile, DiffLinePosition, DiffLineRange, DiffMode, DiffSide, DiffState},
    h_flex,
    input::{Textarea, TextareaState},
    tag::Tag,
    text::TextView,
    v_flex,
};
use gpui_kit::*;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::component::Disableable as _;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;

/// What the annotation slots of the diff hold.
#[derive(Clone)]
enum Note {
    Threads(Vec<Thread>),
    /// A markdown cell's rendered head (or removed base) version.
    Rendered(String),
    Outputs(Vec<OutputKind>),
    Composer,
}

struct Composer {
    range: DiffLineRange,
    input: Entity<TextareaState>,
}

pub struct ReviewApp {
    gh: Option<Arc<GitHub>>,
    pr: Option<PrInfo>,
    files: Vec<PrFile>,
    threads: ReviewThreads,
    selected: Option<usize>,
    loaded: HashMap<String, Rc<FileData>>,
    diff: Option<Entity<DiffState>>,
    mode: DiffMode,
    composer: Option<Composer>,
    status: SharedString,
    /// A lasting warning shown in the pull request bar.
    notice: SharedString,
    busy: bool,
    /// The diff to scroll back to its first file once it has been laid out. Annotation cards
    /// grow rows after the first measure, which leaves a fresh list scrolled part way down.
    scroll_to_top: Option<String>,
}

impl ReviewApp {
    /// Opens a pull request: `gh` and the `owner/repo#N` it names.
    pub fn for_pr(gh: Arc<GitHub>, owner: String, repo: String, number: u64, cx: &mut Context<Self>) -> Self {
        let mut this = Self::empty(Some(gh.clone()));
        this.status = format!("Loading {owner}/{repo}#{number}…").into();
        this.busy = true;
        cx.spawn(async move |this, cx| {
            let result = cx
                .background_spawn(async move {
                    let pr = gh.get_pr(&owner, &repo, number)?;
                    let files = gh.list_files(&pr)?;
                    // Without GraphQL, posted comments still show, read through REST.
                    let (threads, note) = match gh.get_threads(&pr) {
                        Ok(t) => (t, None),
                        Err(e) => {
                            log::warn!("GraphQL failed, reading comments through REST: {e:#}");
                            (gh.get_threads_rest(&pr)?, Some("Comments are read-only: GitHub's GraphQL API isn't reachable.".to_string()))
                        }
                    };
                    anyhow::Ok((pr, files, threads, note))
                })
                .await;
            this.update(cx, |this, cx| {
                this.busy = false;
                match result {
                    Ok((pr, files, threads, note)) => {
                        this.status = "".into();
                        this.notice = note.unwrap_or_default().into();
                        this.pr = Some(pr);
                        this.files = files;
                        this.threads = threads;
                        if !this.files.is_empty() {
                            this.select(0, cx);
                        }
                    }
                    Err(e) => this.status = format!("Couldn't load the pull request: {e:#}").into(),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        this
    }

    /// Shows one local notebook pair, without GitHub.
    pub fn for_local(data: FileData, cx: &mut Context<Self>) -> Self {
        let mut this = Self::empty(None);
        this.files = vec![data.file.clone()];
        this.loaded.insert(data.file.filename.clone(), Rc::new(data));
        this.select(0, cx);
        this
    }

    fn empty(gh: Option<Arc<GitHub>>) -> Self {
        Self {
            gh,
            pr: None,
            files: Vec::new(),
            threads: ReviewThreads::default(),
            selected: None,
            loaded: HashMap::new(),
            diff: None,
            mode: DiffMode::Split,
            composer: None,
            status: "".into(),
            notice: "".into(),
            busy: false,
            scroll_to_top: None,
        }
    }

    fn current(&self) -> Option<Rc<FileData>> {
        let file = self.files.get(self.selected?)?;
        self.loaded.get(&file.filename).cloned()
    }

    fn select(&mut self, ix: usize, cx: &mut Context<Self>) {
        self.selected = Some(ix);
        self.composer = None;
        let file = self.files[ix].clone();
        if self.loaded.contains_key(&file.filename) {
            self.show_diff(cx);
            return;
        }
        self.diff = None;
        let (Some(gh), Some(pr)) = (self.gh.clone(), self.pr.clone()) else { return };
        self.status = format!("Loading {}…", file.filename).into();
        cx.spawn(async move |this, cx| {
            let name = file.filename.clone();
            let result = cx.background_spawn(async move { FileData::load(&gh, &pr, file) }).await;
            this.update(cx, |this, cx| {
                match result {
                    Ok(data) => {
                        this.status = "".into();
                        this.loaded.insert(name.clone(), Rc::new(data));
                        if this.selected.and_then(|i| this.files.get(i)).is_some_and(|f| f.filename == name) {
                            this.show_diff(cx);
                        }
                    }
                    Err(e) => this.status = format!("Couldn't load {name}: {e:#}").into(),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn show_diff(&mut self, cx: &mut Context<Self>) {
        let Some(data) = self.current() else { return };
        let mut files = DiffFile::parse(&data.patch_text()).unwrap_or_default();
        if let FileBody::Notebook { head, .. } = &data.body {
            let lang = head.language.clone();
            files = files
                .into_iter()
                .map(|f| {
                    let is_md = data.pair_by_diff_path(f.path()).is_some_and(|p| p.cell().cell_type == CellType::Markdown);
                    f.with_language(if is_md { "markdown".to_string() } else { lang.clone() })
                })
                .collect();
        }
        let mode = self.mode;
        let state = cx.new(|cx| DiffState::new(files, cx).with_mode(mode));
        // Unchanged cells start folded, so the changes stand out.
        if let FileBody::Notebook { pairs, .. } = &data.body {
            let folded: Vec<String> = pairs.iter().filter(|p| p.status == CellStatus::Unchanged).map(|p| model::cell_diff_path(p.cell())).collect();
            state.update(cx, |s, cx| {
                for path in &folded {
                    s.set_file_collapsed(path, true, cx);
                }
            });
        }
        self.scroll_to_top = state.read(cx).files().first().map(|f| f.path().to_string());
        self.diff = Some(state);
        cx.notify();
    }

    fn set_mode(&mut self, mode: DiffMode, cx: &mut Context<Self>) {
        self.mode = mode;
        if let Some(diff) = &self.diff {
            diff.update(cx, |s, cx| s.set_mode(mode, cx));
        }
        cx.notify();
    }

    fn open_composer(&mut self, range: DiffLineRange, window: &mut Window, cx: &mut Context<Self>) {
        let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(3, 12).placeholder("Leave a comment"));
        input.update(cx, |_, cx| cx.notify());
        window.focus(&input.focus_handle(cx), cx);
        self.composer = Some(Composer { range, input });
        cx.notify();
    }

    /// The GitHub comment for the composer's text, planned like the VS Code extension plans it.
    fn plan(&self, data: &FileData, range: &DiffLineRange, text: &str) -> Option<NewThread> {
        let side = match range.side() {
            DiffSide::Original => Side::Left,
            DiffSide::Modified => Side::Right,
        };
        let (start, end) = (range.start().min(range.end()), range.start().max(range.end()));
        match &data.body {
            FileBody::Text => Some(NewThread {
                path: data.file.filename.clone(),
                side,
                line: Some(end),
                start_line: (start != end).then_some(start),
                body: text.to_string(),
            }),
            FileBody::Notebook { .. } => {
                let pair = data.pair_by_diff_path(range.path())?;
                let cell = match side {
                    Side::Left => pair.base.as_ref()?,
                    Side::Right => pair.head.as_ref()?,
                };
                Some(anchor::plan_cell_comment(&data.file.filename, cell, side, start - 1, end - 1, &data.commentable, text))
            }
        }
    }

    fn add_comment(&mut self, cx: &mut Context<Self>) {
        let (Some(gh), Some(pr), Some(data), Some(composer)) = (self.gh.clone(), self.pr.clone(), self.current(), self.composer.as_ref()) else {
            self.status = "Comments need a pull request: this is a local comparison.".into();
            cx.notify();
            return;
        };
        let text = composer.input.read(cx).value().to_string();
        if text.trim().is_empty() {
            return;
        }
        let Some(thread) = self.plan(&data, &composer.range, &text) else { return };
        let pending = self.threads.pending_review_id.clone();
        self.busy = true;
        self.status = "Adding the comment to your pending review…".into();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = cx
                .background_spawn(async move {
                    gh.add_pending_comment(&pr, pending, &thread)?;
                    gh.get_threads(&pr)
                })
                .await;
            this.update(cx, |this, cx| {
                this.busy = false;
                match result {
                    Ok(threads) => {
                        this.threads = threads;
                        this.composer = None;
                        this.status = "".into();
                    }
                    Err(e) => this.status = format!("Couldn't add the comment: {e:#}").into(),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn submit(&mut self, event: Option<ReviewEvent>, cx: &mut Context<Self>) {
        let (Some(gh), Some(pr)) = (self.gh.clone(), self.pr.clone()) else { return };
        let pending = self.threads.pending_review_id.clone();
        self.busy = true;
        self.status = match event {
            Some(_) => "Submitting the review…".into(),
            None => "Discarding the pending review…".into(),
        };
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = cx
                .background_spawn(async move {
                    match (event, pending.as_deref()) {
                        (Some(event), pending) => gh.submit_review(&pr, pending, event, "")?,
                        (None, Some(id)) => gh.discard_review(id)?,
                        (None, None) => {}
                    }
                    gh.get_threads(&pr)
                })
                .await;
            this.update(cx, |this, cx| {
                this.busy = false;
                match result {
                    Ok(threads) => {
                        this.threads = threads;
                        this.status = match event {
                            Some(_) => "Review submitted.".into(),
                            None => "Pending review discarded.".into(),
                        };
                    }
                    Err(e) => this.status = format!("{e:#}").into(),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn toggle_viewed(&mut self, path: String, viewed: bool, cx: &mut Context<Self>) {
        let (Some(gh), Some(pr)) = (self.gh.clone(), self.pr.clone()) else { return };
        self.threads.viewed.insert(path.clone(), viewed);
        cx.notify();
        cx.spawn(async move |this, cx| {
            let p = path.clone();
            let result = cx.background_spawn(async move { gh.set_viewed(&pr, &p, viewed) }).await;
            if let Err(e) = result {
                this.update(cx, |this, cx| {
                    this.threads.viewed.insert(path, !viewed);
                    this.status = format!("Couldn't mark the file: {e:#}").into();
                    cx.notify();
                })
                .ok();
            }
        })
        .detach();
    }

    fn pending_count(&self) -> usize {
        self.threads.threads.iter().flat_map(|t| &t.comments).filter(|c| c.pending).count()
    }

    fn threads_of(&self, path: &str) -> Vec<&Thread> {
        self.threads.threads.iter().filter(|t| t.path == path).collect()
    }

    fn render_bar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let pending = self.pending_count();
        let (title, sub) = match &self.pr {
            Some(pr) => (
                format!("{} #{}", pr.title, pr.number),
                format!("{}/{} · {} wants to merge {} into {}", pr.owner, pr.repo, pr.author, pr.head_ref, pr.base_ref),
            ),
            None => ("Local comparison".to_string(), self.files.first().map(|f| f.filename.clone()).unwrap_or_default()),
        };
        let author = self.threads.viewer_is_author;
        h_flex()
            .px_4()
            .py_2()
            .gap_3()
            .border_b_1()
            .border_color(theme.border)
            .bg(theme.title_bar)
            .child(
                v_flex()
                    .flex_1()
                    .child(div().font_semibold().child(title))
                    .child(div().text_xs().text_color(theme.muted_foreground).child(sub))
                    .when(!self.notice.is_empty(), |el| el.child(div().text_xs().truncate().text_color(theme.warning).child(self.notice.clone()))),
            )
            .when(self.pr.is_some(), |el| {
                el.when(pending > 0, |el| {
                    el.child(Tag::warning().small().child(format!("{pending} pending")))
                        .child(Button::new("discard").small().ghost().label("Discard").disabled(self.busy).on_click(cx.listener(|this, _, _, cx| this.submit(None, cx))))
                })
                .child(Button::new("comment").small().outline().label("Comment").disabled(self.busy || pending == 0).on_click(cx.listener(|this, _, _, cx| this.submit(Some(ReviewEvent::Comment), cx))))
                .child(
                    Button::new("changes")
                        .small()
                        .outline()
                        .label("Request changes")
                        .disabled(self.busy || author)
                        .on_click(cx.listener(|this, _, _, cx| this.submit(Some(ReviewEvent::RequestChanges), cx))),
                )
                .child(
                    Button::new("approve")
                        .small()
                        .primary()
                        .label("Approve")
                        .disabled(self.busy || author)
                        .on_click(cx.listener(|this, _, _, cx| this.submit(Some(ReviewEvent::Approve), cx))),
                )
            })
    }

    fn render_files(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let viewed_count = self.files.iter().filter(|f| self.threads.viewed.get(&f.filename) == Some(&true)).count();
        v_flex()
            .w(px(300.))
            .h_full()
            .border_r_1()
            .border_color(theme.sidebar_border)
            .bg(theme.sidebar)
            .child(
                h_flex()
                    .px_3()
                    .py_2()
                    .justify_between()
                    .text_xs()
                    .text_color(theme.muted_foreground)
                    .child(format!("{} files", self.files.len()))
                    .when(self.pr.is_some(), |el| el.child(format!("{viewed_count} viewed"))),
            )
            .child(
                v_flex().id("files").flex_1().overflow_y_scroll().children(self.files.iter().enumerate().map(|(ix, f)| {
                    let selected = self.selected == Some(ix);
                    let viewed = self.threads.viewed.get(&f.filename) == Some(&true);
                    let comments = self.threads_of(&f.filename).len();
                    let (letter, color) = match f.status.as_str() {
                        "added" => ("A", theme.green),
                        "removed" => ("D", theme.red),
                        "renamed" => ("R", theme.info),
                        _ => ("M", theme.warning),
                    };
                    let path = f.filename.clone();
                    let (dir, name) = match f.filename.rsplit_once('/') {
                        Some((d, n)) => (format!("{d}/"), n.to_string()),
                        None => (String::new(), f.filename.clone()),
                    };
                    h_flex()
                        .id(("file", ix))
                        .px_3()
                        .py_1()
                        .gap_2()
                        .cursor_pointer()
                        .when(selected, |el| el.bg(theme.sidebar_accent))
                        .hover(|el| el.bg(theme.list_hover))
                        .on_click(cx.listener(move |this, _, _, cx| this.select(ix, cx)))
                        .when(self.pr.is_some(), |el| {
                            el.child(Checkbox::new(("viewed", ix)).checked(viewed).on_click(cx.listener(move |this, checked: &bool, _, cx| {
                                this.toggle_viewed(path.clone(), *checked, cx)
                            })))
                        })
                        .child(div().text_xs().font_semibold().text_color(color).child(letter))
                        .child(
                            v_flex()
                                .flex_1()
                                .overflow_hidden()
                                .child(div().text_sm().truncate().when(viewed, |el| el.text_color(theme.muted_foreground)).child(name))
                                .when(!dir.is_empty(), |el| el.child(div().text_xs().truncate().text_color(theme.muted_foreground).child(dir))),
                        )
                        .when(comments > 0, |el| el.child(Tag::secondary().xsmall().child(format!("💬 {comments}"))))
                        .child(div().text_xs().text_color(theme.green).child(format!("+{}", f.additions)))
                        .child(div().text_xs().text_color(theme.red).child(format!("−{}", f.deletions)))
                })),
            )
    }

    /// The annotations of the current file and what each one shows.
    fn notes(&self, data: &FileData) -> (Vec<DiffAnnotation>, HashMap<SharedString, Note>, Vec<Thread>) {
        let mut annotations = Vec::new();
        let mut notes: HashMap<SharedString, Note> = HashMap::new();
        let mut unplaced = Vec::new();
        let mut by_spot: Vec<(ThreadSpot, Vec<Thread>)> = Vec::new();
        for t in self.threads_of(&data.file.filename) {
            match data.locate(t) {
                Some(spot) => match by_spot.iter_mut().find(|(s, _)| *s == spot) {
                    Some((_, list)) => list.push(t.clone()),
                    None => by_spot.push((spot, vec![t.clone()])),
                },
                None => unplaced.push(t.clone()),
            }
        }
        if let Some(md) = &data.rendered {
            let id: SharedString = "md-file".into();
            annotations.push(DiffAnnotation::file(id.clone(), data.file.filename.clone()));
            notes.insert(id, Note::Rendered(md.clone()));
        }
        if let FileBody::Notebook { pairs, .. } = &data.body {
            for p in pairs {
                let cell = p.cell();
                let path = model::cell_diff_path(cell);
                if cell.cell_type == CellType::Markdown && !cell.source.is_empty() {
                    let id: SharedString = format!("md-{path}").into();
                    annotations.push(DiffAnnotation::file(id.clone(), path.clone()));
                    notes.insert(id, Note::Rendered(cell.source.join("\n")));
                }
                if !cell.outputs.is_empty() && !cell.source.is_empty() {
                    let id: SharedString = format!("out-{path}").into();
                    let side = if p.head.is_some() { DiffSide::Modified } else { DiffSide::Original };
                    annotations.push(DiffAnnotation::line(id.clone(), DiffLinePosition::new(path.clone(), side, cell.source.len())));
                    notes.insert(id, Note::Outputs(cell.outputs.iter().map(|o| o.kind.clone()).collect()));
                }
            }
        }
        for (i, (spot, threads)) in by_spot.into_iter().enumerate() {
            let id: SharedString = format!("threads-{i}").into();
            annotations.push(match spot {
                ThreadSpot::Line { diff_path, side, line } => {
                    let side = if side == Side::Left { DiffSide::Original } else { DiffSide::Modified };
                    DiffAnnotation::line(id.clone(), DiffLinePosition::new(diff_path, side, line))
                }
                ThreadSpot::File { diff_path } => DiffAnnotation::file(id.clone(), diff_path),
            });
            notes.insert(id, Note::Threads(threads));
        }
        if let Some(c) = &self.composer {
            let id: SharedString = "composer".into();
            let pos = DiffLinePosition::new(c.range.path().clone(), c.range.side(), c.range.start().max(c.range.end()));
            annotations.push(DiffAnnotation::line(id.clone(), pos));
            notes.insert(id, Note::Composer);
        }
        (annotations, notes, unplaced)
    }

    fn render_main(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let theme = cx.theme().clone();
        let (Some(data), Some(diff)) = (self.current(), self.diff.clone()) else {
            return v_flex().flex_1().items_center().justify_center().text_color(theme.muted_foreground).child(self.status.clone()).into_any_element();
        };
        if let Some(first) = self.scroll_to_top.take() {
            let target = diff.downgrade();
            window.on_next_frame(move |window, _| {
                window.on_next_frame(move |_, cx| {
                    target.update(cx, |s, cx| s.scroll_to_file(&first, cx)).ok();
                });
            });
        }
        let (annotations, notes, unplaced) = self.notes(&data);
        let notes = Rc::new(notes);
        let composer_input = self.composer.as_ref().map(|c| c.input.clone());
        let view = cx.entity().downgrade();
        let render_note = {
            let notes = notes.clone();
            let view = view.clone();
            move |a: &DiffAnnotation, _: &mut Window, cx: &mut App| -> AnyElement {
                let theme = cx.theme().clone();
                match notes.get(&SharedString::from(a.id().to_string())).or_else(|| notes.get(&id_name(a.id()))) {
                    Some(Note::Threads(threads)) => v_flex().gap_2().p_2().children(threads.iter().map(|t| render_thread(t, &theme))).into_any_element(),
                    Some(Note::Rendered(md)) => div()
                        .m_2()
                        .p_3()
                        .rounded_md()
                        .border_1()
                        .border_color(theme.border)
                        .bg(theme.background)
                        .child(TextView::markdown(a.id().clone(), md.clone()).selectable(true).w_full())
                        .into_any_element(),
                    Some(Note::Outputs(outputs)) => render_outputs(a.id(), outputs, &theme),
                    Some(Note::Composer) => match &composer_input {
                        Some(input) => {
                            let (add, cancel) = (view.clone(), view.clone());
                            v_flex()
                                .m_2()
                                .p_2()
                                .gap_2()
                                .rounded_md()
                                .border_1()
                                .border_color(theme.primary)
                                .bg(theme.background)
                                .child(Textarea::new(input))
                                .child(
                                    h_flex()
                                        .gap_2()
                                        .justify_end()
                                        .child(Button::new("cancel").small().ghost().label("Cancel").on_click(move |_, _, cx| {
                                            cancel.update(cx, |this, cx| {
                                                this.composer = None;
                                                cx.notify();
                                            })
                                            .ok();
                                        }))
                                        .child(Button::new("add").small().primary().label("Add review comment").on_click(move |_, _, cx| {
                                            add.update(cx, |this, cx| this.add_comment(cx)).ok();
                                        })),
                                )
                                .into_any_element()
                        }
                        None => div().into_any_element(),
                    },
                    None => div().into_any_element(),
                }
            }
        };
        let header_data = data.clone();
        let mode = self.mode;
        let file = data.file.clone();
        v_flex()
            .flex_1()
            .h_full()
            .overflow_hidden()
            .child(
                h_flex()
                    .px_4()
                    .py_2()
                    .gap_2()
                    .border_b_1()
                    .border_color(theme.border)
                    .child(div().flex_1().font_semibold().text_sm().child(file.filename.clone()))
                    .when(!self.status.is_empty(), |el| el.child(div().text_xs().text_color(theme.muted_foreground).child(self.status.clone())))
                    .child(
                        Button::new("mode")
                            .small()
                            .ghost()
                            .label(if mode == DiffMode::Split { "Unified" } else { "Side by side" })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.set_mode(if mode == DiffMode::Split { DiffMode::Unified } else { DiffMode::Split }, cx)
                            })),
                    ),
            )
            .when(!unplaced.is_empty(), |el| {
                el.child(
                    v_flex()
                        .id("file-threads")
                        .max_h(px(220.))
                        .overflow_y_scroll()
                        .p_2()
                        .gap_2()
                        .border_b_1()
                        .border_color(theme.border)
                        .children(unplaced.iter().map(|t| render_thread(t, &theme))),
                )
            })
            .child({
                let on_add = view.clone();
                Diff::new(&diff)
                    .flex_1()
                    .syntax_highlight(true)
                    .soft_wrap(true)
                    .sticky_header(true)
                    .annotations(annotations)
                    .render_annotation(render_note)
                    .render_header(move |f, _, cx| render_header(&header_data, f, cx))
                    .on_add_annotation(move |range, window, cx| {
                        on_add.update(cx, |this, cx| this.open_composer(range.clone(), window, cx)).ok();
                    })
            })
            .into_any_element()
    }
}

/// The id of an annotation as text, for looking up what it shows.
fn id_name(id: &ElementId) -> SharedString {
    match id {
        ElementId::Name(n) => n.clone(),
        other => other.to_string().into(),
    }
}

fn render_header(data: &FileData, f: &DiffFile, cx: &mut App) -> AnyElement {
    let theme = cx.theme().clone();
    let Some(pair) = data.pair_by_diff_path(f.path()) else {
        return div().px_3().py_1().font_semibold().text_sm().child(f.path().clone()).into_any_element();
    };
    let cell = pair.cell();
    let tag = match pair.status {
        CellStatus::Added => Tag::success(),
        CellStatus::Removed => Tag::danger(),
        CellStatus::Modified => Tag::warning(),
        CellStatus::Unchanged => Tag::secondary(),
    };
    let mut what = model::status_label(pair.status).to_string();
    if !pair.source_changed && pair.outputs_changed {
        what = "outputs changed".into();
    }
    h_flex()
        .px_3()
        .py_1()
        .gap_2()
        .text_sm()
        .child(div().font_semibold().child(format!("Cell {}", cell.index + 1)))
        .child(div().text_color(theme.muted_foreground).child(cell.cell_type.label()))
        .child(tag.xsmall().child(what))
        .when(pair.moved, |el| el.child(Tag::info().xsmall().child("moved")))
        .when_some(cell.execution_count, |el, n| el.child(div().text_xs().text_color(theme.muted_foreground).child(format!("[{n}]"))))
        .child(div().text_xs().text_color(theme.muted_foreground).child(cell.id.clone()))
        .into_any_element()
}

fn render_thread(t: &Thread, theme: &gpui_kit::component::Theme) -> AnyElement {
    v_flex()
        .p_2()
        .gap_2()
        .rounded_md()
        .border_1()
        .border_color(theme.border)
        .bg(theme.background)
        .when(t.is_resolved || t.is_outdated, |el| {
            el.child(
                h_flex()
                    .gap_1()
                    .when(t.is_resolved, |el| el.child(Tag::success().xsmall().child("resolved")))
                    .when(t.is_outdated, |el| el.child(Tag::secondary().xsmall().child("outdated"))),
            )
        })
        .children(t.comments.iter().enumerate().map(|(i, c)| {
            let (_, text) = anchor::parse_body(&c.body);
            v_flex()
                .gap_1()
                .when(i > 0, |el| el.pt_2().border_t_1().border_color(theme.border))
                .child(
                    h_flex()
                        .gap_2()
                        .text_xs()
                        .child(div().font_semibold().child(c.author.clone()))
                        .child(div().text_color(theme.muted_foreground).child(c.created_at.get(..10).unwrap_or_default().to_string()))
                        .when(c.pending, |el| el.child(Tag::warning().xsmall().child("pending"))),
                )
                .child(TextView::markdown(SharedString::from(format!("c-{}-{}", t.path, c.created_at)), text).selectable(true))
        }))
        .into_any_element()
}

fn render_outputs(id: &ElementId, outputs: &[OutputKind], theme: &gpui_kit::component::Theme) -> AnyElement {
    v_flex()
        .m_2()
        .gap_2()
        .children(outputs.iter().enumerate().map(|(i, o)| match o {
            OutputKind::Text { label, lines } => v_flex()
                .p_2()
                .rounded_md()
                .bg(theme.muted)
                .child(div().text_xs().text_color(theme.muted_foreground).child(label.clone()))
                .child(div().font_family("monospace").text_xs().whitespace_normal().children(lines.iter().take(40).map(|l| div().child(l.clone()))))
                .when(lines.len() > 40, |el| el.child(div().text_xs().text_color(theme.muted_foreground).child(format!("… {} more lines", lines.len() - 40))))
                .into_any_element(),
            OutputKind::Image { mime, bytes } => {
                let format = match mime.as_str() {
                    "image/jpeg" => ImageFormat::Jpeg,
                    "image/gif" => ImageFormat::Gif,
                    "image/svg+xml" => ImageFormat::Svg,
                    _ => ImageFormat::Png,
                };
                div()
                    .p_2()
                    .rounded_md()
                    .bg(gpui_kit::white())
                    .child(img(Arc::new(Image::from_bytes(format, bytes.clone()))).max_w(px(720.)).id((id_name(id), i)))
                    .into_any_element()
            }
            OutputKind::Unsupported { mimes, plain } => v_flex()
                .p_2()
                .rounded_md()
                .border_1()
                .border_color(theme.border)
                .child(div().text_xs().text_color(theme.muted_foreground).child(format!("{} — needs a browser, not shown", mimes.join(", "))))
                .when(!plain.is_empty(), |el| el.child(div().font_family("monospace").text_xs().children(plain.iter().take(10).map(|l| div().child(l.clone())))))
                .into_any_element(),
        }))
        .into_any_element()
}

impl Render for ReviewApp {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme().clone();
        v_flex()
            .size_full()
            .bg(theme.background)
            .text_color(theme.foreground)
            .child(self.render_bar(cx))
            .child(h_flex().flex_1().overflow_hidden().child(self.render_files(cx)).child(self.render_main(window, cx)))
    }
}
