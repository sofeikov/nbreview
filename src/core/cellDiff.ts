// Lines up the cells of two notebook versions and diffs each pair line by line, for the visual
// review page. Cells are matched by id first (nbdev keeps ids stable), then by identical content.
import type { NbCell } from './notebook.ts';

export type CellStatus = 'unchanged' | 'modified' | 'added' | 'removed';

export interface CellPair {
  base?: NbCell;
  head?: NbCell;
  status: CellStatus;
  /** Matched cell whose position relative to the others changed. */
  moved: boolean;
  /** Source changed (as opposed to only outputs). */
  sourceChanged: boolean;
  outputsChanged: boolean;
  lines: LineOp[];
}

export type LineOp =
  | { op: 'same'; base: number; head: number }
  | { op: 'del'; base: number }
  | { op: 'add'; head: number };

export interface DiffOptions {
  /**
   * Compare lines without their whitespace, and don't count added or removed blank lines as a
   * change, so code that was only reformatted reads as unchanged.
   */
  ignoreWhitespace?: boolean;
}

export function diffCells(base: NbCell[], head: NbCell[], options: DiffOptions = {}): CellPair[] {
  const matchOfHead = new Map<number, number>(); // head index → base index
  const usedBase = new Set<number>();
  const baseById = new Map(base.map((c, i) => [c.id, i]));
  head.forEach((c, h) => {
    const b = c.id.startsWith('index-') ? undefined : baseById.get(c.id);
    if (b !== undefined && !usedBase.has(b)) {
      matchOfHead.set(h, b);
      usedBase.add(b);
    }
  });
  // Cells without stable ids: match identical content, in order.
  const restHead = head.map((_, h) => h).filter(h => !matchOfHead.has(h));
  const restBase = base.map((_, b) => b).filter(b => !usedBase.has(b));
  const key = (c: NbCell) => `${c.type}\u0000${(options.ignoreWhitespace ? meaningful(c.source) : c.source).join('\n')}`;
  for (const [h, b] of lcsPairs(restHead.map(h => key(head[h])), restBase.map(b => key(base[b])))) {
    matchOfHead.set(restHead[h], restBase[b]);
    usedBase.add(restBase[b]);
  }

  // Matched cells that are not part of the longest in-order run were moved.
  const matched = [...matchOfHead.entries()].sort((a, b) => a[0] - b[0]);
  const inOrder = new Set(longestIncreasing(matched.map(([, b]) => b)).map(i => matched[i][0]));

  const pairs: CellPair[] = [];
  let nextBase = 0;
  const flushRemoved = (upTo: number) => {
    for (; nextBase < upTo; nextBase++) {
      if (!usedBase.has(nextBase)) {
        pairs.push(makePair(base[nextBase], undefined, false, options));
      }
    }
  };
  head.forEach((cell, h) => {
    const b = matchOfHead.get(h);
    if (b !== undefined && inOrder.has(h)) {
      flushRemoved(b);
      nextBase = Math.max(nextBase, b + 1);
    }
    pairs.push(makePair(b === undefined ? undefined : base[b], cell, b !== undefined && !inOrder.has(h), options));
  });
  flushRemoved(base.length);
  return pairs;
}

function makePair(base: NbCell | undefined, head: NbCell | undefined, moved: boolean, options: DiffOptions): CellPair {
  if (!base || !head) {
    const cell = (base ?? head)!;
    return {
      base,
      head,
      status: base ? 'removed' : 'added',
      moved: false,
      sourceChanged: true,
      outputsChanged: cell.outputs.length > 0,
      lines: base ? base.source.map((_, i) => ({ op: 'del', base: i })) : head!.source.map((_, i) => ({ op: 'add', head: i })),
    };
  }
  const ignore = options.ignoreWhitespace;
  const lines = ignore ? diffLines(base.source.map(squash), head.source.map(squash)) : diffLines(base.source, head.source);
  const blank = (l: LineOp) => (l.op === 'del' ? !base.source[l.base].trim() : l.op === 'add' ? !head.source[l.head].trim() : true);
  const sourceChanged = base.type !== head.type || lines.some(l => l.op !== 'same' && !(ignore && blank(l)));
  const outputsChanged = base.outputs.map(o => o.hash).join() !== head.outputs.map(o => o.hash).join();
  return {
    base,
    head,
    status: sourceChanged || outputsChanged ? 'modified' : 'unchanged',
    moved,
    sourceChanged,
    outputsChanged,
    lines,
  };
}

/**
 * What changed in a notebook as a reader sees it, rather than in its JSON: GitHub's counts for a
 * re-run notebook are mostly outputs, execution counts and metadata.
 */
export interface NotebookChanges {
  /** Source lines added and removed, over all cells. */
  additions: number;
  deletions: number;
  /** Cells whose source changed (or that were added or removed). */
  sourceCells: number;
  /** Cells whose source is the same but whose outputs changed. */
  outputCells: number;
}

export function notebookChanges(base: NbCell[], head: NbCell[]): NotebookChanges {
  return notebookChangesFromPairs(diffCells(base, head));
}

export function notebookChangesFromPairs(pairs: CellPair[]): NotebookChanges {
  const c: NotebookChanges = { additions: 0, deletions: 0, sourceCells: 0, outputCells: 0 };
  for (const p of pairs) {
    c.additions += p.lines.filter(l => l.op === 'add').length;
    c.deletions += p.lines.filter(l => l.op === 'del').length;
    if (p.sourceChanged) {
      c.sourceCells++;
    } else if (p.outputsChanged) {
      c.outputCells++;
    }
  }
  return c;
}

/**
 * A line without its whitespace, as `git diff -w` compares lines: formatters add and remove
 * spaces between tokens, not only at the start of a line.
 */
function squash(line: string): string {
  return line.replace(/\s+/g, '');
}

/** The lines that say something, whitespace aside. */
function meaningful(source: string[]): string[] {
  return source.map(squash).filter(Boolean);
}

/** Whether two versions of a cell's source differ only in whitespace and blank lines. */
export function onlyWhitespaceDiffers(a: string[], b: string[]): boolean {
  if (a.join('\n') === b.join('\n')) {
    return false;
  }
  const x = meaningful(a);
  const y = meaningful(b);
  return x.length === y.length && x.every((l, i) => l === y[i]);
}

/** Line diff: linear-space Myers LCS followed by hunk compaction. */
export function diffLines(a: string[], b: string[]): LineOp[] {
  const changedA = new Uint8Array(a.length).fill(1);
  const changedB = new Uint8Array(b.length).fill(1);
  for (const [i, j] of lcsPairs(a, b)) {
    changedA[i] = 0;
    changedB[j] = 0;
  }
  compactChanges(a, changedA);
  compactChanges(b, changedB);

  const ops: LineOp[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    while (i < a.length && changedA[i]) {
      ops.push({ op: 'del', base: i++ });
    }
    while (j < b.length && changedB[j]) {
      ops.push({ op: 'add', head: j++ });
    }
    while (i < a.length && j < b.length && !changedA[i] && !changedB[j]) {
      ops.push({ op: 'same', base: i++, head: j++ });
    }
  }
  return ops;
}

/**
 * Slides each changed run across identical boundary lines (like git's xdl_change_compact) so
 * adjacent hunks merge when possible and boundaries prefer ending on a blank line.
 */
function compactChanges(lines: string[], changed: Uint8Array): void {
  const n = lines.length;
  let i = 0;
  while (i < n) {
    if (!changed[i]) {
      i++;
      continue;
    }
    let start = i;
    let end = i;
    while (end < n && changed[end]) {
      end++;
    }
    // Slide forward to merge with any subsequent run separated by identical lines.
    let merged = true;
    while (merged) {
      merged = false;
      while (end < n && !changed[end] && lines[start] === lines[end]) {
        changed[start++] = 0;
        changed[end++] = 1;
      }
      while (end < n && changed[end]) {
        end++;
        merged = true;
      }
    }
    // Within the equivalent slide range above `end`, prefer ending on a blank line.
    let s = start;
    let e = end;
    let bestS = start;
    let bestE = end;
    while (s > 0 && !changed[s - 1] && lines[s - 1] === lines[e - 1]) {
      s--;
      e--;
      if (!lines[bestE - 1].trim()) {
        break;
      }
      if (!lines[e - 1].trim()) {
        bestS = s;
        bestE = e;
        break;
      }
    }
    if (bestS !== start) {
      for (let k = start; k < end; k++) {
        changed[k] = 0;
      }
      for (let k = bestS; k < bestE; k++) {
        changed[k] = 1;
      }
    }
    i = end;
  }
}

/**
 * Index pairs of a longest common subsequence using linear-space Myers divide-and-conquer,
 * after stripping common edges and lines that appear on only one side.
 */
function lcsPairs(a: string[], b: string[]): [number, number][] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const pairs: [number, number][] = [];
  for (let i = 0; i < start; i++) {
    pairs.push([i, i]);
  }

  const midALen = endA - start;
  const midBLen = endB - start;
  if (midALen > 0 && midBLen > 0) {
    // Intern lines from `a` and drop lines absent from the other side, since they cannot match.
    const idOf = new Map<string, number>();
    const rawA = new Int32Array(midALen);
    for (let i = 0; i < midALen; i++) {
      const line = a[start + i];
      let id = idOf.get(line);
      if (id === undefined) {
        id = idOf.size;
        idOf.set(line, id);
      }
      rawA[i] = id;
    }
    const inB = new Uint8Array(idOf.size);
    const rawB = new Int32Array(midBLen);
    let countB = 0;
    for (let j = 0; j < midBLen; j++) {
      const id = idOf.get(b[start + j]);
      if (id !== undefined) {
        inB[id] = 1;
        rawB[j] = id;
        countB++;
      } else {
        rawB[j] = -1;
      }
    }
    let countA = 0;
    for (let i = 0; i < midALen; i++) {
      if (inB[rawA[i]]) {
        countA++;
      }
    }

    if (countA > 0 && countB > 0) {
      const fa = new Int32Array(countA);
      const ia = new Int32Array(countA);
      let p = 0;
      for (let i = 0; i < midALen; i++) {
        const id = rawA[i];
        if (inB[id]) {
          fa[p] = id;
          ia[p] = start + i;
          p++;
        }
      }
      const fb = new Int32Array(countB);
      const ib = new Int32Array(countB);
      p = 0;
      for (let j = 0; j < midBLen; j++) {
        const id = rawB[j];
        if (id >= 0) {
          fb[p] = id;
          ib[p] = start + j;
          p++;
        }
      }

      const offset = countA + countB + 2;
      const vf = new Int32Array(2 * offset + 1);
      const vb = new Int32Array(2 * offset + 1);

      const solve = (a0: number, n: number, b0: number, m: number): void => {
        while (n > 0 && m > 0 && fa[a0] === fb[b0]) {
          pairs.push([ia[a0], ib[b0]]);
          a0++;
          b0++;
          n--;
          m--;
        }
        let suf = 0;
        while (n > 0 && m > 0 && fa[a0 + n - 1] === fb[b0 + m - 1]) {
          n--;
          m--;
          suf++;
        }
        if (n > 0 && m > 0) {
          const delta = n - m;
          const odd = (delta & 1) !== 0;
          const maxD = Math.ceil((n + m) / 2);
          // Bound work on pathological repeated-line inputs so diffs never stall.
          const limit = Math.max(1024, Math.ceil(Math.sqrt(n + m)) * 16);
          const cap = Math.min(maxD, limit);
          vf[offset] = 0;
          vb[offset] = n;
          let sx = 0;
          let sy = 0;
          let ex = 0;
          let ey = 0;
          let found = false;
          let fLo = 0;
          let fHi = 0;
          let bLo = 0;
          let bHi = 0;

          for (let d = 1; d <= cap && !found; d++) {
            const prevFLo = fLo;
            const prevFHi = fHi;
            const nextFLo = Math.max(-d, -m);
            const nextFHi = Math.min(d, n);
            const fStart = ((nextFLo - d) & 1) !== 0 ? nextFLo + 1 : nextFLo;
            const fEnd = ((nextFHi - d) & 1) !== 0 ? nextFHi - 1 : nextFHi;
            for (let k = fStart; k <= fEnd; k += 2) {
              let x = -1;
              if (k - 1 >= prevFLo && k - 1 <= prevFHi) {
                const px = vf[offset + k - 1];
                if (px >= 0 && px < n) {
                  x = px + 1;
                }
              }
              if (k + 1 >= prevFLo && k + 1 <= prevFHi) {
                const px = vf[offset + k + 1];
                if (px >= 0 && px - k <= m && px > x) {
                  x = px;
                }
              }
              if (x < 0) {
                vf[offset + k] = -1;
                continue;
              }
              let y = x - k;
              const x0 = x;
              const y0 = y;
              while (x < n && y < m && fa[a0 + x] === fb[b0 + y]) {
                x++;
                y++;
              }
              vf[offset + k] = x;
              if (odd) {
                const c = k - delta;
                if (c >= bLo && c <= bHi) {
                  const bx = vb[offset + c];
                  if (bx <= n && x >= bx) {
                    sx = x0;
                    sy = y0;
                    ex = x;
                    ey = y;
                    found = true;
                    break;
                  }
                }
              }
            }
            fLo = fStart;
            fHi = fEnd;
            if (found) {
              break;
            }

            const prevBLo = bLo;
            const prevBHi = bHi;
            const nextBLo = Math.max(-d, -n);
            const nextBHi = Math.min(d, m);
            const bStart = ((nextBLo - d) & 1) !== 0 ? nextBLo + 1 : nextBLo;
            const bEnd = ((nextBHi - d) & 1) !== 0 ? nextBHi - 1 : nextBHi;
            for (let c = bStart; c <= bEnd; c += 2) {
              const k = c + delta;
              let x = n + 1;
              if (c + 1 >= prevBLo && c + 1 <= prevBHi) {
                const px = vb[offset + c + 1];
                if (px <= n && px > 0) {
                  x = px - 1;
                }
              }
              if (c - 1 >= prevBLo && c - 1 <= prevBHi) {
                const px = vb[offset + c - 1];
                if (px <= n && px - k >= 0 && px < x) {
                  x = px;
                }
              }
              if (x > n) {
                vb[offset + c] = n + 1;
                continue;
              }
              let y = x - k;
              const x1 = x;
              const y1 = y;
              while (x > 0 && y > 0 && fa[a0 + x - 1] === fb[b0 + y - 1]) {
                x--;
                y--;
              }
              vb[offset + c] = x;
              if (!odd && k >= fLo && k <= fHi) {
                const fx = vf[offset + k];
                if (fx >= 0 && fx >= x) {
                  sx = x;
                  sy = y;
                  ex = x1;
                  ey = y1;
                  found = true;
                  break;
                }
              }
            }
            bLo = bStart;
            bHi = bEnd;
          }

          if (!found) {
            // Split at the furthest-reaching in-bounds frontier point when the step cap hits.
            let bestScore = -1;
            for (let k = fLo; k <= fHi; k += 2) {
              const x = vf[offset + k];
              if (x >= 0 && x <= n) {
                const y = x - k;
                const s = x + y;
                if (y >= 0 && y <= m && s > 0 && s < n + m && s > bestScore) {
                  bestScore = s;
                  sx = ex = x;
                  sy = ey = y;
                }
              }
            }
            for (let c = bLo; c <= bHi; c += 2) {
              const x = vb[offset + c];
              if (x >= 0 && x <= n) {
                const y = x - (c + delta);
                const s = n - x + (m - y);
                if (y >= 0 && y <= m && x + y > 0 && x + y < n + m && s > bestScore) {
                  bestScore = s;
                  sx = ex = x;
                  sy = ey = y;
                }
              }
            }
            if (bestScore < 0) {
              sx = ex = n >> 1;
              sy = ey = m >> 1;
            }
          }

          solve(a0, sx, b0, sy);
          for (let t = 0; t < ex - sx; t++) {
            pairs.push([ia[a0 + sx + t], ib[b0 + sy + t]]);
          }
          solve(a0 + ex, n - ex, b0 + ey, m - ey);
        }
        for (let t = 0; t < suf; t++) {
          pairs.push([ia[a0 + n + t], ib[b0 + m + t]]);
        }
      };

      solve(0, countA, 0, countB);
    }
  }

  for (let k = 0; k < a.length - endA; k++) {
    pairs.push([endA + k, endB + k]);
  }
  return pairs;
}

/** Indexes of a longest strictly increasing subsequence. */
function longestIncreasing(values: number[]): number[] {
  const tails: number[] = [];
  const prev = new Array<number>(values.length).fill(-1);
  values.forEach((v, i) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (values[tails[mid]] < v) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (lo > 0) {
      prev[i] = tails[lo - 1];
    }
    tails[lo] = i;
  });
  const out: number[] = [];
  for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = prev[k]) {
    out.push(k);
  }
  return out.reverse();
}
