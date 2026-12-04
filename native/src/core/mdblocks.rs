//! Splits Markdown into top-level blocks and lines up two versions block by block, for the
//! rendered side-by-side view: blocks in both versions sit level, changed ones are marked.

use super::words;

#[derive(Debug, Clone, PartialEq)]
pub struct Block {
    pub text: String,
    /// 0-based source line where the block starts.
    pub line: usize,
}

/// Blocks are separated by blank lines outside fenced code and `$$` math.
pub fn split_blocks(lines: &[String]) -> Vec<Block> {
    let mut blocks = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    let mut start = 0;
    let mut fence: Option<&str> = None;
    for (i, line) in lines.iter().enumerate() {
        let t = line.trim_start();
        if let Some(f) = fence {
            current.push(line);
            if t.starts_with(f) {
                fence = None;
            }
            continue;
        }
        if t.is_empty() {
            if !current.is_empty() {
                blocks.push(Block { text: current.join("\n"), line: start });
                current.clear();
            }
            continue;
        }
        if current.is_empty() {
            start = i;
        }
        current.push(line);
        for f in ["```", "~~~", "$$"] {
            if t.starts_with(f) && !(f == "$$" && t.len() > 2 && t.ends_with("$$")) {
                fence = Some(f);
            }
        }
    }
    if !current.is_empty() {
        blocks.push(Block { text: current.join("\n"), line: start });
    }
    blocks
}

/// One row of the side-by-side view: a block on either side or both.
#[derive(Debug, Clone)]
pub struct BlockRow {
    pub base: Option<Block>,
    pub head: Option<Block>,
}

impl BlockRow {
    pub fn changed(&self) -> bool {
        match (&self.base, &self.head) {
            (Some(b), Some(h)) => b.text != h.text,
            _ => true,
        }
    }
}

pub fn align_blocks(base: &[Block], head: &[Block]) -> Vec<BlockRow> {
    let (n, m) = (base.len(), head.len());
    let mut dp = vec![0u32; (n + 1) * (m + 1)];
    let at = |i: usize, j: usize| i * (m + 1) + j;
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[at(i, j)] = if base[i].text == head[j].text { dp[at(i + 1, j + 1)] + 1 } else { dp[at(i + 1, j)].max(dp[at(i, j + 1)]) };
        }
    }
    let mut rows = Vec::new();
    let (mut i, mut j) = (0, 0);
    let mut gap_b: Vec<Block> = Vec::new();
    let mut gap_h: Vec<Block> = Vec::new();
    let flush = |rows: &mut Vec<BlockRow>, gb: &mut Vec<Block>, gh: &mut Vec<Block>| {
        // Blocks changed in place pair up in order; the rest stand alone.
        let k = gb.len().max(gh.len());
        let (mut bi, mut hi) = (gb.drain(..), gh.drain(..));
        for _ in 0..k {
            rows.push(BlockRow { base: bi.next(), head: hi.next() });
        }
    };
    while i < n || j < m {
        if i < n && j < m && base[i].text == head[j].text {
            flush(&mut rows, &mut gap_b, &mut gap_h);
            rows.push(BlockRow { base: Some(base[i].clone()), head: Some(head[j].clone()) });
            i += 1;
            j += 1;
        } else if j >= m || (i < n && dp[at(i + 1, j)] >= dp[at(i, j + 1)]) {
            gap_b.push(base[i].clone());
            i += 1;
        } else {
            gap_h.push(head[j].clone());
            j += 1;
        }
    }
    flush(&mut rows, &mut gap_b, &mut gap_h);
    rows
}

/// Markdown with the changed words of a block wrapped in `<mark>` (and `<del>` on the old side),
/// so the rendered text shows them. Words inside code or math, or that hold Markdown syntax,
/// are left alone: a tag there would break the Markdown.
pub fn mark_words(old: &str, new: &str) -> (String, String) {
    let Some((ra, rb)) = words::word_diff(old, new) else { return (old.to_string(), new.to_string()) };
    (wrap(old, &ra, "#f8514959", true), wrap(new, &rb, "#2ea04359", false))
}

fn wrap(text: &str, ranges: &[std::ops::Range<usize>], color: &str, strike: bool) -> String {
    let mut out = String::new();
    let mut last = 0;
    let protected: Vec<_> = super::latex::spans(text).into_iter().map(|(r, _)| r).collect();
    for r in ranges {
        // A changed range can hold Markdown syntax (`**`, a link): only its plain runs are marked.
        for piece in plain_runs(text, r.clone()) {
            if protected.iter().any(|p| p.start < piece.end && piece.start < p.end) {
                continue;
            }
            let word = &text[piece.clone()];
            out.push_str(&text[last..piece.start]);
            let inner = if strike { format!("<del>{word}</del>") } else { word.to_string() };
            out.push_str(&format!("<mark color=\"{color}\">{inner}</mark>"));
            last = piece.end;
        }
    }
    out.push_str(&text[last..]);
    out
}

/// The runs of a range without Markdown syntax, trimmed of whitespace at their ends.
fn plain_runs(text: &str, r: std::ops::Range<usize>) -> Vec<std::ops::Range<usize>> {
    let mut runs = Vec::new();
    let mut start = None;
    let syntax = |c: char| "`*_[]()$<>#|\\!\n".contains(c);
    let push = |s: usize, e: usize, runs: &mut Vec<std::ops::Range<usize>>| {
        let piece = &text[s..e];
        let lead = piece.len() - piece.trim_start().len();
        let trail = piece.len() - piece.trim_end().len();
        if s + lead < e - trail {
            runs.push(s + lead..e - trail);
        }
    };
    for (i, c) in text[r.clone()].char_indices() {
        let at = r.start + i;
        if syntax(c) {
            if let Some(s) = start.take() {
                push(s, at, &mut runs);
            }
        } else if start.is_none() {
            start = Some(at);
        }
    }
    if let Some(s) = start {
        push(s, r.end, &mut runs);
    }
    runs
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(s: &str) -> Vec<String> {
        s.lines().map(str::to_string).collect()
    }

    #[test]
    fn splits_outside_fences() {
        let b = split_blocks(&lines("# T\n\npara\n\n```py\nx\n\ny\n```\n\n$$\na\n$$"));
        assert_eq!(b.len(), 4);
        assert_eq!(b[2].text, "```py\nx\n\ny\n```");
        assert_eq!(b[2].line, 4);
    }

    #[test]
    fn aligns_changed_blocks() {
        let a = split_blocks(&lines("# T\n\nold text here\n\nend"));
        let b = split_blocks(&lines("# T\n\nnew text here\n\nmiddle\n\nend"));
        let rows = align_blocks(&a, &b);
        let changed: Vec<bool> = rows.iter().map(BlockRow::changed).collect();
        assert_eq!(changed, vec![false, true, true, false]);
        assert!(rows[1].base.is_some() && rows[1].head.is_some());
    }

    #[test]
    fn marks_plain_words_only() {
        let (_, new) = mark_words("the shooting angle.", "the shooting angle and header.");
        assert!(new.contains("<mark"));
        let (_, code) = mark_words("use `a` now", "use `b` now");
        assert!(!code.contains("<mark"));
        let (_, bold) = mark_words("a shot is scored:", "a shot is scored, now with the **body part** used:");
        assert!(bold.contains("now with the</mark>") && bold.contains(">body part</mark>"), "{bold}");
        let (_, math) = mark_words("$$a + b$$", "$$a + c$$");
        assert!(!math.contains("<mark"));
    }
}
