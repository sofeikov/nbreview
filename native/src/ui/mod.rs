//! The review window: the Review panel on the left, the page toolbar, the page itself and the
//! status bar, laid out like the VS Code extension.

mod page;
mod thread;
mod widgets;

use crate::app::ReviewApp;
use crate::core::diff::CellStatus;
use crate::github::ReviewEvent;
use crate::layout::{Mode, Scope};
use crate::model;
use crate::theme;
use gpui_kit::assets::IconName;
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::Textarea;
use gpui_kit::component::radio::Radio;
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::{ActiveTheme as _, Sizable as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use widgets::{OnClick, Segment};

fn listen(cx: &mut Context<ReviewApp>, f: impl Fn(&mut ReviewApp, &mut Window, &mut Context<ReviewApp>) + 'static) -> OnClick {
    Box::new(cx.listener(move |this, _: &ClickEvent, window, cx| f(this, window, cx)))
}

pub fn render_window(this: &mut ReviewApp, window: &mut Window, cx: &mut Context<ReviewApp>) -> impl IntoElement {
    let font = cx.theme().font_family.clone();
    div()
        .size_full()
        .flex()
        .flex_col()
        .bg(theme::editor_bg())
        .text_color(theme::fg())
        .font_family(font)
        .text_size(px(13.))
        .child(
            div()
                .flex()
                .flex_1()
                .min_h(px(0.))
                .child(sidebar(this, cx))
                .child(div().flex().flex_col().flex_1().min_w(px(0.)).child(toolbar(this, window, cx)).child(body(this, cx))),
        )
        .child(status_bar(this))
}

fn body(this: &mut ReviewApp, cx: &mut Context<ReviewApp>) -> AnyElement {
    if this.items.is_empty() {
        let text = if this.status.is_empty() { SharedString::from("Nothing to show.") } else { this.status.clone() };
        return div().flex().flex_1().items_center().justify_center().text_color(theme::muted()).child(text).into_any_element();
    }
    div()
        .relative()
        .flex_1()
        .min_h(px(0.))
        .child(list(this.list.clone(), cx.processor(|this, ix: usize, window, cx| page::render_item(this, ix, window, cx))).size_full())
        .vertical_scrollbar(&this.list)
        .into_any_element()
}

fn toolbar(this: &mut ReviewApp, window: &mut Window, cx: &mut Context<ReviewApp>) -> AnyElement {
    let _ = window;
    let Some(file) = this.selected.and_then(|i| this.files.get(i)).cloned() else {
        return div().into_any_element();
    };
    let loaded = this.current();
    let (dir, name) = match file.filename.rsplit_once('/') {
        Some((d, n)) => (format!("{d}/"), n.to_string()),
        None => (String::new(), file.filename.clone()),
    };
    let notebook = model::is_notebook(&file.filename);
    let (adds, dels) = loaded.as_ref().map(|l| l.views.iter().fold((0, 0), |(a, d), v| (a + v.additions, d + v.deletions))).unwrap_or((file.additions as usize, file.deletions as usize));
    let summary = loaded
        .as_ref()
        .filter(|_| notebook)
        .map(|l| {
            let count = |s: CellStatus| l.data.cards.iter().filter(|c| c.status == s).count();
            [(CellStatus::Modified, "modified"), (CellStatus::Added, "added"), (CellStatus::Removed, "removed"), (CellStatus::Unchanged, "unchanged")]
                .iter()
                .filter(|(s, _)| count(*s) > 0)
                .map(|(s, w)| format!("{} {w}", count(*s)))
                .collect::<Vec<_>>()
                .join(" · ")
        })
        .unwrap_or_else(|| file.status.clone());
    let viewed = this.threads.viewed.get(&file.filename) == Some(&true);
    let comments = this.thread_count(&file.filename);
    let pending = this.pending_count();
    let mono = cx.theme().mono_font_family.clone();
    let path = file.filename.clone();
    let has_next = this.selected.is_some_and(|i| i + 1 < this.files.len());
    let mode = this.mode;
    let scope = this.scope;
    div()
        .flex()
        .flex_wrap()
        .items_center()
        .gap_x(px(16.))
        .gap_y(px(8.))
        .px(px(20.))
        .py(px(8.))
        .bg(theme::editor_bg())
        .border_b_1()
        .border_color(theme::border())
        .shadow_sm()
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(6.))
                .flex_1()
                .min_w(px(260.))
                .child(widgets::icon(if notebook { IconName::Notebook } else { IconName::File }, 15.))
                .child(div().text_color(theme::muted()).truncate().child(dir))
                .child(div().font_weight(FontWeight::SEMIBOLD).whitespace_nowrap().child(name))
                .when_some(this.pr.as_ref(), |d, pr| d.child(div().text_color(theme::link()).px(px(4.)).child(format!("#{}", pr.number))))
                .child(div().font_family(mono.clone()).text_size(px(12.)).font_weight(FontWeight::SEMIBOLD).text_color(theme::add_mark()).child(format!("+{adds}")))
                .child(div().font_family(mono).text_size(px(12.)).font_weight(FontWeight::SEMIBOLD).text_color(theme::del_mark()).child(format!("−{dels}")))
                .child(div().text_color(theme::muted()).truncate().child(summary)),
        )
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(10.))
                .when(notebook, |d| {
                    d.child(widgets::segmented(
                        "scope",
                        false,
                        vec![
                            (Segment::Text("Changes"), scope == Scope::Changes, listen(cx, |this, _, cx| this.set_scope(Scope::Changes, cx))),
                            (Segment::Text("All cells"), scope == Scope::All, listen(cx, |this, _, cx| this.set_scope(Scope::All, cx))),
                        ],
                    ))
                })
                .child(widgets::segmented(
                    "mode",
                    false,
                    vec![
                        (Segment::Text("Split"), mode == Mode::Split, listen(cx, |this, _, cx| this.set_mode(Mode::Split, cx))),
                        (Segment::Text("Unified"), mode == Mode::Unified, listen(cx, |this, _, cx| this.set_mode(Mode::Unified, cx))),
                    ],
                ))
                .child(widgets::segmented(
                    "nav",
                    false,
                    vec![
                        (Segment::Icon(IconName::ArrowUp), false, listen(cx, |this, _, cx| this.go_to_change(false, cx))),
                        (Segment::Icon(IconName::ArrowDown), false, listen(cx, |this, _, cx| this.go_to_change(true, cx))),
                    ],
                ))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(4.))
                        .px(px(8.))
                        .py(px(3.))
                        .border_1()
                        .border_color(theme::border())
                        .rounded(px(5.))
                        .text_color(theme::muted())
                        .child(widgets::icon(IconName::MessagesSquare, 14.))
                        .child(comments.to_string()),
                )
                .when(has_next, |d| d.child(widgets::button("next-file", "Next file", false, listen(cx, |this, _, cx| this.next_file(cx))).child(widgets::icon(IconName::ArrowRight, 14.))))
                .when(this.pr.is_some(), |d| {
                    d.child(Checkbox::new("viewed-top").label("Viewed").checked(viewed).on_click(cx.listener(move |this, checked: &bool, _, cx| this.toggle_viewed(path.clone(), *checked, cx))))
                        .child(
                            div()
                                .relative()
                                .child(
                                    div()
                                        .id("submit")
                                        .flex()
                                        .items_center()
                                        .gap(px(6.))
                                        .px(px(10.))
                                        .py(px(3.))
                                        .rounded(px(4.))
                                        .bg(theme::accent())
                                        .text_color(gpui_kit::white())
                                        .cursor_pointer()
                                        .hover(|s| s.bg(theme::button_hover()))
                                        .on_click(cx.listener(|this, _: &ClickEvent, window, cx| this.open_submit(window, cx)))
                                        .child("Submit review")
                                        .when(pending > 0, |d| d.child(widgets::badge(pending)))
                                        .child(widgets::icon(IconName::ChevronDown, 14.)),
                                )
                                .when(this.submit_box.is_some(), |d| d.child(submit_box(this, cx))),
                        )
                }),
        )
        .into_any_element()
}

fn submit_box(this: &ReviewApp, cx: &mut Context<ReviewApp>) -> AnyElement {
    let Some(sb) = this.submit_box.as_ref() else { return div().into_any_element() };
    let pending = this.pending_count();
    let author = this.threads.viewer_is_author;
    let event = sb.event;
    let radio = |id: &'static str, label: &'static str, ev: ReviewEvent, cx: &mut Context<ReviewApp>| {
        Radio::new(id).label(label).checked(event == ev).on_click(cx.listener(move |this, _: &bool, _, cx| {
            if let Some(sb) = this.submit_box.as_mut() {
                sb.event = ev;
            }
            cx.notify();
        }))
    };
    deferred(
        div()
            .id("submit-box")
            .occlude()
            .absolute()
            .top(px(32.))
            .right(px(0.))
            .w(px(420.))
            .flex()
            .flex_col()
            .gap(px(10.))
            .p(px(12.))
            .bg(theme::widget_bg())
            .border_1()
            .border_color(theme::widget_border())
            .rounded(px(6.))
            .shadow_lg()
            .on_mouse_down_out(cx.listener(|this, _: &MouseDownEvent, _, cx| {
                this.submit_box = None;
                cx.notify();
            }))
            .child(div().font_weight(FontWeight::SEMIBOLD).child("Finish your review"))
            .child(Textarea::new(&sb.input))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.))
                    .child(radio("ev-comment", "Comment", ReviewEvent::Comment, cx))
                    .when(!author, |d| {
                        d.child(radio("ev-approve", "Approve", ReviewEvent::Approve, cx)).child(radio("ev-changes", "Request changes", ReviewEvent::RequestChanges, cx))
                    })
                    .when(author, |d| d.child(div().text_size(px(12.)).text_color(theme::muted()).child("You opened this pull request, so you can only comment."))),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .when(pending > 0, |d| {
                        d.child(
                            widgets::button("discard", format!("Discard {pending} pending"), false, listen(cx, |this, _, cx| this.submit(None, cx)))
                                .text_color(theme::del_mark()),
                        )
                    })
                    .child(div().flex_1())
                    .child(widgets::button("submit-go", "Submit review", true, listen(cx, move |this, _, cx| this.submit(Some(event), cx)))),
            ),
    )
    .with_priority(1)
    .into_any_element()
}

fn sidebar(this: &mut ReviewApp, cx: &mut Context<ReviewApp>) -> AnyElement {
    let viewed_count = this.files.iter().filter(|f| this.threads.viewed.get(&f.filename) == Some(&true)).count();
    let section = |title: &'static str, right: Option<String>| {
        div()
            .flex()
            .items_center()
            .gap(px(4.))
            .h(px(22.))
            .px(px(4.))
            .text_size(px(11.))
            .font_weight(FontWeight::BOLD)
            .child(widgets::icon(IconName::ChevronDown, 14.))
            .child(div().flex_1().child(title))
            .children(right.map(|r| div().pr(px(8.)).font_weight(FontWeight::NORMAL).text_color(theme::muted()).child(r)))
    };
    div()
        .flex()
        .flex_col()
        .w(px(300.))
        .flex_none()
        .h_full()
        .bg(theme::side_bg())
        .border_r_1()
        .border_color(theme::border())
        .child(div().h(px(35.)).flex().items_center().px(px(20.)).text_size(px(11.)).text_color(theme::muted()).child("NOTEBOOK REVIEW"))
        .when_some(this.pr.clone(), |d, pr| {
            d.child(section("PULL REQUEST", None)).child(
                div()
                    .flex()
                    .gap(px(6.))
                    .px(px(20.))
                    .pb(px(8.))
                    .child(div().pt(px(2.)).text_color(theme::add_mark()).child(widgets::icon(IconName::GitPullRequest, 15.)))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .min_w(px(0.))
                            .child(div().child(format!("{} #{}", pr.title, pr.number)))
                            .child(div().text_size(px(12.)).text_color(theme::muted()).truncate().child(format!("{}/{} · {}", pr.owner, pr.repo, pr.author)))
                            .child(div().text_size(px(12.)).text_color(theme::muted()).truncate().child(format!("{} → {}", pr.head_ref, pr.base_ref))),
                    ),
            )
        })
        .child(section("CHANGED FILES", this.pr.as_ref().map(|_| format!("{viewed_count} of {} viewed", this.files.len()))))
        .child(div().id("files").flex().flex_col().flex_1().overflow_y_scroll().children(this.files.clone().into_iter().enumerate().map(|(ix, f)| {
            let selected = this.selected == Some(ix);
            let viewed = this.threads.viewed.get(&f.filename) == Some(&true);
            let comments = this.thread_count(&f.filename);
            let (letter, color) = match f.status.as_str() {
                "added" => ("A", theme::git_added()),
                "removed" => ("D", theme::git_deleted()),
                "renamed" => ("R", theme::git_added()),
                _ => ("M", theme::git_modified()),
            };
            let (dir, name) = match f.filename.rsplit_once('/') {
                Some((d, n)) => (d.to_string(), n.to_string()),
                None => (String::new(), f.filename.clone()),
            };
            let path = f.filename.clone();
            div()
                .id(("file", ix))
                .flex()
                .items_center()
                .gap(px(6.))
                .h(px(22.))
                .pl(px(20.))
                .pr(px(10.))
                .cursor_pointer()
                .when(selected, |d| d.bg(theme::selection_bg()))
                .when(!selected, |d| d.hover(|s| s.bg(theme::hover_bg())))
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| this.select(ix, cx)))
                .when(this.pr.is_some(), |d| {
                    d.child(Checkbox::new(("viewed", ix)).xsmall().checked(viewed).on_click(cx.listener(move |this, checked: &bool, _, cx| this.toggle_viewed(path.clone(), *checked, cx))))
                })
                .child(div().text_color(if model::is_notebook(&f.filename) { theme::orange() } else { theme::muted() }).child(widgets::icon(
                    if model::is_notebook(&f.filename) { IconName::Notebook } else { IconName::File },
                    14.,
                )))
                .child(
                    div()
                        .flex()
                        .items_baseline()
                        .gap(px(6.))
                        .flex_1()
                        .min_w(px(0.))
                        .overflow_hidden()
                        .child(div().whitespace_nowrap().text_color(color).when(viewed, |d| d.opacity(0.6)).child(name))
                        .child(div().text_size(px(12.)).text_color(theme::muted()).truncate().child(dir)),
                )
                .when(comments > 0, |d| d.child(div().flex().items_center().gap(px(2.)).text_size(px(12.)).text_color(theme::muted()).child(widgets::icon(IconName::MessageSquare, 12.)).child(comments.to_string())))
                .child(div().w(px(12.)).text_size(px(12.)).text_color(color).child(letter))
        })))
        .into_any_element()
}

fn status_bar(this: &ReviewApp) -> AnyElement {
    let pending = this.pending_count();
    let (text, color) = if !this.status.is_empty() {
        (this.status.clone(), theme::fg())
    } else if !this.notice.is_empty() {
        (this.notice.clone(), theme::orange())
    } else {
        (SharedString::default(), theme::fg())
    };
    div()
        .flex()
        .items_center()
        .gap(px(12.))
        .h(px(22.))
        .px(px(10.))
        .bg(theme::side_bg())
        .border_t_1()
        .border_color(theme::border())
        .text_size(px(12.))
        .text_color(theme::muted())
        .child(div().flex_1().truncate().text_color(color).child(text))
        .when(pending > 0, |d| d.child(div().text_color(theme::orange()).child(format!("{pending} pending comment{}", if pending == 1 { "" } else { "s" }))))
        .when(!this.threads.viewer.is_empty(), |d| d.child(div().child(this.threads.viewer.clone())))
        .into_any_element()
}
