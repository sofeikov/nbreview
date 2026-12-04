//! Parses an .ipynb file and records the raw JSON line of every source line.
//! GitHub anchors review comments to lines of the raw file, so this mapping lets a comment on
//! "cell 12, line 3" land on the right line of the notebook diff.

use super::json::{self, Node};
use anyhow::{Result, bail};
use base64::Engine as _;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CellType {
    Code,
    Markdown,
    Raw,
}

impl CellType {
    pub fn label(self) -> &'static str {
        match self {
            CellType::Code => "code",
            CellType::Markdown => "markdown",
            CellType::Raw => "raw",
        }
    }
}

#[derive(Debug, Clone)]
pub enum OutputKind {
    /// stdout, stderr, text/plain, or an error traceback.
    Text { label: String, lines: Vec<String> },
    /// A decoded image (PNG, JPEG, GIF or SVG bytes) and its MIME type.
    Image { mime: String, bytes: Vec<u8> },
    /// Rich output that needs a browser (text/html, Plotly, widgets). Only its MIME types are kept.
    Unsupported { mimes: Vec<String>, plain: Vec<String> },
}

#[derive(Debug, Clone)]
pub struct Output {
    pub kind: OutputKind,
    /// Content hash, so changed outputs can be told apart from unchanged ones.
    pub hash: u64,
}

#[derive(Debug, Clone)]
pub struct Cell {
    pub index: usize,
    pub id: String,
    pub cell_type: CellType,
    /// Source lines without their trailing newlines.
    pub source: Vec<String>,
    /// 1-based line of the raw JSON for each source line.
    pub json_lines: Vec<usize>,
    pub outputs: Vec<Output>,
    pub execution_count: Option<u64>,
}

#[derive(Debug, Clone, Default)]
pub struct Notebook {
    pub cells: Vec<Cell>,
    pub language: String,
}

impl Notebook {
    pub fn cell_by_id(&self, id: &str) -> Option<&Cell> {
        self.cells.iter().find(|c| c.id == id)
    }

    /// The cell and 0-based source line that a 1-based raw JSON line belongs to.
    pub fn source_at_json_line(&self, line: usize) -> Option<(&Cell, usize)> {
        self.cells.iter().find_map(|c| c.json_lines.iter().position(|&l| l == line).map(|i| (c, i)))
    }
}

pub fn parse_notebook(text: &str) -> Result<Notebook> {
    let root = json::parse(text)?;
    if root.get("cells").is_none() {
        bail!("not a Jupyter notebook");
    }
    let line_of = LineLocator::new(text);
    let metadata = root.get("metadata");
    let language = metadata
        .and_then(|m| m.get("kernelspec"))
        .and_then(|k| k.get("language"))
        .or_else(|| metadata.and_then(|m| m.get("language_info")).and_then(|l| l.get("name")))
        .and_then(Node::as_str)
        .unwrap_or("python")
        .to_string();

    let cells = root
        .get("cells")
        .map(Node::items)
        .unwrap_or_default()
        .iter()
        .enumerate()
        .map(|(index, node)| {
            let cell_type = match node.get("cell_type").and_then(Node::as_str) {
                Some("markdown") => CellType::Markdown,
                Some("raw") => CellType::Raw,
                _ => CellType::Code,
            };
            let id = node.get("id").and_then(Node::as_str).map(str::to_string).unwrap_or_else(|| format!("index-{index}"));
            let (source, json_lines) = read_source(node.get("source"), &line_of);
            Cell {
                index,
                id,
                cell_type,
                source,
                json_lines,
                outputs: node.get("outputs").map(|o| o.items().iter().map(read_output).collect()).unwrap_or_default(),
                execution_count: node.get("execution_count").and_then(Node::as_f64).map(|n| n as u64),
            }
        })
        .collect();
    Ok(Notebook { cells, language })
}

fn read_source(node: Option<&Node>, line_of: &LineLocator) -> (Vec<String>, Vec<usize>) {
    let mut source = Vec::new();
    let mut json_lines = Vec::new();
    let Some(node) = node else { return (source, json_lines) };
    // nbformat allows either a list of lines or one multi-line string.
    let parts: Vec<&Node> = match &node.value {
        json::Value::Array(items) => items.iter().collect(),
        _ => vec![node],
    };
    for part in parts {
        let Some(text) = part.as_str() else { continue };
        let line = line_of.line(part.offset);
        let mut pieces: Vec<&str> = text.split('\n').collect();
        if pieces.len() > 1 && pieces.last() == Some(&"") {
            pieces.pop();
        }
        for piece in pieces {
            source.push(piece.to_string());
            json_lines.push(line);
        }
    }
    (source, json_lines)
}

const IMAGE_MIMES: [&str; 4] = ["image/png", "image/jpeg", "image/gif", "image/svg+xml"];

fn read_output(node: &Node) -> Output {
    let raw = node.to_serde();
    let hash = fnv(&raw.to_string());
    let kind = match node.get("output_type").and_then(Node::as_str) {
        Some("stream") => OutputKind::Text {
            label: node.get("name").and_then(Node::as_str).unwrap_or("stdout").to_string(),
            lines: split_lines(&node.get("text").map(Node::joined_text).unwrap_or_default()),
        },
        Some("error") => {
            let trace: Vec<String> = node.get("traceback").map(|t| t.items().iter().filter_map(Node::as_str).map(strip_ansi).collect()).unwrap_or_default();
            let lines = split_lines(&trace.join("\n"));
            let keep = lines.len().saturating_sub(8);
            OutputKind::Text { label: "error".into(), lines: lines[keep..].to_vec() }
        }
        _ => {
            let data = node.get("data");
            let text_of = |mime: &str| data.and_then(|d| d.get(mime)).map(Node::joined_text);
            let image = IMAGE_MIMES.iter().find_map(|&mime| {
                let payload = text_of(mime)?;
                let bytes = if mime == "image/svg+xml" {
                    payload.into_bytes()
                } else {
                    let compact: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
                    base64::engine::general_purpose::STANDARD.decode(compact).ok()?
                };
                Some(OutputKind::Image { mime: mime.to_string(), bytes })
            });
            let plain = split_lines(&text_of("text/plain").unwrap_or_default());
            let mimes: Vec<String> = match data.map(|d| &d.value) {
                Some(json::Value::Object(entries)) => entries.iter().map(|(k, _)| k.clone()).collect(),
                _ => Vec::new(),
            };
            match image {
                Some(image) => image,
                None if mimes.iter().all(|m| m == "text/plain") => OutputKind::Text { label: "result".into(), lines: plain },
                None => OutputKind::Unsupported { mimes: mimes.into_iter().filter(|m| m != "text/plain").collect(), plain },
            }
        }
    };
    Output { kind, hash }
}

fn split_lines(text: &str) -> Vec<String> {
    let mut lines: Vec<String> = text.split('\n').map(str::to_string).collect();
    while lines.last().is_some_and(String::is_empty) {
        lines.pop();
    }
    lines
}

fn strip_ansi(text: &str) -> String {
    let re = regex::Regex::new("\u{1b}\\[[0-9;]*m").expect("valid regex");
    re.replace_all(text, "").into_owned()
}

pub fn fnv(text: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in text.bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

struct LineLocator {
    starts: Vec<usize>,
}

impl LineLocator {
    fn new(text: &str) -> Self {
        let mut starts = vec![0];
        starts.extend(text.bytes().enumerate().filter(|(_, b)| *b == b'\n').map(|(i, _)| i + 1));
        Self { starts }
    }

    /// 1-based line of a byte offset.
    fn line(&self, offset: usize) -> usize {
        self.starts.partition_point(|&s| s <= offset)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_source_lines_to_json_lines() {
        let text = r#"{
 "cells": [
  {
   "cell_type": "code",
   "id": "abc",
   "source": [
    "import os\n",
    "print(1)"
   ],
   "outputs": [{"output_type": "stream", "name": "stdout", "text": ["1\n"]}],
   "execution_count": 3
  }
 ],
 "metadata": {"kernelspec": {"language": "python"}}
}"#;
        let nb = parse_notebook(text).unwrap();
        let cell = &nb.cells[0];
        assert_eq!(cell.id, "abc");
        assert_eq!(cell.source, vec!["import os", "print(1)"]);
        assert_eq!(cell.json_lines, vec![7, 8]);
        assert_eq!(cell.execution_count, Some(3));
        assert!(matches!(&cell.outputs[0].kind, OutputKind::Text { lines, .. } if lines == &vec!["1".to_string()]));
        assert_eq!(nb.source_at_json_line(8).map(|(c, i)| (c.id.as_str(), i)), Some(("abc", 1)));
    }
}
