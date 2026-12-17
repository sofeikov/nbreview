// GitHub only accepts line comments on lines that appear in the PR diff (changed lines plus
// their context). This reads the unified patch GitHub returns for a file and lists those lines.

export interface CommentableLines {
  left: Set<number>;
  right: Set<number>;
}

export function parsePatch(patch: string | undefined): CommentableLines {
  const left = new Set<number>();
  const right = new Set<number>();
  if (!patch) {
    return { left, right };
  }
  let l = 0;
  let r = 0;
  const lines = patch.split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      l = Number(hunk[1]);
      r = Number(hunk[2]);
      continue;
    }
    if (line.startsWith('\\')) {
      continue;
    }
    const tag = line[0];
    if (tag === '+') {
      right.add(r++);
    } else if (tag === '-') {
      left.add(l++);
    } else if (tag === ' ' || line === '') {
      left.add(l++);
      right.add(r++);
    }
  }
  return { left, right };
}

/**
 * The patch of every file in a whole unified diff (a pull request's `.diff`), by path: the new
 * path, or the old one for a deleted file. GitHub's file list leaves out the patch of a file whose
 * diff is large, but the whole diff still has it. A file with no hunks (binary, or only renamed)
 * isn't listed.
 */
export function splitDiff(diff: string): Map<string, string> {
  const patches = new Map<string, string>();
  let oldPath: string | undefined;
  let newPath: string | undefined;
  let hunks: string[] = [];
  let inHeader = false;
  const flush = () => {
    const path = newPath ?? oldPath;
    if (path !== undefined && hunks.length) {
      patches.set(path, hunks.join('\n'));
    }
    oldPath = newPath = undefined;
    hunks = [];
  };
  for (const line of diff.split('\n')) {
    // A line of a hunk starts with a space, + or -, so this is always the next file's header.
    if (line.startsWith('diff --git ')) {
      flush();
      inHeader = true;
      continue;
    }
    if (inHeader) {
      if (line.startsWith('--- ')) {
        oldPath = diffPath(line.slice(4), 'a/');
      } else if (line.startsWith('+++ ')) {
        newPath = diffPath(line.slice(4), 'b/');
      } else if (line.startsWith('@@')) {
        inHeader = false;
        hunks.push(line);
      }
      continue;
    }
    hunks.push(line);
  }
  flush();
  // The diff ends with a newline, which leaves an empty last line in the last file's patch.
  for (const [path, patch] of patches) {
    if (patch.endsWith('\n')) {
      patches.set(path, patch.replace(/\n+$/, ''));
    }
  }
  return patches;
}

/** A path of a `---` or `+++` line: undefined for /dev/null, unquoted as git quotes it. */
function diffPath(raw: string, prefix: string): string | undefined {
  if (raw === '/dev/null') {
    return undefined;
  }
  const path = raw.startsWith('"') ? unquoteGitPath(raw) : raw;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/** Git quotes a path with special characters as a C string, with non-ASCII bytes in octal. */
function unquoteGitPath(quoted: string): string {
  const bytes: number[] = [];
  const escapes: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, '\\': 92 };
  const body = quoted.slice(1, quoted.lastIndexOf('"'));
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== '\\') {
      bytes.push(...new TextEncoder().encode(ch));
      continue;
    }
    const next = body[++i];
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(body.slice(i, i + 3), 8));
      i += 2;
    } else {
      bytes.push(escapes[next] ?? next.charCodeAt(0));
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** The patch of a file the pull request adds: every line of it is added. */
export function addedFilePatch(text: string): string | undefined {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  if (!lines.length) {
    return undefined;
  }
  return [`@@ -0,0 +1,${lines.length} @@`, ...lines.map(l => `+${l}`)].join('\n');
}
