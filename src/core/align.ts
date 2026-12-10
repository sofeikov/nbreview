// Which blocks of the two rendered columns of a side-by-side Markdown diff are put level with each
// other. The page inserts a gap before each such block on the side that is higher, so a heading or
// paragraph that is in both versions starts at the same height in both columns.

/** A block of one column, in document order: its source lines and its parent block (-1: none). */
export interface AlignBlock {
  start: number;
  end: number;
  parent: number;
}

/** Two blocks put level, and whether a column has blocks of its own just before them. */
export interface AlignAnchor {
  base: number;
  head: number;
  /** The old column has blocks between the previous anchor and this one that the new one doesn't. */
  baseExtra: boolean;
  headExtra: boolean;
}

/**
 * The anchors for matching source lines `pairs` (in document order): each pair goes to the
 * innermost block on each side that holds its line. A pair that would go back up, or stay in the
 * block of the previous anchor on either side, is left out. The last anchor is the end of both
 * columns: its `base` and `head` are the block counts.
 */
export function alignAnchors(pairs: [number, number][], base: AlignBlock[], head: AlignBlock[]): AlignAnchor[] {
  const out: AlignAnchor[] = [];
  let lastBase = -1;
  let lastHead = -1;
  for (const [lineA, lineB] of pairs) {
    const i = innermost(base, lineA);
    const j = innermost(head, lineB);
    if (i <= lastBase || j <= lastHead) {
      continue;
    }
    out.push({ base: i, head: j, baseExtra: extra(base, lastBase, i), headExtra: extra(head, lastHead, j) });
    lastBase = i;
    lastHead = j;
  }
  out.push({ base: base.length, head: head.length, baseExtra: extra(base, lastBase, base.length), headExtra: extra(head, lastHead, head.length) });
  return out;
}

/** The last block in document order that holds the line, which is the innermost one; -1 if none. */
function innermost(blocks: AlignBlock[], line: number): number {
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i].start <= line && line <= blocks[i].end) {
      return i;
    }
  }
  return -1;
}

/** Whether a block between `from` and `to` (both left out) is neither inside `from` nor around `to`. */
function extra(blocks: AlignBlock[], from: number, to: number): boolean {
  for (let k = from + 1; k < to; k++) {
    if (!within(blocks, k, from) && !within(blocks, to, k)) {
      return true;
    }
  }
  return false;
}

function within(blocks: AlignBlock[], inner: number, outer: number): boolean {
  for (let p = blocks[inner]?.parent ?? -1; p >= 0; p = blocks[p].parent) {
    if (p === outer) {
      return true;
    }
  }
  return false;
}

/**
 * One batched pass of side-by-side gap sizing. Given the measured tops of every anchor block
 * and the current gap heights, updates `baseHeights` and `headHeights` in place so each anchor
 * lines up with its partner, propagating each gap's change to the blocks below it. Returns
 * whether any gap changed by at least 0.5 px.
 */
export function alignPass(baseTops: ArrayLike<number>, headTops: ArrayLike<number>, baseHeights: Float64Array, headHeights: Float64Array): boolean {
  let shiftB = 0;
  let shiftH = 0;
  let changed = false;
  for (let i = 0; i < baseHeights.length; i++) {
    const d = (headTops[i] + shiftH) - (baseTops[i] + shiftB);
    if (Math.abs(d) < 0.5) {
      continue;
    }
    changed = true;
    if (d > 0) {
      if (headHeights[i] > 0) {
        const next = Math.max(0, headHeights[i] - d);
        shiftH += next - headHeights[i];
        headHeights[i] = next;
      } else {
        shiftB += d;
        baseHeights[i] += d;
      }
    } else {
      const ad = -d;
      if (baseHeights[i] > 0) {
        const next = Math.max(0, baseHeights[i] - ad);
        shiftB += next - baseHeights[i];
        baseHeights[i] = next;
      } else {
        shiftH += ad;
        headHeights[i] += ad;
      }
    }
  }
  return changed;
}
