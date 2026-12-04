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
