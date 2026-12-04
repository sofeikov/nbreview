// Scroll sync of a local diff: the rendered page and the source editor show the same part of the
// file. The page's top-level blocks are marks, each with its first source line and its top on the
// page; a line between two marks' lines maps to a height between their tops, and back.

export interface LineMark {
  line: number;
  top: number;
}

/** The index of the last mark that `test` passes, or 0 when none does. */
function lastMark(marks: LineMark[], test: (m: LineMark) => boolean): number {
  for (let i = marks.length - 1; i > 0; i--) {
    if (test(marks[i])) {
      return i;
    }
  }
  return 0;
}

/** The height on the page of a source line (0-based, may be fractional). `marks` is in document order. */
export function lineToY(marks: LineMark[], line: number): number {
  if (!marks.length) {
    return 0;
  }
  const i = lastMark(marks, m => m.line <= line);
  const a = marks[i];
  const b = marks[i + 1];
  return b && line > a.line ? a.top + (b.top - a.top) * Math.min(1, (line - a.line) / (b.line - a.line)) : a.top;
}

/** The source line (fractional) at a height on the page. */
export function yToLine(marks: LineMark[], y: number): number {
  if (!marks.length) {
    return 0;
  }
  const i = lastMark(marks, m => m.top <= y);
  const a = marks[i];
  const b = marks[i + 1];
  return b && y > a.top ? a.line + (b.line - a.line) * Math.min(1, (y - a.top) / (b.top - a.top)) : a.line;
}

/**
 * The search for the line to reveal so that `target` is the editor's top line. VS Code keeps some
 * rows above a revealed line (sticky scroll, `cursorSurroundingLines`), and wrapped lines make the
 * number of lines in those rows vary, so the search reveals, reads the top line and tries again.
 * The editor's top line never decreases as the revealed line increases.
 */
export interface RevealSearch {
  target: number;
  /** The line revealed last. */
  line: number;
  /** The highest revealed line known to keep `target` in view (top line at or above it). */
  below?: number;
  /** The lowest revealed line known to scroll past `target`. */
  above?: number;
  steps: number;
}

/** At most this many corrections follow the first reveal. */
const MAX_STEPS = 3;

/**
 * The next line to reveal after the editor's top line became `top`, or undefined when the search
 * is done. `final` marks a last reveal, which the search does not check. `blankBetween` says that
 * the lines between `top` and the target are blank: the top line is then only the end of a wrapped
 * line above them, and a correction would scroll past the target, so the search stops.
 */
export function nextReveal(s: RevealSearch, top: number, blankBetween = false): { line: number; final: boolean } | undefined {
  if (top === s.target || (top < s.target && blankBetween)) {
    return undefined;
  }
  if (top < s.target) {
    s.below = Math.max(s.below ?? s.line, s.line);
  } else {
    s.above = Math.min(s.above ?? s.line, s.line);
  }
  const safe = s.below ?? s.target;
  let line = s.line + s.target - top;
  if (s.above !== undefined) {
    line = Math.min(line, s.above - 1);
  }
  if (s.below !== undefined) {
    line = Math.max(line, s.below + 1);
  }
  s.steps++;
  const open = s.above === undefined || (s.below ?? s.target - 1) + 1 < s.above;
  if (!open || line === s.line || (s.above !== undefined && line >= s.above) || s.steps > MAX_STEPS) {
    // Out of room or of steps: end on the best line that keeps the target in view.
    return top > s.target && safe !== s.line ? { line: safe, final: true } : undefined;
  }
  s.line = line;
  return { line, final: false };
}
