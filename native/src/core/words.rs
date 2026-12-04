//! Word-level diff of two lines, for the highlights inside a changed line or paragraph.

use std::ops::Range;

/// Byte ranges of each token: runs of word characters, runs of whitespace, or one other character.
fn tokens(text: &str) -> Vec<Range<usize>> {
    let mut out = Vec::new();
    let mut chars = text.char_indices().peekable();
    while let Some((start, c)) = chars.next() {
        let class = |c: char| if c.is_alphanumeric() || c == '_' { 0 } else if c.is_whitespace() { 1 } else { 2 };
        let k = class(c);
        let mut end = start + c.len_utf8();
        if k != 2 {
            while let Some(&(i, n)) = chars.peek() {
                if class(n) != k {
                    break;
                }
                end = i + n.len_utf8();
                chars.next();
            }
        }
        out.push(start..end);
    }
    out
}

/// The changed byte ranges of `a` and of `b`, with neighbouring ranges merged.
/// Lines too different to compare word by word return `None`: they read better marked whole.
pub fn word_diff(a: &str, b: &str) -> Option<(Vec<Range<usize>>, Vec<Range<usize>>)> {
    let ta = tokens(a);
    let tb = tokens(b);
    if ta.len() * tb.len() > 250_000 {
        return None;
    }
    let (n, m) = (ta.len(), tb.len());
    let eq = |i: usize, j: usize| a[ta[i].clone()] == b[tb[j].clone()];
    let mut dp = vec![0u32; (n + 1) * (m + 1)];
    let at = |i: usize, j: usize| i * (m + 1) + j;
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[at(i, j)] = if eq(i, j) { dp[at(i + 1, j + 1)] + 1 } else { dp[at(i + 1, j)].max(dp[at(i, j + 1)]) };
        }
    }
    let (mut ka, mut kb) = (vec![false; n], vec![false; m]);
    let (mut i, mut j) = (0, 0);
    while i < n && j < m {
        if eq(i, j) {
            ka[i] = true;
            kb[j] = true;
            i += 1;
            j += 1;
        } else if dp[at(i + 1, j)] >= dp[at(i, j + 1)] {
            i += 1;
        } else {
            j += 1;
        }
    }
    // Mostly rewritten lines are marked whole by the caller.
    let common: usize = ta.iter().zip(&ka).filter(|(_, k)| **k).map(|(r, _)| r.len()).sum();
    if common * 3 < a.len().max(b.len()) {
        return None;
    }
    Some((ranges(&ta, &ka, a), ranges(&tb, &kb, b)))
}

fn ranges(tokens: &[Range<usize>], kept: &[bool], text: &str) -> Vec<Range<usize>> {
    let mut out: Vec<Range<usize>> = Vec::new();
    for (r, k) in tokens.iter().zip(kept) {
        if *k {
            continue;
        }
        match out.last_mut() {
            Some(last) if last.end == r.start || text[last.end..r.start].trim().is_empty() => last.end = r.end,
            _ => out.push(r.clone()),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marks_changed_words() {
        let (a, b) = word_diff("model = LogisticRegression()", "model = LogisticRegression(C=0.5)").unwrap();
        assert!(a.is_empty());
        assert_eq!(&"model = LogisticRegression(C=0.5)"[b[0].clone()], "C=0.5");
    }
}
