//! GitHub accepts line comments only on lines that appear in the pull request's diff (changed
//! lines and their context). This reads the unified patch GitHub returns for a file and lists them.

use std::collections::HashSet;

#[derive(Debug, Clone, Default)]
pub struct CommentableLines {
    pub left: HashSet<usize>,
    pub right: HashSet<usize>,
}

pub fn parse_patch(patch: Option<&str>) -> CommentableLines {
    let mut out = CommentableLines::default();
    let Some(patch) = patch else { return out };
    let hunk = regex::Regex::new(r"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@").expect("valid regex");
    let (mut l, mut r) = (0usize, 0usize);
    for line in patch.strip_suffix('\n').unwrap_or(patch).split('\n') {
        if let Some(c) = hunk.captures(line) {
            l = c[1].parse().unwrap_or(0);
            r = c[2].parse().unwrap_or(0);
            continue;
        }
        match line.as_bytes().first() {
            Some(b'\\') => {}
            Some(b'+') => {
                out.right.insert(r);
                r += 1;
            }
            Some(b'-') => {
                out.left.insert(l);
                l += 1;
            }
            Some(b' ') | None => {
                out.left.insert(l);
                out.right.insert(r);
                l += 1;
                r += 1;
            }
            _ => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_lines_on_both_sides() {
        let c = parse_patch(Some("@@ -1,3 +1,3 @@\n a\n-b\n+x\n c"));
        let mut left: Vec<_> = c.left.into_iter().collect();
        let mut right: Vec<_> = c.right.into_iter().collect();
        left.sort();
        right.sort();
        assert_eq!(left, vec![1, 2, 3]);
        assert_eq!(right, vec![1, 2, 3]);
    }
}
