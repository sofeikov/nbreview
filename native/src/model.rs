//! What the review page shows for one changed file: a list of cards. A notebook gives one card
//! per cell; any other file is one card. Each card holds its source diff as rows and, for
//! Markdown, both versions of the text for the rendered view.

use crate::core::anchor::{self, Side};
use crate::core::diff::{self, CellStatus, LineOp};
use crate::core::notebook::{self, CellType, Notebook, Output};
use crate::core::patch::{self, CommentableLines};
use crate::github::{GitHub, PrFile, PrInfo, Thread};
use anyhow::Result;

/// One line of a version: its 1-based number and text.
#[derive(Debug, Clone)]
pub struct Line {
    pub num: usize,
    pub text: String,
}

/// One row of a source diff, in unified order.
#[derive(Debug, Clone)]
pub enum Row {
    Same { base: Line, head: Line },
    Del(Line),
    Add(Line),
    /// Lines the patch leaves out, between hunks.
    Gap(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CardKind {
    Code,
    Markdown,
    Raw,
    /// A whole file that isn't a notebook.
    File,
}

#[derive(Debug, Clone)]
pub struct Card {
    /// Stable key: the cell's path in comments (`cell-N-id`) or the file name.
    pub key: String,
    pub kind: CardKind,
    pub status: CellStatus,
    pub moved: bool,
    pub source_changed: bool,
    pub outputs_changed: bool,
    /// "cell 3" or "cell 7 (was 6)".
    pub title: String,
    pub id: String,
    pub execution_count: Option<u64>,
    pub language: String,
    pub rows: Vec<Row>,
    /// Both versions of the source, for the rendered Markdown view.
    pub base_text: Option<Vec<String>>,
    pub head_text: Option<Vec<String>>,
    pub base_outputs: Vec<Output>,
    pub head_outputs: Vec<Output>,
}

impl Card {
    pub fn is_markdown(&self) -> bool {
        self.kind == CardKind::Markdown || (self.kind == CardKind::File && self.language == "markdown")
    }

    /// The first line of the head (or base) source, for folded summaries.
    pub fn preview(&self) -> String {
        let lines = self.head_text.as_ref().or(self.base_text.as_ref());
        lines.and_then(|l| l.iter().find(|s| !s.trim().is_empty())).cloned().unwrap_or_default()
    }

    /// An added or removed cell has one version, so its rows take the whole width.
    pub fn has_two_sides(&self) -> bool {
        self.kind == CardKind::File || matches!(self.status, CellStatus::Modified | CellStatus::Unchanged)
    }

    pub fn changed(&self) -> bool {
        self.status != CellStatus::Unchanged
    }
}

pub enum FileBody {
    Notebook { base: Notebook, head: Notebook },
    Text,
}

pub struct FileData {
    pub file: PrFile,
    pub body: FileBody,
    pub cards: Vec<Card>,
    pub commentable: CommentableLines,
}

/// Where a review thread is drawn.
#[derive(Debug, Clone, PartialEq)]
pub enum ThreadSpot {
    /// After a line of one card: the card key, the side and the 1-based line.
    Line { card: String, side: Side, line: usize },
    /// At the top of a card: a whole cell, or a file comment.
    Card { card: String },
}

pub fn is_notebook(path: &str) -> bool {
    path.ends_with(".ipynb")
}

pub fn is_markdown_path(path: &str) -> bool {
    path.ends_with(".md") || path.ends_with(".markdown") || path.ends_with(".qmd")
}

pub fn cell_key(cell: &notebook::Cell) -> String {
    format!("cell-{}-{}", cell.index + 1, cell.id)
}

pub fn language_of(path: &str) -> String {
    let ext = path.rsplit('.').next().unwrap_or_default();
    match ext {
        "py" => "python",
        "md" | "markdown" | "qmd" => "markdown",
        "ts" | "tsx" => "typescript",
        "js" | "mjs" | "cjs" => "javascript",
        "rs" => "rust",
        "json" => "json",
        "toml" => "toml",
        "yml" | "yaml" => "yaml",
        "sh" => "bash",
        "css" => "css",
        "html" => "html",
        "sql" => "sql",
        "go" => "go",
        _ => "text",
    }
    .to_string()
}

impl FileData {
    pub fn load(gh: &GitHub, pr: &PrInfo, file: PrFile) -> Result<Self> {
        let commentable = patch::parse_patch(file.patch.as_deref());
        let name = file.filename.clone();
        let read = |sha: &str| gh.get_content(pr, &name, sha);
        if is_notebook(&file.filename) {
            let parse = |text: Option<String>| -> Result<Notebook> { Ok(text.map(|t| notebook::parse_notebook(&t)).transpose()?.unwrap_or_default()) };
            let base = if file.status == "added" { Notebook::default() } else { parse(read(&pr.base_sha)?)? };
            let head = if file.status == "removed" { Notebook::default() } else { parse(read(&pr.head_sha)?)? };
            return Ok(Self::notebook(file, base, head, commentable));
        }
        let mut data = Self::text(file, commentable);
        if is_markdown_path(&data.file.filename) {
            let split = |t: Option<String>| t.map(|t| t.lines().map(str::to_string).collect::<Vec<_>>());
            let card = &mut data.cards[0];
            card.base_text = if data.file.status == "added" { None } else { split(read(&pr.base_sha)?) };
            card.head_text = if data.file.status == "removed" { None } else { split(read(&pr.head_sha)?) };
        }
        Ok(data)
    }

    /// A notebook pair compared outside any pull request, for `--local`.
    pub fn local(name: &str, base_text: &str, head_text: &str) -> Result<Self> {
        let base = notebook::parse_notebook(base_text)?;
        let head = notebook::parse_notebook(head_text)?;
        let file = PrFile { filename: name.into(), status: "modified".into(), additions: 0, deletions: 0, patch: None };
        Ok(Self::notebook(file, base, head, CommentableLines::default()))
    }

    fn notebook(file: PrFile, base: Notebook, head: Notebook, commentable: CommentableLines) -> Self {
        let lang = head.language.clone();
        let cards = diff::diff_cells(&base.cells, &head.cells)
            .into_iter()
            .map(|p| {
                let cell = p.cell().clone();
                let kind = match cell.cell_type {
                    CellType::Code => CardKind::Code,
                    CellType::Markdown => CardKind::Markdown,
                    CellType::Raw => CardKind::Raw,
                };
                let base_src = p.base.as_ref().map(|c| c.source.clone()).unwrap_or_default();
                let head_src = p.head.as_ref().map(|c| c.source.clone()).unwrap_or_default();
                let line = |src: &[String], i: usize| Line { num: i + 1, text: src[i].clone() };
                let rows = p
                    .lines
                    .iter()
                    .map(|op| match *op {
                        LineOp::Same { base, head } => Row::Same { base: line(&base_src, base), head: line(&head_src, head) },
                        LineOp::Del { base } => Row::Del(line(&base_src, base)),
                        LineOp::Add { head } => Row::Add(line(&head_src, head)),
                    })
                    .collect();
                let mut title = format!("cell {}", cell.index + 1);
                if let (Some(b), Some(h)) = (&p.base, &p.head) {
                    if b.index != h.index {
                        title = format!("cell {} (was {})", h.index + 1, b.index + 1);
                    }
                }
                Card {
                    key: cell_key(&cell),
                    kind,
                    status: p.status,
                    moved: p.moved,
                    source_changed: p.source_changed,
                    outputs_changed: p.outputs_changed,
                    title,
                    id: cell.id.clone(),
                    execution_count: cell.execution_count,
                    language: if kind == CardKind::Markdown { "markdown".into() } else { lang.clone() },
                    rows,
                    base_text: p.base.as_ref().map(|c| c.source.clone()),
                    head_text: p.head.as_ref().map(|c| c.source.clone()),
                    base_outputs: p.base.as_ref().map(|c| c.outputs.clone()).unwrap_or_default(),
                    head_outputs: p.head.as_ref().map(|c| c.outputs.clone()).unwrap_or_default(),
                }
            })
            .collect();
        Self { file, body: FileBody::Notebook { base, head }, cards, commentable }
    }

    fn text(file: PrFile, commentable: CommentableLines) -> Self {
        let status = match file.status.as_str() {
            "added" => CellStatus::Added,
            "removed" => CellStatus::Removed,
            _ => CellStatus::Modified,
        };
        let card = Card {
            key: file.filename.clone(),
            kind: CardKind::File,
            status,
            moved: false,
            source_changed: true,
            outputs_changed: false,
            title: file.filename.rsplit('/').next().unwrap_or_default().to_string(),
            id: String::new(),
            execution_count: None,
            language: language_of(&file.filename),
            rows: patch_rows(file.patch.as_deref()),
            base_text: None,
            head_text: None,
            base_outputs: Vec::new(),
            head_outputs: Vec::new(),
        };
        Self { file, body: FileBody::Text, cards: vec![card], commentable }
    }

    pub fn card(&self, key: &str) -> Option<&Card> {
        self.cards.iter().find(|c| c.key == key)
    }

    /// Where a thread on this file is drawn, or `None` to show it above the cards.
    pub fn locate(&self, t: &Thread) -> Option<ThreadSpot> {
        match &self.body {
            FileBody::Text => {
                let card = self.file.filename.clone();
                Some(match t.line.filter(|_| !t.is_file) {
                    Some(line) => ThreadSpot::Line { card, side: t.diff_side, line },
                    None => ThreadSpot::Card { card },
                })
            }
            FileBody::Notebook { base, head } => {
                let first = t.comments.first()?;
                let (cell_id, side, src) = anchor::locate_notebook_thread(&first.body, t.line, t.original_line, t.diff_side, base, head)?;
                let card = self.cards.iter().find(|c| c.id == cell_id)?.key.clone();
                Some(match src {
                    Some(i) => ThreadSpot::Line { card, side, line: i + 1 },
                    None => ThreadSpot::Card { card },
                })
            }
        }
    }

    /// The cell a card shows, on one side.
    pub fn cell(&self, key: &str, side: Side) -> Option<&notebook::Cell> {
        let FileBody::Notebook { base, head } = &self.body else { return None };
        let id = &self.card(key)?.id;
        match side {
            Side::Left => base.cell_by_id(id),
            Side::Right => head.cell_by_id(id),
        }
    }
}

/// Rows of a GitHub patch, with a gap row where the patch skips lines.
fn patch_rows(patch: Option<&str>) -> Vec<Row> {
    let mut rows = Vec::new();
    let Some(patch) = patch else { return rows };
    let hunk = regex::Regex::new(r"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)").expect("valid regex");
    let (mut l, mut r) = (0usize, 0usize);
    for line in patch.lines() {
        if let Some(c) = hunk.captures(line) {
            let (nl, nr): (usize, usize) = (c[1].parse().unwrap_or(1), c[2].parse().unwrap_or(1));
            let skipped = nr.saturating_sub(r.max(1));
            if !rows.is_empty() || nr > 1 {
                let scope = c[3].trim();
                let what = if skipped > 0 && !rows.is_empty() { format!("{skipped} unchanged lines") } else { "unchanged lines".to_string() };
                rows.push(Row::Gap(if scope.is_empty() { what } else { format!("{what} · {scope}") }));
            }
            l = nl;
            r = nr;
            continue;
        }
        let text = line.get(1..).unwrap_or_default().to_string();
        match line.as_bytes().first() {
            Some(b'+') => {
                rows.push(Row::Add(Line { num: r, text }));
                r += 1;
            }
            Some(b'-') => {
                rows.push(Row::Del(Line { num: l, text }));
                l += 1;
            }
            Some(b'\\') => {}
            _ => {
                rows.push(Row::Same { base: Line { num: l, text: text.clone() }, head: Line { num: r, text } });
                l += 1;
                r += 1;
            }
        }
    }
    rows
}

pub fn status_label(status: CellStatus) -> &'static str {
    match status {
        CellStatus::Unchanged => "unchanged",
        CellStatus::Modified => "modified",
        CellStatus::Added => "added",
        CellStatus::Removed => "removed",
    }
}
