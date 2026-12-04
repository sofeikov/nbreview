//! Syntax colours for the lines of one side of a source diff, in the VS Code Dark Modern palette
//! that the extension uses.

use gpui_kit::base::input::HighlightStyleResolver;
use gpui_kit::component::Rope;
use gpui_kit::component::highlighter::SyntaxHighlighter;
use gpui_kit::{FontStyle, HighlightStyle, rgb};
use std::collections::HashMap;
use std::ops::Range;

pub type LineStyles = Vec<(Range<usize>, HighlightStyle)>;

struct DarkModern;

fn color(hex: u32) -> HighlightStyle {
    HighlightStyle { color: Some(rgb(hex).into()), ..Default::default() }
}

impl HighlightStyleResolver for DarkModern {
    fn style(&self, name: &str) -> Option<HighlightStyle> {
        let base = name.split('.').next().unwrap_or(name);
        Some(match (base, name) {
            (_, "function.builtin") | (_, "type.builtin") => color(0x4ec9b0),
            (_, "constant.builtin") => color(0x569cd6),
            (_, "variable.parameter") => color(0x9cdcfe),
            ("keyword", _) | ("boolean", _) => color(0x569cd6),
            ("function", _) | ("method", _) => color(0xdcdcaa),
            ("type", _) | ("constructor", _) => color(0x4ec9b0),
            ("string", _) | ("char", _) => color(0xce9178),
            ("escape", _) => color(0xd7ba7d),
            ("number", _) | ("float", _) => color(0xb5cea8),
            ("comment", _) => HighlightStyle { font_style: Some(FontStyle::Italic), ..color(0x6a9955) },
            ("attribute", _) | ("decorator", _) => color(0xc586c0),
            ("property", _) | ("field", _) => color(0x9cdcfe),
            ("constant", _) => color(0x4fc1ff),
            ("title", _) | ("heading", _) => HighlightStyle { font_weight: Some(gpui_kit::FontWeight::BOLD), ..color(0x569cd6) },
            ("emphasis", _) => HighlightStyle { font_style: Some(FontStyle::Italic), ..Default::default() },
            ("strong", _) => HighlightStyle { font_weight: Some(gpui_kit::FontWeight::BOLD), ..Default::default() },
            ("link_uri", _) | ("link_text", _) | ("text", "text.uri") | ("text", "text.reference") => color(0x4daafc),
            ("text", "text.literal") => color(0xce9178),
            _ => return None,
        })
    }
}

/// The styles of each line, keyed by its 1-based number. `lines` are (number, text) in order;
/// they are parsed as one text, so a gap between hunks only breaks constructs that span it.
pub fn highlight(language: &str, lines: &[(usize, &str)]) -> HashMap<usize, LineStyles> {
    let mut out = HashMap::new();
    if lines.is_empty() || matches!(language, "text" | "") {
        return out;
    }
    let text: String = lines.iter().map(|(_, l)| *l).collect::<Vec<_>>().join("\n");
    let mut h = SyntaxHighlighter::new(language);
    h.update(None, &Rope::from_str(&text), None);
    let styles = h.styles(&(0..text.len()), &DarkModern);
    let mut start = 0;
    let mut si = 0;
    for (num, line) in lines {
        let end = start + line.len();
        let mut mine = Vec::new();
        while si < styles.len() && styles[si].0.end <= start {
            si += 1;
        }
        let mut j = si;
        while j < styles.len() && styles[j].0.start < end {
            let (r, s) = &styles[j];
            let (a, b) = (r.start.max(start), r.end.min(end));
            if a < b {
                mine.push((a - start..b - start, *s));
            }
            j += 1;
        }
        out.insert(*num, mine);
        start = end + 1;
    }
    out
}
