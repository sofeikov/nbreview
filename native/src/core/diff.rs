//! Lines up the cells of two notebook versions and diffs each pair line by line.
//! Cells are matched by id first (nbformat 4.5 and nbdev keep ids stable), then by identical
//! content in order. Matched cells outside the longest in-order run count as moved.

use super::notebook::Cell;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CellStatus {
    Unchanged,
    Modified,
    Added,
    Removed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineOp {
    Same { base: usize, head: usize },
    Del { base: usize },
    Add { head: usize },
}

#[derive(Debug, Clone)]
pub struct CellPair {
    pub base: Option<Cell>,
    pub head: Option<Cell>,
    pub status: CellStatus,
    pub moved: bool,
    pub source_changed: bool,
    pub outputs_changed: bool,
    pub lines: Vec<LineOp>,
}

impl CellPair {
    /// The head cell when there is one, else the removed base cell.
    pub fn cell(&self) -> &Cell {
        self.head.as_ref().or(self.base.as_ref()).expect("a pair has at least one cell")
    }
}

pub fn diff_cells(base: &[Cell], head: &[Cell]) -> Vec<CellPair> {
    let mut match_of_head: HashMap<usize, usize> = HashMap::new();
    let mut used_base: HashSet<usize> = HashSet::new();
    let base_by_id: HashMap<&str, usize> = base.iter().enumerate().map(|(i, c)| (c.id.as_str(), i)).collect();
    for (h, cell) in head.iter().enumerate() {
        if cell.id.starts_with("index-") {
            continue;
        }
        if let Some(&b) = base_by_id.get(cell.id.as_str()) {
            if used_base.insert(b) {
                match_of_head.insert(h, b);
            }
        }
    }
    // Cells without stable ids: match identical content, in order.
    let rest_head: Vec<usize> = (0..head.len()).filter(|h| !match_of_head.contains_key(h)).collect();
    let rest_base: Vec<usize> = (0..base.len()).filter(|b| !used_base.contains(b)).collect();
    let key = |c: &Cell| format!("{}\u{0}{}", c.cell_type.label(), c.source.join("\n"));
    let head_keys: Vec<String> = rest_head.iter().map(|&h| key(&head[h])).collect();
    let base_keys: Vec<String> = rest_base.iter().map(|&b| key(&base[b])).collect();
    for (h, b) in lcs_pairs(&head_keys, &base_keys) {
        match_of_head.insert(rest_head[h], rest_base[b]);
        used_base.insert(rest_base[b]);
    }

    let mut matched: Vec<(usize, usize)> = match_of_head.iter().map(|(&h, &b)| (h, b)).collect();
    matched.sort();
    let in_order: HashSet<usize> = longest_increasing(&matched.iter().map(|&(_, b)| b).collect::<Vec<_>>())
        .into_iter()
        .map(|i| matched[i].0)
        .collect();

    let mut pairs = Vec::new();
    let mut next_base = 0;
    let flush_removed = |up_to: usize, next_base: &mut usize, pairs: &mut Vec<CellPair>| {
        while *next_base < up_to {
            if !used_base.contains(next_base) {
                pairs.push(make_pair(Some(&base[*next_base]), None, false));
            }
            *next_base += 1;
        }
    };
    for (h, cell) in head.iter().enumerate() {
        let b = match_of_head.get(&h).copied();
        if let Some(b) = b {
            if in_order.contains(&h) {
                flush_removed(b, &mut next_base, &mut pairs);
                next_base = next_base.max(b + 1);
            }
        }
        let moved = b.is_some() && !in_order.contains(&h);
        pairs.push(make_pair(b.map(|b| &base[b]), Some(cell), moved));
    }
    flush_removed(base.len(), &mut next_base, &mut pairs);
    pairs
}

fn make_pair(base: Option<&Cell>, head: Option<&Cell>, moved: bool) -> CellPair {
    match (base, head) {
        (Some(b), Some(h)) => {
            let lines = diff_lines(&b.source, &h.source);
            let source_changed = b.cell_type != h.cell_type || lines.iter().any(|l| !matches!(l, LineOp::Same { .. }));
            let outputs_changed = b.outputs.iter().map(|o| o.hash).ne(h.outputs.iter().map(|o| o.hash));
            CellPair {
                base: Some(b.clone()),
                head: Some(h.clone()),
                status: if source_changed || outputs_changed { CellStatus::Modified } else { CellStatus::Unchanged },
                moved,
                source_changed,
                outputs_changed,
                lines,
            }
        }
        (Some(b), None) => CellPair {
            base: Some(b.clone()),
            head: None,
            status: CellStatus::Removed,
            moved: false,
            source_changed: true,
            outputs_changed: !b.outputs.is_empty(),
            lines: (0..b.source.len()).map(|i| LineOp::Del { base: i }).collect(),
        },
        (None, Some(h)) => CellPair {
            base: None,
            head: Some(h.clone()),
            status: CellStatus::Added,
            moved: false,
            source_changed: true,
            outputs_changed: !h.outputs.is_empty(),
            lines: (0..h.source.len()).map(|i| LineOp::Add { head: i }).collect(),
        },
        (None, None) => unreachable!("a pair has at least one cell"),
    }
}

/// Line diff: common prefix and suffix, then an LCS on the middle.
pub fn diff_lines(a: &[String], b: &[String]) -> Vec<LineOp> {
    let mut start = 0;
    while start < a.len() && start < b.len() && a[start] == b[start] {
        start += 1;
    }
    let (mut end_a, mut end_b) = (a.len(), b.len());
    while end_a > start && end_b > start && a[end_a - 1] == b[end_b - 1] {
        end_a -= 1;
        end_b -= 1;
    }
    let mut ops: Vec<LineOp> = (0..start).map(|i| LineOp::Same { base: i, head: i }).collect();
    let mid_a = &a[start..end_a];
    let mid_b = &b[start..end_b];
    if mid_a.len() * mid_b.len() > 4_000_000 {
        ops.extend((0..mid_a.len()).map(|i| LineOp::Del { base: start + i }));
        ops.extend((0..mid_b.len()).map(|j| LineOp::Add { head: start + j }));
    } else {
        let (mut i, mut j) = (0, 0);
        for (pi, pj) in lcs_pairs(mid_a, mid_b) {
            ops.extend((i..pi).map(|k| LineOp::Del { base: start + k }));
            ops.extend((j..pj).map(|k| LineOp::Add { head: start + k }));
            ops.push(LineOp::Same { base: start + pi, head: start + pj });
            i = pi + 1;
            j = pj + 1;
        }
        ops.extend((i..mid_a.len()).map(|k| LineOp::Del { base: start + k }));
        ops.extend((j..mid_b.len()).map(|k| LineOp::Add { head: start + k }));
    }
    ops.extend((0..a.len() - end_a).map(|k| LineOp::Same { base: end_a + k, head: end_b + k }));
    ops
}

/// Index pairs of a longest common subsequence.
fn lcs_pairs<T: PartialEq>(a: &[T], b: &[T]) -> Vec<(usize, usize)> {
    let (n, m) = (a.len(), b.len());
    if n == 0 || m == 0 {
        return Vec::new();
    }
    let mut dp = vec![0u32; (n + 1) * (m + 1)];
    let at = |i: usize, j: usize| i * (m + 1) + j;
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[at(i, j)] = if a[i] == b[j] { dp[at(i + 1, j + 1)] + 1 } else { dp[at(i + 1, j)].max(dp[at(i, j + 1)]) };
        }
    }
    let mut pairs = Vec::new();
    let (mut i, mut j) = (0, 0);
    while i < n && j < m {
        if a[i] == b[j] {
            pairs.push((i, j));
            i += 1;
            j += 1;
        } else if dp[at(i + 1, j)] >= dp[at(i, j + 1)] {
            i += 1;
        } else {
            j += 1;
        }
    }
    pairs
}

/// Indexes of a longest strictly increasing subsequence.
fn longest_increasing(values: &[usize]) -> Vec<usize> {
    let mut tails: Vec<usize> = Vec::new();
    let mut prev = vec![usize::MAX; values.len()];
    for (i, &v) in values.iter().enumerate() {
        let pos = tails.partition_point(|&t| values[t] < v);
        if pos > 0 {
            prev[i] = tails[pos - 1];
        }
        if pos == tails.len() {
            tails.push(i);
        } else {
            tails[pos] = i;
        }
    }
    let mut out = Vec::new();
    let mut k = tails.last().copied().unwrap_or(usize::MAX);
    while k != usize::MAX {
        out.push(k);
        k = prev[k];
    }
    out.reverse();
    out
}

/// A unified patch of one cell with every line as context, so the whole cell shows.
pub fn cell_patch(path: &str, pair: &CellPair) -> String {
    let base_src = pair.base.as_ref().map(|c| c.source.as_slice()).unwrap_or_default();
    let head_src = pair.head.as_ref().map(|c| c.source.as_slice()).unwrap_or_default();
    let (old, new) = match pair.status {
        CellStatus::Added => ("/dev/null".to_string(), format!("b/{path}")),
        CellStatus::Removed => (format!("a/{path}"), "/dev/null".to_string()),
        _ => (format!("a/{path}"), format!("b/{path}")),
    };
    let mut out = format!("diff --git a/{path} b/{path}\n--- {old}\n+++ {new}\n");
    if pair.lines.is_empty() {
        return out;
    }
    let start = |len: usize| if len == 0 { 0 } else { 1 };
    out.push_str(&format!(
        "@@ -{},{} +{},{} @@\n",
        start(base_src.len()),
        base_src.len(),
        start(head_src.len()),
        head_src.len()
    ));
    for op in &pair.lines {
        match *op {
            LineOp::Same { head, .. } => out.push_str(&format!(" {}\n", head_src[head])),
            LineOp::Del { base } => out.push_str(&format!("-{}\n", base_src[base])),
            LineOp::Add { head } => out.push_str(&format!("+{}\n", head_src[head])),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::notebook::CellType;

    fn cell(id: &str, src: &[&str]) -> Cell {
        Cell {
            index: 0,
            id: id.into(),
            cell_type: CellType::Code,
            source: src.iter().map(|s| s.to_string()).collect(),
            json_lines: vec![],
            outputs: vec![],
            execution_count: None,
        }
    }

    #[test]
    fn matches_by_id_and_reports_changes() {
        let base = vec![cell("a", &["x = 1"]), cell("b", &["y = 2"]), cell("c", &["z"])];
        let head = vec![cell("a", &["x = 1"]), cell("b", &["y = 3"]), cell("d", &["new"])];
        let pairs = diff_cells(&base, &head);
        let statuses: Vec<_> = pairs.iter().map(|p| (p.cell().id.clone(), p.status)).collect();
        assert_eq!(
            statuses,
            vec![
                ("a".into(), CellStatus::Unchanged),
                ("b".into(), CellStatus::Modified),
                ("d".into(), CellStatus::Added),
                ("c".into(), CellStatus::Removed),
            ]
        );
    }

    #[test]
    fn detects_moved_cells() {
        let base = vec![cell("a", &["1"]), cell("b", &["2"]), cell("c", &["3"])];
        let head = vec![cell("c", &["3"]), cell("a", &["1"]), cell("b", &["2"])];
        let moved: Vec<_> = diff_cells(&base, &head).iter().filter(|p| p.moved).map(|p| p.cell().id.clone()).collect();
        assert_eq!(moved, vec!["c".to_string()]);
    }

    #[test]
    fn line_diff_and_patch() {
        let a: Vec<String> = ["a", "b", "c"].iter().map(|s| s.to_string()).collect();
        let b: Vec<String> = ["a", "x", "c"].iter().map(|s| s.to_string()).collect();
        let pair = make_pair(Some(&cell("k", &["a", "b", "c"])), Some(&cell("k", &["a", "x", "c"])), false);
        assert_eq!(diff_lines(&a, &b).len(), 4);
        assert_eq!(cell_patch("p", &pair), "diff --git a/p b/p\n--- a/p\n+++ b/p\n@@ -1,3 +1,3 @@\n a\n-b\n+x\n c\n");
    }
}
