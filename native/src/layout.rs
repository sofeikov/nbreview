//! The review page as a flat list of items: card heads, source rows, thread rows, rendered
//! Markdown blocks and outputs. The list draws only the items on screen, so a long file stays fast.
//! A card's rows, colours and word marks are worked out once per file, in `CardView`.

use crate::core::anchor::Side;
use crate::core::diff::CellStatus;
use crate::core::latex;
use crate::core::mdblocks::{self, BlockRow};
use crate::core::notebook::OutputKind;
use crate::core::words;
use crate::model::{Card, FileData, Line, Row, ThreadSpot};
use crate::syntax::{self, LineStyles};
use gpui_kit::{Image, ImageFormat};
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Split,
    Unified,
}

/// Which cells the page shows: the changed ones with the rest folded, or all of them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    Changes,
    All,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mark {
    Same,
    Del,
    Add,
}

#[derive(Debug, Clone)]
pub struct Half {
    pub line: Line,
    pub mark: Mark,
}

/// One row of the side-by-side view.
#[derive(Debug, Clone)]
pub enum SplitRow {
    Pair { left: Option<Half>, right: Option<Half> },
    Gap(String),
}

/// One block row of a rendered Markdown diff. Each side holds the Markdown to draw, with its
/// changed words marked, and the 1-based source lines the block covers.
#[derive(Debug, Clone)]
pub struct MdSide {
    pub text: String,
    pub lines: Range<usize>,
}

#[derive(Debug, Clone)]
pub struct MdRow {
    pub base: Option<MdSide>,
    pub head: Option<MdSide>,
    pub changed: bool,
}

pub struct MdView {
    pub rows: Vec<MdRow>,
    /// Both versions exist, so the view has a BEFORE and an AFTER column.
    pub two: bool,
}

pub struct CardView {
    pub split: Vec<SplitRow>,
    /// Changed byte ranges inside a changed line, by side and 1-based line.
    pub words: HashMap<(Side, usize), Vec<Range<usize>>>,
    pub styles: HashMap<(Side, usize), LineStyles>,
    pub md: Option<MdView>,
    /// Decoded pictures of the outputs, by output hash.
    pub images: HashMap<u64, Arc<Image>>,
    pub additions: usize,
    pub deletions: usize,
}

impl CardView {
    pub fn new(card: &Card) -> Self {
        let mut words = HashMap::new();
        let split = split_rows(&card.rows, &mut words);
        let mut left = Vec::new();
        let mut right = Vec::new();
        let (mut additions, mut deletions) = (0, 0);
        for r in &card.rows {
            match r {
                Row::Same { base, head } => {
                    left.push((base.num, base.text.as_str()));
                    right.push((head.num, head.text.as_str()));
                }
                Row::Del(l) => {
                    deletions += 1;
                    left.push((l.num, l.text.as_str()));
                }
                Row::Add(l) => {
                    additions += 1;
                    right.push((l.num, l.text.as_str()));
                }
                Row::Gap(_) => {}
            }
        }
        let mut styles = HashMap::new();
        for (side, lines) in [(Side::Left, &left), (Side::Right, &right)] {
            for (num, s) in syntax::highlight(&card.language, lines) {
                styles.insert((side, num), s);
            }
        }
        let md = card.is_markdown().then(|| md_view(card)).flatten();
        let mut images = HashMap::new();
        for o in card.base_outputs.iter().chain(&card.head_outputs) {
            if let OutputKind::Image { mime, bytes } = &o.kind {
                let format = match mime.as_str() {
                    "image/jpeg" => ImageFormat::Jpeg,
                    "image/gif" => ImageFormat::Gif,
                    "image/svg+xml" => ImageFormat::Svg,
                    _ => ImageFormat::Png,
                };
                images.entry(o.hash).or_insert_with(|| Arc::new(Image::from_bytes(format, bytes.clone())));
            }
        }
        Self { split, words, styles, md, images, additions, deletions }
    }
}

/// Pairs the removed and added lines of each change, in order, and marks their changed words.
fn split_rows(rows: &[Row], words: &mut HashMap<(Side, usize), Vec<Range<usize>>>) -> Vec<SplitRow> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < rows.len() {
        match &rows[i] {
            Row::Same { base, head } => {
                out.push(SplitRow::Pair { left: Some(Half { line: base.clone(), mark: Mark::Same }), right: Some(Half { line: head.clone(), mark: Mark::Same }) });
                i += 1;
            }
            Row::Gap(s) => {
                out.push(SplitRow::Gap(s.clone()));
                i += 1;
            }
            _ => {
                let mut dels = Vec::new();
                let mut adds = Vec::new();
                while let Some(r) = rows.get(i) {
                    match r {
                        Row::Del(l) => dels.push(l.clone()),
                        Row::Add(l) => adds.push(l.clone()),
                        _ => break,
                    }
                    i += 1;
                }
                for k in 0..dels.len().max(adds.len()) {
                    let (d, a) = (dels.get(k), adds.get(k));
                    if let (Some(d), Some(a)) = (d, a) {
                        if let Some((wd, wa)) = words::word_diff(&d.text, &a.text) {
                            words.insert((Side::Left, d.num), wd);
                            words.insert((Side::Right, a.num), wa);
                        }
                    }
                    out.push(SplitRow::Pair {
                        left: d.map(|l| Half { line: l.clone(), mark: Mark::Del }),
                        right: a.map(|l| Half { line: l.clone(), mark: Mark::Add }),
                    });
                }
            }
        }
    }
    out
}

fn md_side(block: &mdblocks::Block, text: String) -> MdSide {
    let start = block.line + 1;
    MdSide { text, lines: start..start + block.text.lines().count().max(1) }
}

fn md_view(card: &Card) -> Option<MdView> {
    let base = card.base_text.as_ref();
    let head = card.head_text.as_ref();
    if base.is_none() && head.is_none() {
        return None;
    }
    let blocks = |t: Option<&Vec<String>>| t.map(|t| mdblocks::split_blocks(t)).unwrap_or_default();
    let (bb, hb) = (blocks(base), blocks(head));
    let rows = mdblocks::align_blocks(&bb, &hb)
        .into_iter()
        .map(|r: BlockRow| {
            let changed = r.changed();
            let (bt, ht) = match (&r.base, &r.head) {
                (Some(b), Some(h)) if changed => mdblocks::mark_words(&b.text, &h.text),
                (b, h) => (b.as_ref().map(|b| b.text.clone()).unwrap_or_default(), h.as_ref().map(|h| h.text.clone()).unwrap_or_default()),
            };
            let (bt, ht) = (latex::markdown_math(&bt), latex::markdown_math(&ht));
            MdRow { base: r.base.as_ref().map(|b| md_side(b, bt)), head: r.head.as_ref().map(|h| md_side(h, ht)), changed }
        })
        .collect();
    Some(MdView { rows, two: base.is_some() && head.is_some() })
}

/// Where a new comment goes: a whole card, or lines of one side.
#[derive(Debug, Clone, PartialEq)]
pub enum Target {
    Card(String),
    Lines { card: String, side: Side, start: usize, end: usize },
}

impl Target {
    pub fn card(&self) -> &str {
        match self {
            Target::Card(c) | Target::Lines { card: c, .. } => c,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Item {
    /// Threads that can't be put on a cell or line.
    FileThreads(Vec<usize>),
    /// A run of unchanged cards, folded.
    Fold(Range<usize>),
    Head(usize),
    /// Whole-card threads, and the composer for a whole-card comment.
    CardThreads { card: usize, threads: Vec<usize>, composer: bool },
    Row { card: usize, row: usize },
    /// A run of unchanged rows inside a changed card, folded.
    LineFold { card: usize, rows: Range<usize> },
    /// The threads below a row: those on the left side and those on the right. A unified view
    /// puts every thread in `left`.
    /// `two` draws them in two columns, under the old and the new version.
    Threads { card: usize, left: Vec<usize>, right: Vec<usize>, composer: Option<Side>, two: bool },
    Md { card: usize, row: usize },
    Outputs(usize),
    End(usize),
}

pub struct LayoutInput<'a> {
    pub data: &'a FileData,
    pub views: &'a [CardView],
    pub mode: Mode,
    pub scope: Scope,
    /// Thread indices of this file and where each is drawn.
    pub threads: &'a [(usize, Option<ThreadSpot>)],
    pub expanded_cards: &'a HashSet<String>,
    pub expanded_lines: &'a HashSet<(String, usize)>,
    pub source_view: &'a HashSet<String>,
    pub composer: Option<&'a Target>,
}

pub struct Layout {
    pub items: Vec<Item>,
    /// Items where a change starts, for the previous and next change buttons.
    pub changes: Vec<usize>,
}

/// Rows of unchanged context kept on each side of a change.
const CONTEXT: usize = 3;

pub fn build(input: &LayoutInput) -> Layout {
    let data = input.data;
    let mut items = Vec::new();
    let mut changes = Vec::new();
    let mut unplaced = Vec::new();
    let mut card_threads: HashMap<usize, Vec<usize>> = HashMap::new();
    let mut line_threads: HashMap<(usize, Side, usize), Vec<usize>> = HashMap::new();
    for (ti, spot) in input.threads {
        let card_ix = |key: &str| data.cards.iter().position(|c| c.key == key);
        match spot {
            Some(ThreadSpot::Card { card }) => match card_ix(card) {
                Some(c) => card_threads.entry(c).or_default().push(*ti),
                None => unplaced.push(*ti),
            },
            Some(ThreadSpot::Line { card, side, line }) => match card_ix(card) {
                Some(c) => line_threads.entry((c, *side, *line)).or_default().push(*ti),
                None => unplaced.push(*ti),
            },
            None => unplaced.push(*ti),
        }
    }
    if !unplaced.is_empty() {
        items.push(Item::FileThreads(unplaced));
    }
    let with_threads: HashSet<usize> = card_threads.keys().copied().chain(line_threads.keys().map(|k| k.0)).collect();
    let has_threads = |c: usize| with_threads.contains(&c);
    let composer_card = input.composer.and_then(|t| data.cards.iter().position(|c| c.key == t.card()));
    let shown = |c: usize| {
        let card = &data.cards[c];
        input.scope == Scope::All || card.changed() || input.expanded_cards.contains(&card.key) || has_threads(c) || composer_card == Some(c)
    };
    let mut c = 0;
    while c < data.cards.len() {
        if !shown(c) {
            let start = c;
            while c < data.cards.len() && !shown(c) {
                c += 1;
            }
            items.push(Item::Fold(start..c));
            continue;
        }
        card_items(input, c, &mut card_threads, &mut line_threads, &mut items, &mut changes);
        c += 1;
    }
    Layout { items, changes }
}

fn card_items(
    input: &LayoutInput,
    c: usize,
    card_threads: &mut HashMap<usize, Vec<usize>>,
    line_threads: &mut HashMap<(usize, Side, usize), Vec<usize>>,
    items: &mut Vec<Item>,
    changes: &mut Vec<usize>,
) {
    let card = &input.data.cards[c];
    let view = &input.views[c];
    if matches!(card.status, CellStatus::Added | CellStatus::Removed) || (card.changed() && !card.source_changed) {
        changes.push(items.len());
    }
    items.push(Item::Head(c));
    let composer_here = input.composer.filter(|t| t.card() == card.key);
    let rendered = card.is_markdown() && !input.source_view.contains(&card.key) && view.md.is_some();

    // Lines that the page shows, so threads elsewhere go to the top of the card.
    let mut shown_lines: HashSet<(Side, usize)> = HashSet::new();
    if !rendered {
        for r in &card.rows {
            match r {
                Row::Same { base, head } => {
                    shown_lines.insert((Side::Left, base.num));
                    shown_lines.insert((Side::Right, head.num));
                }
                Row::Del(l) => {
                    shown_lines.insert((Side::Left, l.num));
                }
                Row::Add(l) => {
                    shown_lines.insert((Side::Right, l.num));
                }
                Row::Gap(_) => {}
            }
        }
    }
    let mut top: Vec<usize> = card_threads.remove(&c).unwrap_or_default();
    let mine: Vec<(Side, usize)> = line_threads.keys().filter(|k| k.0 == c).map(|k| (k.1, k.2)).collect();
    // In the rendered view a thread goes below the block that holds its line.
    let mut md_threads: HashMap<(usize, Side), Vec<usize>> = HashMap::new();
    for (side, line) in mine {
        if rendered {
            let md = view.md.as_ref().expect("rendered has md");
            let row = md
                .rows
                .iter()
                .enumerate()
                .filter_map(|(i, r)| {
                    let s = if side == Side::Left { r.base.as_ref() } else { r.head.as_ref() };
                    s.filter(|s| s.lines.start <= line).map(|_| i)
                })
                .last();
            let list = line_threads.remove(&(c, side, line)).unwrap_or_default();
            match row {
                Some(r) => md_threads.entry((r, side)).or_default().extend(list),
                None => top.extend(list),
            }
        } else if !shown_lines.contains(&(side, line)) {
            top.extend(line_threads.remove(&(c, side, line)).unwrap_or_default());
        }
    }
    let card_composer = matches!(composer_here, Some(Target::Card(_)));
    let lines_composer = match composer_here {
        Some(Target::Lines { side, end, .. }) => Some((*side, *end)),
        _ => None,
    };
    // A composer on a line the page doesn't show goes to the top as well.
    let composer_on_top = lines_composer.is_some_and(|(side, end)| !rendered && !shown_lines.contains(&(side, end)));
    if !top.is_empty() || card_composer || composer_on_top {
        items.push(Item::CardThreads { card: c, threads: top, composer: card_composer || composer_on_top });
    }

    if rendered {
        let md = view.md.as_ref().expect("rendered has md");
        for (r, row) in md.rows.iter().enumerate() {
            if row.changed && !(r > 0 && md.rows[r - 1].changed) {
                changes.push(items.len());
            }
            items.push(Item::Md { card: c, row: r });
            let left = md_threads.remove(&(r, Side::Left)).unwrap_or_default();
            let right = md_threads.remove(&(r, Side::Right)).unwrap_or_default();
            let composer = lines_composer.and_then(|(side, end)| {
                let s = if side == Side::Left { row.base.as_ref() } else { row.head.as_ref() };
                s.filter(|s| s.lines.contains(&end) || s.lines.end == end).map(|_| side)
            });
            if !left.is_empty() || !right.is_empty() || composer.is_some() {
                let (left, right) = if md.two { (left, right) } else { ([left, right].concat(), Vec::new()) };
                items.push(Item::Threads { card: c, left, right, composer, two: md.two });
            }
        }
    } else {
        let take = |side: Side, num: usize, lt: &mut HashMap<(usize, Side, usize), Vec<usize>>| lt.remove(&(c, side, num)).unwrap_or_default();
        let composer_at = |side: Side, num: usize| lines_composer.filter(|&(s, e)| s == side && e == num).map(|_| side);
        // Which rows to fold: long unchanged runs inside a changed card.
        let row_count = if input.mode == Mode::Split { view.split.len() } else { card.rows.len() };
        let unchanged = |i: usize| match input.mode {
            Mode::Split => matches!(&view.split[i], SplitRow::Pair { left: Some(Half { mark: Mark::Same, .. }), right: Some(_) }),
            Mode::Unified => matches!(&card.rows[i], Row::Same { .. }),
        };
        let row_lines = |i: usize| -> Vec<(Side, usize)> {
            match input.mode {
                Mode::Split => match &view.split[i] {
                    SplitRow::Pair { left, right } => {
                        let mut v = Vec::new();
                        if let Some(h) = left {
                            v.push((Side::Left, h.line.num));
                        }
                        if let Some(h) = right {
                            v.push((Side::Right, h.line.num));
                        }
                        v
                    }
                    SplitRow::Gap(_) => Vec::new(),
                },
                Mode::Unified => match &card.rows[i] {
                    Row::Same { base, head } => vec![(Side::Left, base.num), (Side::Right, head.num)],
                    Row::Del(l) => vec![(Side::Left, l.num)],
                    Row::Add(l) => vec![(Side::Right, l.num)],
                    Row::Gap(_) => Vec::new(),
                },
            }
        };
        let busy_row = |i: usize, lt: &HashMap<(usize, Side, usize), Vec<usize>>| {
            row_lines(i).iter().any(|&(s, n)| lt.contains_key(&(c, s, n)) || lines_composer == Some((s, n)))
        };
        let mut folds: Vec<Range<usize>> = Vec::new();
        if card.changed() && card.source_changed {
            let mut i = 0;
            while i < row_count {
                if !unchanged(i) {
                    i += 1;
                    continue;
                }
                let start = i;
                while i < row_count && unchanged(i) {
                    i += 1;
                }
                let keep_before = if start == 0 { 0 } else { CONTEXT };
                let keep_after = if i == row_count { 0 } else { CONTEXT };
                let (a, b) = (start + keep_before, i.saturating_sub(keep_after));
                if b > a + 1 && !input.expanded_lines.contains(&(card.key.clone(), a)) && !(a..b).any(|r| busy_row(r, line_threads)) {
                    folds.push(a..b);
                }
            }
        }
        let mut i = 0;
        let mut prev_changed = false;
        while i < row_count {
            if let Some(f) = folds.iter().find(|f| f.start == i) {
                items.push(Item::LineFold { card: c, rows: f.clone() });
                i = f.end;
                prev_changed = false;
                continue;
            }
            let changed = !unchanged(i) && !matches!(input.mode, Mode::Split if matches!(view.split[i], SplitRow::Gap(_))) && !matches!(input.mode, Mode::Unified if matches!(card.rows[i], Row::Gap(_)));
            if changed && !prev_changed && card.status == CellStatus::Modified {
                changes.push(items.len());
            }
            prev_changed = changed;
            items.push(Item::Row { card: c, row: i });
            let mut left = Vec::new();
            let mut right = Vec::new();
            let mut composer = None;
            for (side, num) in row_lines(i) {
                let list = take(side, num, line_threads);
                if side == Side::Left { left.extend(list) } else { right.extend(list) }
                composer = composer.or(composer_at(side, num));
            }
            if !left.is_empty() || !right.is_empty() || composer.is_some() {
                let two = input.mode == Mode::Split && card.has_two_sides();
                let (left, right) = if two { (left, right) } else { ([left, right].concat(), Vec::new()) };
                items.push(Item::Threads { card: c, left, right, composer, two });
            }
            i += 1;
        }
    }
    if !card.base_outputs.is_empty() || !card.head_outputs.is_empty() {
        items.push(Item::Outputs(c));
    }
    items.push(Item::End(c));
}
