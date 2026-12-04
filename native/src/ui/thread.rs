//! A review thread drawn like the extension's: the comments with avatars, a reply box and the
//! resolve button. Also the box for a new comment.

use super::widgets::{self, OnClick};
use crate::app::ReviewApp;
use crate::core::anchor::{self, Side};
use crate::layout::Target;
use crate::theme;
use gpui_kit::assets::IconName;
use gpui_kit::component::input::Textarea;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

fn listen(cx: &mut Context<ReviewApp>, f: impl Fn(&mut ReviewApp, &mut Window, &mut Context<ReviewApp>) + 'static) -> OnClick {
    Box::new(cx.listener(move |this, _: &ClickEvent, window, cx| f(this, window, cx)))
}

pub fn thread_box(this: &ReviewApp, ti: usize, cx: &mut Context<ReviewApp>) -> AnyElement {
    let t = &this.threads.threads[ti];
    let key = t.comments.first().map(|c| c.id.clone()).unwrap_or_else(|| format!("t{ti}"));
    let open = !(t.is_resolved || t.is_outdated) != this.toggled_threads.contains(&key);
    let pending = t.comments.iter().any(|c| c.pending);
    let first = t.comments.first();
    let preview = first.map(|c| anchor::parse_body(&c.body).1.lines().find(|l| !l.trim().is_empty()).unwrap_or_default().to_string()).unwrap_or_default();
    let can_write = this.threads.writable && !t.id.is_empty();
    let toggle_key = key.clone();
    let head = div()
        .id(SharedString::from(format!("th-{key}")))
        .flex()
        .items_center()
        .gap(px(6.))
        .px(px(8.))
        .py(px(4.))
        .text_size(px(12.))
        .text_color(theme::muted())
        .cursor_pointer()
        .when(open, |d| d.border_b_1().border_color(theme::border()))
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            ReviewApp::toggle(&mut this.toggled_threads, toggle_key.clone());
            this.relayout(true, cx);
        }))
        .child(widgets::icon(if open { IconName::ChevronDown } else { IconName::ChevronRight }, 14.))
        .child(widgets::icon(IconName::MessageSquare, 14.))
        .child(div().whitespace_nowrap().child(first.map(|c| c.author.clone()).unwrap_or_default()))
        .child(div().flex_1().min_w(px(0.)).truncate().when(open, |d| d.invisible()).child(preview))
        .when(t.comments.len() > 1 && !open, |d| d.child(div().whitespace_nowrap().child(format!("{} comments", t.comments.len()))))
        .when(pending, |d| d.child(widgets::pill("Pending", theme::orange())))
        .when(t.is_outdated, |d| d.child(widgets::pill("Outdated", theme::muted())))
        .when(t.is_resolved, |d| d.child(widgets::pill("Resolved", theme::muted())));

    let mut body = div().flex().flex_col();
    if open {
        body = body.children(t.comments.iter().enumerate().map(|(i, c)| {
            let text = crate::core::latex::markdown_math(&anchor::parse_body(&c.body).1);
            div()
                .flex()
                .gap(px(10.))
                .px(px(12.))
                .py(px(8.))
                .when(i > 0, |d| d.border_t_1().border_color(theme::border()))
                .child(widgets::avatar(&c.author))
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .flex_1()
                        .min_w(px(0.))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(8.))
                                .min_h(px(22.))
                                .text_size(px(12.))
                                .child(div().font_weight(FontWeight::SEMIBOLD).child(c.author.clone()))
                                .child(div().text_color(theme::muted()).child(widgets::ago(&c.created_at)))
                                .when(c.pending, |d| d.child(widgets::pill("Pending", theme::orange()))),
                        )
                        .child(div().text_size(px(13.)).child(widgets::markdown(SharedString::from(format!("cm-{}", c.id)), text, cx))),
                )
        }));
        if can_write {
            let replying = this.reply.as_ref().filter(|r| r.thread == key);
            body = body.child(match replying {
                Some(r) => div()
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .pl(px(48.))
                    .pr(px(12.))
                    .pt(px(6.))
                    .pb(px(10.))
                    .border_t_1()
                    .border_color(theme::border())
                    .child(Textarea::new(&r.input))
                    .child(
                        div()
                            .flex()
                            .justify_end()
                            .gap(px(8.))
                            .child(widgets::button(SharedString::from(format!("rc-{key}")), "Cancel", false, listen(cx, |this, _, cx| {
                                this.reply = None;
                                this.relayout(true, cx);
                            })))
                            .child(widgets::button(SharedString::from(format!("rs-{key}")), "Reply", true, listen(cx, |this, _, cx| this.send_reply(cx)))),
                    ),
                None => {
                    let k = key.clone();
                    div().pl(px(48.)).pr(px(12.)).pt(px(6.)).pb(px(10.)).border_t_1().border_color(theme::border()).child(
                        div()
                            .id(SharedString::from(format!("ro-{key}")))
                            .px(px(8.))
                            .py(px(4.))
                            .rounded(px(4.))
                            .border_1()
                            .border_color(theme::input_border())
                            .bg(theme::input_bg())
                            .text_color(theme::muted())
                            .cursor_text()
                            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| this.open_reply(k.clone(), window, cx)))
                            .child("Reply…"),
                    )
                }
            });
            let resolved = t.is_resolved;
            let k = key.clone();
            body = body.child(div().flex().justify_end().px(px(12.)).pb(px(10.)).child(
                widgets::button(
                    SharedString::from(format!("rv-{key}")),
                    if resolved { "Unresolve conversation" } else { "Resolve conversation" },
                    false,
                    listen(cx, move |this, _, cx| this.set_resolved(k.clone(), !resolved, cx)),
                ),
            ));
        }
    }
    div()
        .flex()
        .flex_col()
        .w_full()
        .rounded(px(6.))
        .border_1()
        .border_color(if pending { theme::orange().opacity(0.6) } else { theme::border() })
        .bg(theme::widget_bg())
        .shadow_sm()
        .overflow_hidden()
        .text_size(px(13.))
        .text_color(theme::fg())
        .child(head)
        .child(body)
        .into_any_element()
}

/// The box for a new comment, where the composer's target is drawn.
pub fn composer_box(this: &ReviewApp, cx: &mut Context<ReviewApp>) -> AnyElement {
    let Some(c) = this.composer.as_ref() else { return div().into_any_element() };
    let side = |s: Side| if s == Side::Left { " (old version)" } else { "" };
    let what = match &c.target {
        Target::Card(_) => match this.current().map(|l| matches!(l.data.body, crate::model::FileBody::Text)) {
            Some(true) => "Comment on the file".to_string(),
            _ => "Comment on the whole cell".to_string(),
        },
        Target::Lines { side: s, start, end, .. } if start == end => format!("Comment on line {start}{}", side(*s)),
        Target::Lines { side: s, start, end, .. } => format!("Comment on lines {start}–{end}{}", side(*s)),
    };
    let label = if this.threads.pending_review_id.is_some() { "Add review comment" } else { "Start a review" };
    div()
        .flex()
        .flex_col()
        .gap(px(8.))
        .p(px(10.))
        .rounded(px(6.))
        .border_1()
        .border_color(theme::accent())
        .bg(theme::widget_bg())
        .text_size(px(13.))
        .text_color(theme::fg())
        .child(div().text_size(px(12.)).text_color(theme::muted()).child(what))
        .child(Textarea::new(&c.input))
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(8.))
                .child(div().flex_1().text_size(px(12.)).text_color(theme::muted()).child("Shift-click another line to comment on a range."))
                .child(widgets::button("composer-cancel", "Cancel", false, listen(cx, |this, _, cx| this.close_composer(cx))))
                .child(widgets::button("composer-add", label, true, listen(cx, |this, _, cx| this.add_comment(cx)))),
        )
        .into_any_element()
}
