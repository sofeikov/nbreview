//! Small controls drawn the way VS Code draws them: buttons, segmented switches, pills, avatars.

use crate::theme;
use gpui_kit::component::highlighter::HighlightTheme;
use gpui_kit::component::text::{TextView, TextViewStyle};
use gpui_kit::component::{ActiveTheme as _, Icon};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

pub type OnClick = Box<dyn Fn(&ClickEvent, &mut Window, &mut App) + 'static>;

pub fn icon(name: gpui_kit::assets::IconName, size: f32) -> Icon {
    Icon::new(name).size(px(size))
}

/// A text button. `primary` is the filled blue one.
pub fn button(id: impl Into<ElementId>, label: impl Into<SharedString>, primary: bool, on_click: OnClick) -> Stateful<Div> {
    div()
        .id(id)
        .flex()
        .items_center()
        .gap(px(4.))
        .px(px(8.))
        .py(px(3.))
        .rounded(px(4.))
        .text_size(px(13.))
        .cursor_pointer()
        .whitespace_nowrap()
        .when(primary, |d| d.bg(theme::accent()).text_color(gpui_kit::white()).hover(|s| s.bg(theme::button_hover())))
        .when(!primary, |d| d.border_1().border_color(theme::border()).text_color(theme::fg()).hover(|s| s.bg(theme::toolbar_hover())))
        .on_click(move |e, w, cx| on_click(e, w, cx))
        .child(label.into())
}

/// An icon-only button, muted until hovered.
pub fn icon_button(id: impl Into<ElementId>, name: gpui_kit::assets::IconName, on_click: OnClick) -> Stateful<Div> {
    div()
        .id(id)
        .flex()
        .items_center()
        .justify_center()
        .p(px(3.))
        .rounded(px(4.))
        .cursor_pointer()
        .text_color(theme::muted())
        .hover(|s| s.bg(theme::toolbar_hover()).text_color(theme::fg()))
        .on_click(move |e, w, cx| on_click(e, w, cx))
        .child(icon(name, 15.))
}

pub enum Segment {
    Text(&'static str),
    Icon(gpui_kit::assets::IconName),
}

/// A row of buttons where one is on, like the extension's "Split | Unified".
pub fn segmented(id: &'static str, small: bool, options: Vec<(Segment, bool, OnClick)>) -> Div {
    div().flex().border_1().border_color(theme::border()).rounded(px(5.)).overflow_hidden().children(options.into_iter().enumerate().map(
        move |(i, (seg, on, f))| {
            div()
                .id((id, i))
                .flex()
                .items_center()
                .px(px(if small { 8. } else { 10. }))
                .py(px(if small { 1. } else { 3. }))
                .text_size(px(if small { 12. } else { 13. }))
                .cursor_pointer()
                .whitespace_nowrap()
                .when(i > 0, |d| d.border_l_1().border_color(theme::border()))
                .when(on, |d| d.bg(theme::secondary_bg()).text_color(theme::fg()))
                .when(!on, |d| d.text_color(theme::muted()).hover(|s| s.bg(theme::toolbar_hover()).text_color(theme::fg())))
                .on_click(move |e, w, cx| f(e, w, cx))
                .map(|d| match seg {
                    Segment::Text(t) => d.child(t),
                    Segment::Icon(n) => d.child(icon(n, 14.)),
                })
        },
    ))
}

/// A rounded outline label, such as "modified" or "outputs changed".
pub fn pill(text: impl Into<SharedString>, color: Hsla) -> Div {
    div().px(px(6.)).rounded(px(9.)).border_1().border_color(color).text_color(color).text_size(px(11.)).line_height(px(16.)).whitespace_nowrap().child(text.into())
}

/// The grey count badge of VS Code.
pub fn badge(n: usize) -> Div {
    div()
        .min_w(px(18.))
        .px(px(5.))
        .rounded(px(9.))
        .bg(theme::badge_bg())
        .text_color(theme::badge_fg())
        .text_size(px(11.))
        .line_height(px(18.))
        .flex()
        .justify_center()
        .child(n.to_string())
}

pub fn avatar(login: &str) -> Div {
    let initial = login.chars().next().map(|c| c.to_lowercase().to_string()).unwrap_or_default();
    div()
        .flex_none()
        .size(px(26.))
        .rounded_full()
        .bg(theme::avatar(login))
        .flex()
        .items_center()
        .justify_center()
        .text_color(gpui_kit::white())
        .font_weight(FontWeight::BOLD)
        .text_size(px(12.))
        .child(initial)
}

/// A small uppercase column label: BEFORE, AFTER.
pub fn col_label(text: &'static str, color: Hsla) -> Div {
    div().text_size(px(11.)).font_weight(FontWeight::SEMIBOLD).text_color(color).mb(px(4.)).child(text)
}

pub fn markdown(id: impl Into<ElementId>, text: impl Into<SharedString>, cx: &App) -> TextView {
    let mut style = TextViewStyle::default();
    style.highlight_theme = HighlightTheme::default_dark();
    let _ = cx.theme();
    TextView::markdown(id, text).style(style).selectable(true)
}

/// How long ago an ISO 8601 UTC time was, as GitHub says it: "5 hours ago".
pub fn ago(iso: &str) -> String {
    let Some(then) = parse_utc(iso) else { return iso.get(..10).unwrap_or_default().to_string() };
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(then);
    let s = (now - then).max(0);
    let (n, unit) = match s {
        0..60 => return "just now".into(),
        60..3600 => (s / 60, "minute"),
        3600..86_400 => (s / 3600, "hour"),
        86_400..2_592_000 => (s / 86_400, "day"),
        2_592_000..31_536_000 => (s / 2_592_000, "month"),
        _ => (s / 31_536_000, "year"),
    };
    format!("{n} {unit}{} ago", if n == 1 { "" } else { "s" })
}

fn parse_utc(iso: &str) -> Option<i64> {
    let n = |r: std::ops::Range<usize>| iso.get(r)?.parse::<i64>().ok();
    let (y, m, d, hh, mm, ss) = (n(0..4)?, n(5..7)?, n(8..10)?, n(11..13)?, n(14..16)?, n(17..19)?);
    // Days from the civil date, after Howard Hinnant's algorithm.
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hh * 3600 + mm * 60 + ss)
}

#[cfg(test)]
mod tests {
    #[test]
    fn parses_utc() {
        assert_eq!(super::parse_utc("1970-01-02T00:00:00Z"), Some(86_400));
        assert_eq!(super::parse_utc("2026-12-04T10:00:00Z"), Some(1_796_378_400));
    }
}
