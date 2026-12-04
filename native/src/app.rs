//! The review window's state and what it does: loading a pull request and its files, the page
//! layout of the selected file, and the comment actions (pending comments, replies, resolving,
//! submitting a review, viewed flags). Drawing is in `ui/`.

use crate::core::anchor::{self, NewThread, Side};
use crate::github::{GitHub, PrFile, PrInfo, ReviewEvent, ReviewThreads};
use crate::layout::{self, CardView, Item, LayoutInput, Mode, Scope, Target};
use crate::model::{FileBody, FileData};
use gpui_kit::component::input::TextareaState;
use gpui_kit::*;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;

/// A loaded file and its cards' rows, colours and word marks.
pub struct Loaded {
    pub data: FileData,
    pub views: Vec<CardView>,
}

pub struct Composer {
    pub target: Target,
    pub input: Entity<TextareaState>,
}

pub struct Reply {
    /// The key of the thread (its first comment's id).
    pub thread: String,
    pub input: Entity<TextareaState>,
}

pub struct SubmitBox {
    pub input: Entity<TextareaState>,
    pub event: ReviewEvent,
}

pub struct ReviewApp {
    pub gh: Option<Arc<GitHub>>,
    pub pr: Option<PrInfo>,
    pub files: Vec<PrFile>,
    pub threads: ReviewThreads,
    pub selected: Option<usize>,
    pub loaded: HashMap<String, Rc<Loaded>>,
    pub mode: Mode,
    pub scope: Scope,
    pub expanded_cards: HashSet<String>,
    pub expanded_lines: HashSet<(String, usize)>,
    /// Markdown cards shown as source instead of rendered.
    pub source_view: HashSet<String>,
    /// Threads open or closed against their default (resolved and outdated ones start closed).
    pub toggled_threads: HashSet<String>,
    pub composer: Option<Composer>,
    pub reply: Option<Reply>,
    pub submit_box: Option<SubmitBox>,
    pub items: Rc<Vec<Item>>,
    pub changes: Vec<usize>,
    pub list: ListState,
    pub status: SharedString,
    /// A lasting warning, shown in the status bar.
    pub notice: SharedString,
    pub busy: bool,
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
        let views = data.cards.iter().map(CardView::new).collect();
        this.loaded.insert(data.file.filename.clone(), Rc::new(Loaded { data, views }));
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
            mode: Mode::Split,
            scope: Scope::Changes,
            expanded_cards: HashSet::new(),
            expanded_lines: HashSet::new(),
            source_view: HashSet::new(),
            toggled_threads: HashSet::new(),
            composer: None,
            reply: None,
            submit_box: None,
            items: Rc::new(Vec::new()),
            changes: Vec::new(),
            list: ListState::new(0, ListAlignment::Top, px(600.)),
            status: "".into(),
            notice: "".into(),
            busy: false,
        }
    }

    pub fn current(&self) -> Option<Rc<Loaded>> {
        let file = self.files.get(self.selected?)?;
        self.loaded.get(&file.filename).cloned()
    }

    pub fn select(&mut self, ix: usize, cx: &mut Context<Self>) {
        self.selected = Some(ix);
        self.composer = None;
        self.reply = None;
        let file = self.files[ix].clone();
        if self.loaded.contains_key(&file.filename) {
            self.relayout(false, cx);
            self.list.scroll_to(ListOffset { item_ix: 0, offset_in_item: px(0.) });
            return;
        }
        self.items = Rc::new(Vec::new());
        self.list.reset(0);
        let (Some(gh), Some(pr)) = (self.gh.clone(), self.pr.clone()) else { return };
        self.status = format!("Loading {}…", file.filename).into();
        cx.spawn(async move |this, cx| {
            let name = file.filename.clone();
            let result = cx
                .background_spawn(async move {
                    let data = FileData::load(&gh, &pr, file)?;
                    let views = data.cards.iter().map(CardView::new).collect();
                    anyhow::Ok(Loaded { data, views })
                })
                .await;
            this.update(cx, |this, cx| {
                match result {
                    Ok(loaded) => {
                        this.status = "".into();
                        this.loaded.insert(name.clone(), Rc::new(loaded));
                        if this.selected.and_then(|i| this.files.get(i)).is_some_and(|f| f.filename == name) {
                            this.relayout(false, cx);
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

    /// Builds the page's items again. With `keep_scroll`, the item at the top stays at the top.
    pub fn relayout(&mut self, keep_scroll: bool, cx: &mut Context<Self>) {
        let Some(loaded) = self.current() else { return };
        let data = &loaded.data;
        let threads: Vec<_> = self
            .threads
            .threads
            .iter()
            .enumerate()
            .filter(|(_, t)| t.path == data.file.filename)
            .map(|(i, t)| (i, data.locate(t)))
            .collect();
        let out = layout::build(&LayoutInput {
            data,
            views: &loaded.views,
            mode: self.mode,
            scope: self.scope,
            threads: &threads,
            expanded_cards: &self.expanded_cards,
            expanded_lines: &self.expanded_lines,
            source_view: &self.source_view,
            composer: self.composer.as_ref().map(|c| &c.target),
        });
        let top = self.list.logical_scroll_top();
        let old_top = self.items.get(top.item_ix).cloned();
        self.items = Rc::new(out.items);
        self.changes = out.changes;
        self.list.reset(self.items.len());
        if keep_scroll {
            let ix = old_top.and_then(|o| self.items.iter().position(|i| *i == o)).unwrap_or(top.item_ix);
            self.list.scroll_to(ListOffset { item_ix: ix, offset_in_item: top.offset_in_item });
        }
        cx.notify();
    }

    pub fn set_mode(&mut self, mode: Mode, cx: &mut Context<Self>) {
        self.mode = mode;
        self.relayout(true, cx);
    }

    pub fn set_scope(&mut self, scope: Scope, cx: &mut Context<Self>) {
        self.scope = scope;
        self.relayout(true, cx);
    }

    pub fn toggle<T: std::hash::Hash + Eq>(set: &mut HashSet<T>, key: T) {
        if !set.remove(&key) {
            set.insert(key);
        }
    }

    /// Scrolls to the next (or previous) change after the item at the top.
    pub fn go_to_change(&mut self, forward: bool, cx: &mut Context<Self>) {
        let top = self.list.logical_scroll_top().item_ix;
        let target = if forward { self.changes.iter().find(|&&i| i > top + 1) } else { self.changes.iter().rev().find(|&&i| i + 1 < top) };
        if let Some(&i) = target {
            self.list.scroll_to(ListOffset { item_ix: i.saturating_sub(1), offset_in_item: px(0.) });
            cx.notify();
        }
    }

    pub fn next_file(&mut self, cx: &mut Context<Self>) {
        if let Some(i) = self.selected {
            if i + 1 < self.files.len() {
                self.select(i + 1, cx);
            }
        }
    }

    pub fn open_composer(&mut self, target: Target, extend: bool, window: &mut Window, cx: &mut Context<Self>) {
        // Shift-click on a line of the same side widens the open composer's range.
        if let (true, Some(c), Target::Lines { card, side, start, .. }) = (extend, self.composer.as_mut(), &target) {
            if let Target::Lines { card: oc, side: os, start: ostart, end: oend } = &mut c.target {
                if oc == card && os == side {
                    let (a, b) = ((*ostart).min(*start), (*oend).max(*start));
                    *ostart = a;
                    *oend = b;
                    self.relayout(true, cx);
                    return;
                }
            }
        }
        let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(3, 14).placeholder("Leave a comment"));
        focus_soon(&input, window, cx);
        self.composer = Some(Composer { target, input });
        self.relayout(true, cx);
    }

    pub fn close_composer(&mut self, cx: &mut Context<Self>) {
        self.composer = None;
        self.relayout(true, cx);
    }

    pub fn open_reply(&mut self, thread: String, window: &mut Window, cx: &mut Context<Self>) {
        let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(2, 12).placeholder("Reply…"));
        focus_soon(&input, window, cx);
        self.reply = Some(Reply { thread, input });
        self.relayout(true, cx);
    }

    pub fn open_submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.submit_box.is_some() {
            self.submit_box = None;
        } else {
            let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(3, 10).placeholder("Leave a comment"));
            focus_soon(&input, window, cx);
            self.submit_box = Some(SubmitBox { input, event: ReviewEvent::Comment });
        }
        cx.notify();
    }

    /// The GitHub comment for the composer's text, planned as the VS Code extension plans it.
    fn plan(&self, data: &FileData, target: &Target, text: &str) -> Option<NewThread> {
        let path = data.file.filename.clone();
        match (&data.body, target) {
            (FileBody::Text, Target::Card(_)) => Some(NewThread { path, side: Side::Right, line: None, start_line: None, body: text.to_string() }),
            (FileBody::Text, Target::Lines { side, start, end, .. }) => {
                Some(NewThread { path, side: *side, line: Some(*end), start_line: (start != end).then_some(*start), body: text.to_string() })
            }
            (FileBody::Notebook { .. }, Target::Card(key)) => {
                let side = if data.cell(key, Side::Right).is_some() { Side::Right } else { Side::Left };
                Some(anchor::plan_whole_cell_comment(&path, data.cell(key, side)?, side, &data.commentable, text))
            }
            (FileBody::Notebook { .. }, Target::Lines { card, side, start, end }) => {
                let cell = data.cell(card, *side)?;
                Some(anchor::plan_cell_comment(&path, cell, *side, start - 1, end - 1, &data.commentable, text))
            }
        }
    }

    /// Runs a GitHub write in the background, then reads the threads again.
    fn write(&mut self, doing: &str, done: Option<&'static str>, task: impl FnOnce(&GitHub, &PrInfo, Option<String>) -> anyhow::Result<()> + Send + 'static, after: impl FnOnce(&mut Self) + 'static, cx: &mut Context<Self>) {
        let (Some(gh), Some(pr)) = (self.gh.clone(), self.pr.clone()) else {
            self.status = "This needs a pull request: this is a local comparison.".into();
            cx.notify();
            return;
        };
        if !self.threads.writable {
            self.status = "Comments are read-only here: GitHub's GraphQL API isn't reachable.".into();
            cx.notify();
            return;
        }
        let pending = self.threads.pending_review_id.clone();
        self.busy = true;
        self.status = doing.to_string().into();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = cx
                .background_spawn(async move {
                    task(&gh, &pr, pending)?;
                    gh.get_threads(&pr)
                })
                .await;
            this.update(cx, |this, cx| {
                this.busy = false;
                match result {
                    Ok(threads) => {
                        this.threads = threads;
                        this.status = done.unwrap_or_default().into();
                        after(this);
                        this.relayout(true, cx);
                    }
                    Err(e) => {
                        log::warn!("{e:#}");
                        this.status = format!("{e:#}").into();
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub fn add_comment(&mut self, cx: &mut Context<Self>) {
        let (Some(loaded), Some(composer)) = (self.current(), self.composer.as_ref()) else { return };
        let text = composer.input.read(cx).value().to_string();
        if text.trim().is_empty() {
            return;
        }
        let Some(thread) = self.plan(&loaded.data, &composer.target, &text) else {
            self.status = "Couldn't place the comment on this cell.".into();
            cx.notify();
            return;
        };
        self.write(
            "Adding the comment to your pending review…",
            None,
            move |gh, pr, pending| gh.add_pending_comment(pr, pending, &thread).map(|_| ()),
            |this| this.composer = None,
            cx,
        );
    }

    pub fn send_reply(&mut self, cx: &mut Context<Self>) {
        let Some(reply) = self.reply.as_ref() else { return };
        let text = reply.input.read(cx).value().to_string();
        let Some(thread) = self.threads.threads.iter().find(|t| t.comments.first().is_some_and(|c| c.id == reply.thread)) else { return };
        if text.trim().is_empty() || thread.id.is_empty() {
            return;
        }
        let id = thread.id.clone();
        self.write(
            "Adding the reply to your pending review…",
            None,
            move |gh, pr, pending| gh.add_pending_reply(pr, pending, &id, &text).map(|_| ()),
            |this| this.reply = None,
            cx,
        );
    }

    pub fn set_resolved(&mut self, thread_key: String, resolved: bool, cx: &mut Context<Self>) {
        let Some(thread) = self.threads.threads.iter().find(|t| t.comments.first().is_some_and(|c| c.id == thread_key)) else { return };
        let id = thread.id.clone();
        self.write(
            if resolved { "Resolving the conversation…" } else { "Reopening the conversation…" },
            None,
            move |gh, _, _| gh.set_resolved(&id, resolved),
            move |this| {
                this.toggled_threads.remove(&thread_key);
            },
            cx,
        );
    }

    pub fn submit(&mut self, event: Option<ReviewEvent>, cx: &mut Context<Self>) {
        let body = self.submit_box.as_ref().map(|s| s.input.read(cx).value().to_string()).unwrap_or_default();
        let done = if event.is_some() { "Review submitted." } else { "Pending review discarded." };
        self.write(
            if event.is_some() { "Submitting the review…" } else { "Discarding the pending review…" },
            Some(done),
            move |gh, pr, pending| match (event, pending.as_deref()) {
                (Some(event), pending) => gh.submit_review(pr, pending, event, &body),
                (None, Some(id)) => gh.discard_review(id),
                (None, None) => Ok(()),
            },
            |this| this.submit_box = None,
            cx,
        );
    }

    pub fn toggle_viewed(&mut self, path: String, viewed: bool, cx: &mut Context<Self>) {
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

    pub fn pending_count(&self) -> usize {
        self.threads.threads.iter().flat_map(|t| &t.comments).filter(|c| c.pending).count()
    }

    pub fn thread_count(&self, path: &str) -> usize {
        self.threads.threads.iter().filter(|t| t.path == path).count()
    }
}

/// Focuses a text box once it is drawn. Focusing it in the click that creates it doesn't hold:
/// the click ends after it.
fn focus_soon(input: &Entity<TextareaState>, window: &mut Window, cx: &mut Context<ReviewApp>) {
    let handle = input.focus_handle(cx);
    window.on_next_frame(move |window, cx| window.focus(&handle, cx));
}

impl Render for ReviewApp {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        crate::ui::render_window(self, window, cx)
    }
}
