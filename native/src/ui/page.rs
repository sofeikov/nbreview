//! The items of the review page: card heads, source rows, folds, thread rows, rendered Markdown
//! blocks and outputs. A card is drawn as a stack of slices that share its border, so the list
//! can draw one row at a time.

use super::thread;
use super::widgets::{self, OnClick, Segment};
use crate::app::{Loaded, ReviewApp};
use crate::core::anchor::Side;
use crate::core::diff::CellStatus;
use crate::core::notebook::{Output, OutputKind};
use crate::layout::{CardView, Half, Item, Mark, MdSide, Mode, SplitRow, Target};
use crate::model::{self, Card, CardKind, Row};
use crate::theme;
use gpui_kit::assets::IconName;
use gpui_kit::component::ActiveTheme as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use std::rc::Rc;

const ROW_H: f32 = 20.;
const GUTTER: f32 = 44.;

fn status_color(card: &Card) -> Hsla {
    match card.status {
        CellStatus::Modified => theme::mod_mark(),
        CellStatus::Added => theme::add_mark(),
        CellStatus::Removed => theme::del_mark(),
        CellStatus::Unchanged => theme::border(),
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Slice {
    Top,
    Middle,
    Bottom,
}

/// One horizontal slice of a card: the coloured left edge, the right border, and the top or
/// bottom border with rounded corners at the ends.
fn slice(card: &Card, kind: Slice, content: impl IntoElement) -> Div {
    let r = px(6.);
    div()
        .w_full()
        .bg(status_color(card))
        .pl(px(3.))
        .when(kind == Slice::Top, |d| d.rounded_tl(r).rounded_tr(r))
        .when(kind == Slice::Bottom, |d| d.rounded_bl(r).rounded_br(r))
        .child(
            div()
                .w_full()
                .bg(theme::editor_bg())
                .border_color(theme::border())
                .border_r_1()
                .when(kind == Slice::Top, |d| d.border_t_1().rounded_tr(r))
                .when(kind == Slice::Bottom, |d| d.border_b_1().rounded_br(r).h(px(4.)))
                .overflow_hidden()
                .child(content),
        )
}

fn listen(cx: &mut Context<ReviewApp>, f: impl Fn(&mut ReviewApp, &mut Window, &mut Context<ReviewApp>) + 'static) -> OnClick {
    Box::new(cx.listener(move |this, _: &ClickEvent, window, cx| f(this, window, cx)))
}

pub fn render_item(this: &mut ReviewApp, ix: usize, _window: &mut Window, cx: &mut Context<ReviewApp>) -> AnyElement {
    let (Some(loaded), Some(item)) = (this.current(), this.items.get(ix).cloned()) else { return div().into_any_element() };
    let last = ix + 1 == this.items.len();
    let el: AnyElement = match item {
        Item::FileThreads(list) => div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .pb(px(12.))
            .child(div().text_size(px(12.)).text_color(theme::muted()).child("Comments on the file"))
            .children(list.iter().map(|&t| thread::thread_box(this, t, cx)))
            .into_any_element(),
        Item::Fold(range) => fold_cards(&loaded, range, cx),
        Item::Head(c) => slice(&loaded.data.cards[c], Slice::Top, head(this, &loaded, c, cx)).into_any_element(),
        Item::CardThreads { card, threads, composer } => slice(
            &loaded.data.cards[card],
            Slice::Middle,
            div()
                .flex()
                .flex_col()
                .gap(px(8.))
                .px(px(12.))
                .py(px(6.))
                .bg(theme::side_bg())
                .border_b_1()
                .border_color(theme::border())
                .children(threads.iter().map(|&t| thread::thread_box(this, t, cx)))
                .when(composer, |d| d.child(thread::composer_box(this, cx))),
        )
        .into_any_element(),
        Item::Row { card, row } => slice(&loaded.data.cards[card], Slice::Middle, source_row(this, &loaded, card, row, cx)).into_any_element(),
        Item::LineFold { card, rows } => {
            let key = loaded.data.cards[card].key.clone();
            let start = rows.start;
            let n = rows.len();
            slice(
                &loaded.data.cards[card],
                Slice::Middle,
                gap_row(format!("{n} unchanged lines"))
                    .id(SharedString::from(format!("lf-{key}-{start}")))
                    .cursor_pointer()
                    .hover(|s| s.text_color(theme::fg()))
                    .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                        this.expanded_lines.insert((key.clone(), start));
                        this.relayout(true, cx);
                    })),
            )
            .into_any_element()
        }
        Item::Threads { card, left, right, composer, two } => {
            let comp_side = composer;
            let col = |this: &ReviewApp, list: &[usize], with_composer: bool, cx: &mut Context<ReviewApp>| {
                let empty = list.is_empty() && !with_composer;
                div()
                    .flex()
                    .flex_col()
                    .flex_1()
                    .min_w(px(0.))
                    .gap(px(8.))
                    .when(!empty, |d| d.px(px(10.)).py(px(8.)))
                    .children(list.iter().map(|&t| thread::thread_box(this, t, cx)))
                    .when(with_composer, |d| d.child(thread::composer_box(this, cx)))
            };
            let content = if two {
                div()
                    .flex()
                    .w_full()
                    .child(col(this, &left, comp_side == Some(Side::Left), cx))
                    .child(col(this, &right, comp_side == Some(Side::Right), cx).border_l_1().border_color(theme::border()))
            } else {
                let all: Vec<usize> = left.iter().chain(&right).copied().collect();
                div().flex().w_full().child(col(this, &all, comp_side.is_some(), cx))
            };
            slice(&loaded.data.cards[card], Slice::Middle, content.bg(theme::side_bg()).border_t_1().border_b_1().border_color(theme::border())).into_any_element()
        }
        Item::Md { card, row } => slice(&loaded.data.cards[card], Slice::Middle, md_row(this, &loaded, card, row, cx)).into_any_element(),
        Item::Outputs(card) => slice(&loaded.data.cards[card], Slice::Middle, outputs(&loaded, card, cx.theme().mono_font_family.clone())).into_any_element(),
        Item::End(card) => div().pb(px(12.)).child(slice(&loaded.data.cards[card], Slice::Bottom, div())).into_any_element(),
    };
    div().w_full().px(px(20.)).when(ix == 0, |d| d.pt(px(16.))).when(last, |d| d.pb(px(80.))).child(el).into_any_element()
}

fn fold_cards(loaded: &Rc<Loaded>, range: std::ops::Range<usize>, cx: &mut Context<ReviewApp>) -> AnyElement {
    let cards = &loaded.data.cards[range.clone()];
    let keys: Vec<String> = cards.iter().map(|c| c.key.clone()).collect();
    let titles = cards.iter().map(|c| c.preview()).filter(|p| !p.is_empty()).take(6).collect::<Vec<_>>().join(" · ");
    let n = cards.len();
    div()
        .pb(px(12.))
        .child(
            div()
                .id(SharedString::from(format!("fold-{}", range.start)))
                .flex()
                .items_center()
                .gap(px(8.))
                .px(px(12.))
                .py(px(6.))
                .border_1()
                .border_dashed()
                .border_color(theme::border())
                .rounded(px(6.))
                .text_size(px(12.))
                .text_color(theme::muted())
                .cursor_pointer()
                .hover(|s| s.bg(theme::hover_bg()).text_color(theme::fg()))
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.expanded_cards.extend(keys.iter().cloned());
                    this.relayout(true, cx);
                }))
                .child(widgets::icon(IconName::ChevronsUpDown, 14.))
                .child(div().font_weight(FontWeight::SEMIBOLD).whitespace_nowrap().child(format!("{n} unchanged cell{}", if n == 1 { "" } else { "s" })))
                .child(div().flex_1().min_w(px(0.)).truncate().opacity(0.8).child(titles)),
        )
        .into_any_element()
}

fn head(this: &ReviewApp, loaded: &Rc<Loaded>, c: usize, cx: &mut Context<ReviewApp>) -> Div {
    let card = &loaded.data.cards[c];
    let (badge, badge_bg) = match card.kind {
        CardKind::Code => ("CODE".to_string(), theme::badge_bg()),
        CardKind::Markdown => ("MARKDOWN".to_string(), theme::purple()),
        CardKind::Raw => ("RAW".to_string(), theme::badge_bg()),
        CardKind::File if card.is_markdown() => ("MARKDOWN".to_string(), theme::purple()),
        CardKind::File => (card.language.to_uppercase(), theme::badge_bg()),
    };
    let status = model::status_label(card.status);
    let key = card.key.clone();
    let rendered = !this.source_view.contains(&card.key);
    let has_md = loaded.views[c].md.is_some();
    let can_comment = this.pr.is_some() && this.threads.writable;
    div()
        .flex()
        .items_center()
        .gap(px(8.))
        .min_h(px(30.))
        .pl(px(12.))
        .pr(px(8.))
        .bg(theme::side_bg())
        .border_b_1()
        .border_color(theme::border())
        .text_size(px(12.))
        .child(
            div()
                .px(px(6.))
                .rounded(px(3.))
                .bg(badge_bg)
                .text_color(theme::badge_fg())
                .text_size(px(10.))
                .font_weight(FontWeight::SEMIBOLD)
                .line_height(px(16.))
                .child(badge),
        )
        .child(div().font_weight(FontWeight::SEMIBOLD).whitespace_nowrap().child(card.title.clone()))
        .when(card.kind != CardKind::File && !card.id.is_empty(), |d| {
            d.child(div().text_size(px(11.)).font_family(cx.theme().mono_font_family.clone()).text_color(theme::muted()).whitespace_nowrap().child(card.id.clone()))
        })
        .when(card.kind == CardKind::File, |d| {
            let dir = loaded.data.file.filename.rsplit_once('/').map(|(d, _)| d.to_string()).unwrap_or_default();
            d.child(div().text_color(theme::muted()).truncate().child(dir))
        })
        .when(card.source_changed || card.status != CellStatus::Modified, |d| {
            d.child(widgets::pill(
                status,
                match card.status {
                    CellStatus::Unchanged => theme::muted(),
                    _ => status_color(card),
                },
            ))
        })
        .when(card.moved, |d| d.child(widgets::pill("moved", theme::orange())))
        .when(card.outputs_changed, |d| d.child(widgets::pill("outputs changed", theme::orange())))
        .when_some(card.execution_count, |d, n| d.child(div().text_size(px(11.)).text_color(theme::muted()).child(format!("[{n}]"))))
        .child(div().flex_1())
        .when(has_md, |d| {
            let (k1, k2) = (key.clone(), key.clone());
            d.child(widgets::segmented(
                "mdview",
                true,
                vec![
                    (
                        Segment::Text("Rendered"),
                        rendered,
                        listen(cx, move |this, _, cx| {
                            this.source_view.remove(&k1);
                            this.relayout(true, cx);
                        }),
                    ),
                    (
                        Segment::Text("Source"),
                        !rendered,
                        listen(cx, move |this, _, cx| {
                            this.source_view.insert(k2.clone());
                            this.relayout(true, cx);
                        }),
                    ),
                ],
            ))
        })
        .when(can_comment, |d| {
            let k = key.clone();
            d.child(widgets::icon_button(
                SharedString::from(format!("cc-{key}")),
                IconName::MessageSquarePlus,
                Box::new(cx.listener(move |this, _: &ClickEvent, window, cx| this.open_composer(Target::Card(k.clone()), false, window, cx))),
            ))
        })
}

fn gap_row(text: String) -> Div {
    div()
        .flex()
        .items_center()
        .gap(px(8.))
        .pl(px(GUTTER + 8.))
        .pr(px(12.))
        .py(px(2.))
        .text_size(px(12.))
        .text_color(theme::muted())
        .bg(theme::unchanged_region())
        .child(widgets::icon(IconName::Ellipsis, 14.))
        .child(text)
}

fn line_no(num: Option<usize>) -> Div {
    div()
        .w(px(GUTTER))
        .flex_none()
        .pr(px(8.))
        .flex()
        .justify_end()
        .text_size(px(12.))
        .text_color(theme::line_number())
        .children(num.map(|n| n.to_string()))
}

/// Whether the open composer covers this line.
fn selected(this: &ReviewApp, card: &str, side: Side, num: usize) -> bool {
    matches!(&this.composer, Some(c) if matches!(&c.target, Target::Lines { card: k, side: s, start, end } if k == card && *s == side && (*start..=*end).contains(&num)))
}

/// The code of one line, with its colours, changed words, the −/+ mark and the hover "+" button.
fn code_cell(this: &ReviewApp, view: &CardView, card: &Card, side: Side, half: Option<&Half>, whole_row_bg: bool, cx: &mut Context<ReviewApp>) -> Stateful<Div> {
    let Some(h) = half else {
        // The same padding as a line, so both halves of every row are as wide.
        return div().id("blank").flex_1().min_w(px(0.)).pl(px(22.)).pr(px(12.)).bg(theme::blank_side());
    };
    let num = h.line.num;
    let group = SharedString::from(format!("l-{}-{}-{num}", card.key, side.as_str()));
    let styles = view.styles.get(&(side, num)).cloned().unwrap_or_default();
    let word_bg = if side == Side::Left { theme::del_word() } else { theme::add_word() };
    let words = view.words.get(&(side, num)).map(|w| w.iter().map(|r| (r.clone(), HighlightStyle { background_color: Some(word_bg), ..Default::default() })).collect::<Vec<_>>()).unwrap_or_default();
    let text = h.line.text.replace('\t', "    ");
    let highlights: Vec<_> = if text.len() == h.line.text.len() { gpui_kit::combine_highlights(styles, words).collect() } else { Vec::new() };
    let bg = match h.mark {
        Mark::Del if !whole_row_bg => Some(theme::del_line()),
        Mark::Add if !whole_row_bg => Some(theme::add_line()),
        _ => None,
    };
    let is_selected = selected(this, &card.key, side, num);
    let can_comment = this.pr.is_some() && this.threads.writable;
    let key = card.key.clone();
    div()
        .id(ElementId::Name(group.clone()))
        .group(group.clone())
        .relative()
        .flex_1()
        .min_w(px(0.))
        .pl(px(22.))
        .pr(px(12.))
        .min_h(px(ROW_H))
        .when_some(bg, |d, b| d.bg(b))
        .when(is_selected, |d| d.bg(gpui_kit::rgba(0x264f78ff)))
        .when(h.mark != Mark::Same, |d| {
            let (mark, color) = if h.mark == Mark::Del { ("−", theme::del_mark()) } else { ("+", theme::add_mark()) };
            d.child(div().absolute().left(px(8.)).top(px(0.)).opacity(0.7).text_color(color).child(mark))
        })
        .child(StyledText::new(text).with_highlights(highlights))
        .when(can_comment, |d| {
            d.child(
                div()
                    .id("plus")
                    .absolute()
                    .left(px(2.))
                    .top(px(1.))
                    .size(px(18.))
                    .rounded(px(4.))
                    .bg(theme::accent())
                    .text_color(gpui_kit::white())
                    .font_weight(FontWeight::BOLD)
                    .text_size(px(14.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .opacity(0.)
                    .group_hover(group, |s| s.opacity(1.))
                    .hover(|s| s.bg(theme::button_hover()))
                    .on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
                        let shift = e.modifiers().shift;
                        this.open_composer(Target::Lines { card: key.clone(), side, start: num, end: num }, shift, window, cx)
                    }))
                    .child("+"),
            )
        })
}

fn source_row(this: &ReviewApp, loaded: &Rc<Loaded>, c: usize, r: usize, cx: &mut Context<ReviewApp>) -> AnyElement {
    let card = &loaded.data.cards[c];
    let view = &loaded.views[c];
    let mono = cx.theme().mono_font_family.clone();
    let base = div().flex().w_full().font_family(mono).text_size(px(13.)).line_height(px(ROW_H));
    match this.mode {
        Mode::Split => match &view.split[r] {
            SplitRow::Gap(s) => gap_row(s.clone()).into_any_element(),
            SplitRow::Pair { left, right } if card.has_two_sides() => base
                .child(line_no(left.as_ref().map(|h| h.line.num)))
                .child(code_cell(this, view, card, Side::Left, left.as_ref(), false, cx))
                .child(line_no(right.as_ref().map(|h| h.line.num)).border_l_1().border_color(theme::border()))
                .child(code_cell(this, view, card, Side::Right, right.as_ref(), false, cx))
                .into_any_element(),
            // An added or removed cell has one side: it takes the whole width.
            SplitRow::Pair { left, right } => {
                let (side, half) = if right.is_some() { (Side::Right, right.as_ref()) } else { (Side::Left, left.as_ref()) };
                let tint = if side == Side::Right { theme::add_line() } else { theme::del_line() };
                base.bg(tint.opacity(0.45))
                    .child(line_no(half.map(|h| h.line.num)))
                    .child(code_cell(this, view, card, side, half, true, cx))
                    .into_any_element()
            }
        },
        Mode::Unified => match &card.rows[r] {
            Row::Gap(s) => gap_row(s.clone()).into_any_element(),
            Row::Same { base: b, head: h } => base
                .child(line_no(Some(b.num)))
                .child(line_no(Some(h.num)))
                .child(code_cell(this, view, card, Side::Right, Some(&Half { line: h.clone(), mark: Mark::Same }), false, cx))
                .into_any_element(),
            Row::Del(l) => base
                .bg(theme::del_line())
                .child(line_no(Some(l.num)))
                .child(line_no(None))
                .child(code_cell(this, view, card, Side::Left, Some(&Half { line: l.clone(), mark: Mark::Del }), true, cx))
                .into_any_element(),
            Row::Add(l) => base
                .bg(theme::add_line())
                .child(line_no(None))
                .child(line_no(Some(l.num)))
                .child(code_cell(this, view, card, Side::Right, Some(&Half { line: l.clone(), mark: Mark::Add }), true, cx))
                .into_any_element(),
        },
    }
}

fn md_block(this: &ReviewApp, card: &Card, row: usize, side: Side, s: &MdSide, changed: bool, one_sided: bool, marked: bool, cx: &mut Context<ReviewApp>) -> AnyElement {
    let group = SharedString::from(format!("md-{}-{row}-{}", card.key, side.as_str()));
    let mark = if side == Side::Left { theme::del_mark() } else { theme::add_mark() };
    let tint = if side == Side::Left { theme::del_line() } else { theme::add_line() };
    let can_comment = this.pr.is_some() && this.threads.writable;
    let key = card.key.clone();
    let (start, end) = (s.lines.start, s.lines.end.saturating_sub(1).max(s.lines.start));
    let is_selected = selected(this, &card.key, side, end);
    div()
        .id(ElementId::Name(group.clone()))
        .group(group.clone())
        .relative()
        .pl(px(12.))
        .pr(px(4.))
        .py(px(2.))
        .rounded(px(3.))
        .when(one_sided, |d| d.bg(tint.opacity(0.6)))
        // A change the words can't show, such as one inside a formula, tints the whole block.
        .when(changed && !one_sided && !marked, |d| d.bg(tint.opacity(0.55)))
        .when(is_selected, |d| d.bg(gpui_kit::rgba(0x264f7880)))
        .when(changed, |d| d.child(div().absolute().left(px(0.)).top(px(2.)).bottom(px(2.)).w(px(3.)).rounded(px(1.)).bg(mark)))
        .child(widgets::markdown(group.clone(), s.text.clone(), cx))
        .when(can_comment, |d| {
            d.child(
                div()
                    .id("plus")
                    .absolute()
                    .left(px(-22.))
                    .top(px(2.))
                    .size(px(18.))
                    .rounded(px(4.))
                    .bg(theme::accent())
                    .text_color(gpui_kit::white())
                    .font_weight(FontWeight::BOLD)
                    .text_size(px(14.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .opacity(0.)
                    .group_hover(group, |s| s.opacity(1.))
                    .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                        this.open_composer(Target::Lines { card: key.clone(), side, start, end }, false, window, cx)
                    }))
                    .child("+"),
            )
        })
        .into_any_element()
}

fn md_row(this: &ReviewApp, loaded: &Rc<Loaded>, c: usize, r: usize, cx: &mut Context<ReviewApp>) -> AnyElement {
    let card = &loaded.data.cards[c];
    let md = loaded.views[c].md.as_ref().expect("md row needs md");
    let row = &md.rows[r];
    let first = r == 0;
    let last = r + 1 == md.rows.len();
    let marked = [&row.base, &row.head].iter().any(|s| s.as_ref().is_some_and(|s| s.text.contains("<mark")));
    let col = |label: Option<(&'static str, Hsla)>| {
        div()
            .flex()
            .flex_col()
            .flex_1()
            .min_w(px(0.))
            .pl(px(32.))
            .pr(px(20.))
            .py(px(3.))
            .when(first, |d| d.pt(px(10.)))
            .when(last, |d| d.pb(px(12.)))
            .text_size(px(14.))
            .when_some(label.filter(|_| first), |d, (t, color)| d.child(widgets::col_label(t, color).pl(px(12.))))
    };
    if md.two {
        let left = col(Some(("BEFORE", theme::muted()))).children(row.base.as_ref().map(|s| md_block(this, card, r, Side::Left, s, row.changed, row.head.is_none(), marked, cx)));
        let right = col(Some(("AFTER", theme::muted()))).children(row.head.as_ref().map(|s| md_block(this, card, r, Side::Right, s, row.changed, row.base.is_none(), marked, cx)));
        div().flex().w_full().child(left).child(right.border_l_1().border_color(theme::border())).into_any_element()
    } else {
        let (side, s) = match (&row.head, &row.base) {
            (Some(h), _) => (Side::Right, h),
            (None, Some(b)) => (Side::Left, b),
            _ => return div().into_any_element(),
        };
        // A whole added or removed file or cell is tinted lightly: its coloured edge says the rest.
        let tint = match card.status {
            CellStatus::Added => Some(theme::add_line().opacity(0.35)),
            CellStatus::Removed => Some(theme::del_line().opacity(0.35)),
            _ => None,
        };
        div().flex().w_full().when_some(tint, |d, t| d.bg(t)).child(col(None).child(md_block(this, card, r, side, s, false, false, false, cx))).into_any_element()
    }
}

fn output_view(loaded: &Loaded, card: usize, o: &Output, mono: SharedString) -> AnyElement {
    let hash = format!("#{:08x}", o.hash as u32);
    let head = |what: String| div().flex().gap(px(6.)).text_size(px(11.)).text_color(theme::muted()).font_family(mono.clone()).child(what).child(hash.clone());
    let body = match &o.kind {
        OutputKind::Text { label, lines } => {
            let error = label == "error" || label == "stderr";
            div()
                .flex()
                .flex_col()
                .child(head(label.clone()))
                .child(
                    div()
                        .font_family(mono.clone())
                        .text_size(px(12.))
                        .line_height(px(17.))
                        .when(error, |d| d.text_color(theme::del_mark()))
                        .children(lines.iter().take(60).map(|l| div().child(if l.is_empty() { " ".to_string() } else { l.clone() })))
                        .when(lines.len() > 60, |d| d.child(div().text_color(theme::muted()).child(format!("… {} more lines", lines.len() - 60)))),
                )
        }
        OutputKind::Image { mime, .. } => div().flex().flex_col().gap(px(4.)).child(head(mime.clone())).children(
            loaded.views[card].images.get(&o.hash).map(|i| div().flex().child(div().bg(gpui_kit::white()).rounded(px(3.)).child(img(i.clone()).max_w(px(720.))))),
        ),
        OutputKind::Unsupported { mimes, plain } => div()
            .flex()
            .flex_col()
            .gap(px(2.))
            .child(head(mimes.join(", ")))
            .child(div().text_size(px(12.)).italic().text_color(theme::muted()).child("Needs a browser: not drawn here."))
            .children(plain.iter().take(10).map(|l| div().font_family(mono.clone()).text_size(px(12.)).child(l.clone()))),
    };
    div().mt(px(6.)).child(body).into_any_element()
}

fn outputs(loaded: &Rc<Loaded>, c: usize, mono: SharedString) -> AnyElement {
    let card = &loaded.data.cards[c];
    let column = |label: Option<(&'static str, Hsla)>, list: &[Output]| {
        div()
            .flex()
            .flex_col()
            .flex_1()
            .min_w(px(0.))
            .px(px(12.))
            .pt(px(4.))
            .pb(px(10.))
            .when_some(label, |d, (t, color)| d.child(widgets::col_label(t, color).mt(px(4.))))
            .when(list.is_empty(), |d| d.child(div().text_size(px(12.)).italic().text_color(theme::muted()).child("No output")))
            .children(list.iter().map(|o| output_view(loaded, c, o, mono.clone())))
    };
    let two = card.outputs_changed && card.status == CellStatus::Modified;
    let content = if two {
        div()
            .flex()
            .w_full()
            .child(column(Some(("BEFORE", theme::del_mark())), &card.base_outputs))
            .child(column(Some(("AFTER", theme::add_mark())), &card.head_outputs).border_l_1().border_color(theme::border()))
    } else {
        let list = if card.head_text.is_some() { &card.head_outputs } else { &card.base_outputs };
        div().flex().w_full().child(column(None, list))
    };
    content.border_t_1().border_color(theme::border()).into_any_element()
}
