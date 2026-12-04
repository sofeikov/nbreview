//! Translates between "a comment on line N of a notebook cell" and a GitHub review comment.
//!
//! A new comment becomes a line comment on the raw .ipynb line when GitHub allows it (the line
//! is in the diff), otherwise a file comment. The body carries the same readable header and
//! hidden marker `<!-- nbreview:{…} -->` as the VS Code extension writes, so both tools put the
//! thread back on the right cell.

use super::notebook::{Cell, CellType, Notebook};
use super::patch::CommentableLines;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Side {
    #[serde(rename = "LEFT")]
    Left,
    #[serde(rename = "RIGHT")]
    Right,
}

impl Side {
    pub fn as_str(self) -> &'static str {
        match self {
            Side::Left => "LEFT",
            Side::Right => "RIGHT",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MarkerKind {
    Source,
    Cell,
    Output,
}

/// The hidden marker. Field order and names match the extension's JSON.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Marker {
    pub v: u32,
    pub cell: String,
    pub side: Side,
    pub kind: MarkerKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end: Option<usize>,
    #[serde(rename = "outputIndex", skip_serializing_if = "Option::is_none")]
    pub output_index: Option<usize>,
}

/// Where a new comment goes on GitHub.
#[derive(Debug, Clone)]
pub struct NewThread {
    pub path: String,
    pub side: Side,
    /// `None` makes a file comment.
    pub line: Option<usize>,
    pub start_line: Option<usize>,
    pub body: String,
}

const HEADER_END: &str = "<!-- /nbreview -->";

/// Plans a comment on 0-based source lines `start..=end` of a notebook cell.
pub fn plan_cell_comment(path: &str, cell: &Cell, side: Side, start: usize, end: usize, commentable: &CommentableLines, text: &str) -> NewThread {
    let marker = Marker { v: 1, cell: cell.id.clone(), side, kind: MarkerKind::Source, start: Some(start), end: Some(end), output_index: None };
    let body = compose(&marker, &render_header(path, cell, &marker), text);
    let allowed = match side {
        Side::Left => &commentable.left,
        Side::Right => &commentable.right,
    };
    let (json_start, json_end) = (cell.json_lines.get(start).copied(), cell.json_lines.get(end).copied());
    match (json_start, json_end) {
        (Some(js), Some(je)) if allowed.contains(&je) => {
            let multi = js != je && (js..=je).all(|l| allowed.contains(&l));
            NewThread { path: path.into(), side, line: Some(je), start_line: multi.then_some(js), body }
        }
        _ => NewThread { path: path.into(), side, line: None, start_line: None, body },
    }
}

/// Plans a comment on a whole notebook cell. It sits on the cell's first source line when GitHub
/// allows it, so it still shows next to the cell on github.com.
pub fn plan_whole_cell_comment(path: &str, cell: &Cell, side: Side, commentable: &CommentableLines, text: &str) -> NewThread {
    let marker = Marker { v: 1, cell: cell.id.clone(), side, kind: MarkerKind::Cell, start: None, end: None, output_index: None };
    let body = compose(&marker, &render_header(path, cell, &marker), text);
    let allowed = match side {
        Side::Left => &commentable.left,
        Side::Right => &commentable.right,
    };
    let line = cell.json_lines.first().copied().filter(|l| allowed.contains(l));
    NewThread { path: path.into(), side, line, start_line: None, body }
}

fn render_header(path: &str, cell: &Cell, marker: &Marker) -> String {
    let (start, end) = match marker.kind {
        MarkerKind::Source => (marker.start.unwrap_or(0), marker.end.unwrap_or(0)),
        _ => (0, cell.source.len().min(3).saturating_sub(1)),
    };
    let where_ = if marker.kind == MarkerKind::Cell {
        "whole cell".to_string()
    } else if start == end { format!("line {}", start + 1) } else { format!("lines {}–{}", start + 1, end + 1) };
    let old = if marker.side == Side::Left { " (old version)" } else { "" };
    let title = format!("**📓 cell {} · `{}` · {} · {}** — `{}`{}", cell.index + 1, cell.id, cell.cell_type.label(), where_, path, old);
    let lang = match cell.cell_type {
        CellType::Code => "python",
        CellType::Markdown => "markdown",
        CellType::Raw => "",
    };
    let quoted: Vec<&String> = cell.source.iter().skip(start).take(end + 1 - start).collect();
    if quoted.is_empty() {
        return title;
    }
    let mut fence = vec![format!("```{lang}")];
    fence.extend(quoted.iter().take(6).map(|l| l.to_string()));
    if quoted.len() > 6 {
        fence.push("…".into());
    }
    fence.push("```".into());
    std::iter::once(title).chain(fence.into_iter().map(|l| format!("> {l}"))).collect::<Vec<_>>().join("\n")
}

fn compose(marker: &Marker, header: &str, text: &str) -> String {
    let json = serde_json::to_string(marker).expect("marker serializes");
    format!("<!-- nbreview:{json} -->\n{header}\n{HEADER_END}\n\n{text}")
}

/// The reviewer's text and the marker of a comment body.
pub fn parse_body(body: &str) -> (Option<Marker>, String) {
    let re = regex::Regex::new(r"<!--\s*nbreview:(\{.*?\})\s*-->").expect("valid regex");
    let Some(m) = re.captures(body) else { return (None, body.to_string()) };
    let marker = serde_json::from_str(&m[1]).ok();
    let text = match body.find(HEADER_END) {
        Some(at) => body[at + HEADER_END.len()..].trim().to_string(),
        None => re.replace(body, "").trim().to_string(),
    };
    // A suggestion made on a notebook is stored as notebook JSON lines; the reviewer wrote code.
    (marker, decode_suggestion(&text))
}

/// Turns a suggestion stored as notebook JSON lines back into the code it puts in place.
fn decode_suggestion(text: &str) -> String {
    let re = regex::Regex::new(r"(?s)```suggestion[^\n]*\n(.*?)```").expect("valid regex");
    let Some(m) = re.captures(text) else { return text.to_string() };
    let inner = m.get(1).map_or("", |g| g.as_str());
    if inner.is_empty() {
        return text.to_string();
    }
    let json_line = regex::Regex::new(r#"^\s*("(?:[^"\\]|\\.)*"),?$"#).expect("valid regex");
    let mut code = Vec::new();
    for line in inner.strip_suffix('\n').unwrap_or(inner).split('\n') {
        let Some(c) = json_line.captures(line) else { return text.to_string() };
        let Ok(decoded) = serde_json::from_str::<String>(&c[1]) else { return text.to_string() };
        code.push(decoded.strip_suffix('\n').unwrap_or(&decoded).to_string());
    }
    let whole = m.get(0).expect("match").range();
    format!("{}```suggestion\n{}\n```{}", &text[..whole.start], code.join("\n"), &text[whole.end..])
}

/// Where a GitHub thread on a notebook goes: the cell id, the side and the 0-based source line
/// (`None` for the whole cell). `None` means a file comment with no cell.
pub fn locate_notebook_thread(
    body: &str,
    line: Option<usize>,
    original_line: Option<usize>,
    diff_side: Side,
    base: &Notebook,
    head: &Notebook,
) -> Option<(String, Side, Option<usize>)> {
    if let (Some(marker), _) = parse_body(body) {
        let preferred = if marker.side == Side::Left { base } else { head };
        for (nb, side) in [(preferred, marker.side), (head, Side::Right), (base, Side::Left)] {
            if let Some(cell) = nb.cell_by_id(&marker.cell) {
                let src = marker.end.filter(|&e| marker.kind == MarkerKind::Source && e < cell.source.len());
                return Some((cell.id.clone(), side, src));
            }
        }
    }
    let nb = if diff_side == Side::Left { base } else { head };
    line.or(original_line)
        .and_then(|l| nb.source_at_json_line(l))
        .map(|(cell, i)| (cell.id.clone(), diff_side, Some(i)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cell() -> Cell {
        Cell {
            index: 2,
            id: "c1".into(),
            cell_type: CellType::Code,
            source: vec!["a = 1".into(), "b = 2".into()],
            json_lines: vec![10, 11],
            outputs: vec![],
            execution_count: None,
        }
    }

    #[test]
    fn line_comment_inside_the_diff_and_round_trip() {
        let mut commentable = CommentableLines::default();
        commentable.right.extend([10, 11]);
        let t = plan_cell_comment("nb.ipynb", &cell(), Side::Right, 0, 1, &commentable, "Why?");
        assert_eq!((t.line, t.start_line), (Some(11), Some(10)));
        assert!(t.body.starts_with(r#"<!-- nbreview:{"v":1,"cell":"c1","side":"RIGHT","kind":"source","start":0,"end":1} -->"#));
        let (marker, text) = parse_body(&t.body);
        assert_eq!(marker.unwrap().end, Some(1));
        assert_eq!(text, "Why?");
    }

    #[test]
    fn decodes_notebook_suggestions() {
        let body = "<!-- nbreview:{\"v\":1,\"cell\":\"c\",\"side\":\"RIGHT\",\"kind\":\"source\"} -->\nh\n<!-- /nbreview -->\n\nTry:\n```suggestion\n    \"x = 1\\n\",\n    \"y = 2\"\n```";
        assert_eq!(parse_body(body).1, "Try:\n```suggestion\nx = 1\ny = 2\n```");
    }

    #[test]
    fn file_comment_outside_the_diff() {
        let t = plan_cell_comment("nb.ipynb", &cell(), Side::Right, 1, 1, &CommentableLines::default(), "x");
        assert_eq!(t.line, None);
    }
}
