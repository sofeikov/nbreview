//! What the review window shows for one changed file, built from the pull request's data.
//! A notebook becomes one diff "file" per cell; any other file keeps GitHub's patch.

use crate::core::anchor::{self, Side};
use crate::core::diff::{self, CellPair, CellStatus};
use crate::core::notebook::{self, Cell, Notebook};
use crate::core::patch::{self, CommentableLines};
use crate::github::{GitHub, PrFile, PrInfo, Thread};
use anyhow::Result;

pub enum FileBody {
    Notebook { base: Notebook, head: Notebook, pairs: Vec<CellPair> },
    Text,
}

pub struct FileData {
    pub file: PrFile,
    pub body: FileBody,
    pub commentable: CommentableLines,
    /// The head version of a Markdown file, shown rendered above its diff.
    pub rendered: Option<String>,
}

/// Where a review thread is drawn.
#[derive(Debug, Clone, PartialEq)]
pub enum ThreadSpot {
    /// A line of one diff file: its path in the diff view, the side and the 1-based line.
    Line { diff_path: String, side: Side, line: usize },
    /// Under the header of one diff file (a whole cell, or a file comment).
    File { diff_path: String },
}

pub fn is_notebook(path: &str) -> bool {
    path.ends_with(".ipynb")
}

pub fn is_markdown(path: &str) -> bool {
    path.ends_with(".md") || path.ends_with(".markdown")
}

/// The path that names a cell in the diff view.
pub fn cell_diff_path(cell: &Cell) -> String {
    format!("cell-{}-{}", cell.index + 1, cell.id)
}

impl FileData {
    pub fn load(gh: &GitHub, pr: &PrInfo, file: PrFile) -> Result<Self> {
        let commentable = patch::parse_patch(file.patch.as_deref());
        let body = if is_notebook(&file.filename) {
            let read = |sha: &str| -> Result<Notebook> {
                Ok(match gh.get_content(pr, &file.filename, sha)? {
                    Some(text) => notebook::parse_notebook(&text)?,
                    None => Notebook::default(),
                })
            };
            let base = if file.status == "added" { Notebook::default() } else { read(&pr.base_sha)? };
            let head = if file.status == "removed" { Notebook::default() } else { read(&pr.head_sha)? };
            let pairs = diff::diff_cells(&base.cells, &head.cells);
            FileBody::Notebook { base, head, pairs }
        } else {
            FileBody::Text
        };
        let rendered = match is_markdown(&file.filename) && file.status != "removed" {
            true => gh.get_content(pr, &file.filename, &pr.head_sha)?,
            false => None,
        };
        Ok(Self { file, body, commentable, rendered })
    }

    /// A notebook pair compared outside any pull request, for `--local`.
    pub fn local(name: &str, base_text: &str, head_text: &str) -> Result<Self> {
        let base = notebook::parse_notebook(base_text)?;
        let head = notebook::parse_notebook(head_text)?;
        let pairs = diff::diff_cells(&base.cells, &head.cells);
        let file = PrFile { filename: name.into(), status: "modified".into(), additions: 0, deletions: 0, patch: None };
        Ok(Self { file, body: FileBody::Notebook { base, head, pairs }, commentable: CommentableLines::default(), rendered: None })
    }

    /// The unified patch the diff view parses.
    pub fn patch_text(&self) -> String {
        match &self.body {
            FileBody::Notebook { pairs, .. } => pairs.iter().map(|p| diff::cell_patch(&cell_diff_path(p.cell()), p)).collect(),
            FileBody::Text => {
                let name = &self.file.filename;
                let (old, new) = match self.file.status.as_str() {
                    "added" => ("/dev/null".to_string(), format!("b/{name}")),
                    "removed" => (format!("a/{name}"), "/dev/null".to_string()),
                    _ => (format!("a/{name}"), format!("b/{name}")),
                };
                let mut text = format!("diff --git a/{name} b/{name}\n--- {old}\n+++ {new}\n");
                if let Some(p) = &self.file.patch {
                    text.push_str(p);
                    if !p.ends_with('\n') {
                        text.push('\n');
                    }
                }
                text
            }
        }
    }

    pub fn pair_by_diff_path(&self, diff_path: &str) -> Option<&CellPair> {
        match &self.body {
            FileBody::Notebook { pairs, .. } => pairs.iter().find(|p| cell_diff_path(p.cell()) == diff_path),
            FileBody::Text => None,
        }
    }

    /// Where a thread on this file is drawn, or `None` to show it above the diff.
    pub fn locate(&self, t: &Thread) -> Option<ThreadSpot> {
        match &self.body {
            FileBody::Text => match t.line.filter(|_| !t.is_file) {
                Some(line) => Some(ThreadSpot::Line { diff_path: self.file.filename.clone(), side: t.diff_side, line }),
                None => None,
            },
            FileBody::Notebook { base, head, pairs } => {
                let first = t.comments.first()?;
                let (cell_id, side, src) = anchor::locate_notebook_thread(&first.body, t.line, t.original_line, t.diff_side, base, head)?;
                let pair = pairs.iter().find(|p| {
                    let c = match side {
                        Side::Left => p.base.as_ref(),
                        Side::Right => p.head.as_ref(),
                    };
                    c.is_some_and(|c| c.id == cell_id)
                })?;
                let diff_path = cell_diff_path(pair.cell());
                Some(match src {
                    Some(i) => ThreadSpot::Line { diff_path, side, line: i + 1 },
                    None => ThreadSpot::File { diff_path },
                })
            }
        }
    }
}

pub fn status_label(status: CellStatus) -> &'static str {
    match status {
        CellStatus::Unchanged => "unchanged",
        CellStatus::Modified => "modified",
        CellStatus::Added => "added",
        CellStatus::Removed => "removed",
    }
}
