import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseNotebook } from '../src/core/notebook.ts';
import { buildReviewDoc, docLineForSource, headerLine } from '../src/core/reviewDoc.ts';
import { addedFilePatch, parsePatch, splitDiff } from '../src/core/patch.ts';
import {
  replaceBodyText,
  locateNotebookThread,
  matchExportedLine,
  nbdevSourceForLine,
  parseBody,
  planComment,
} from '../src/core/anchor.ts';
import { isCommentFilter, showsThread } from '../src/core/commentFilter.ts';
import { formatSize, imageMime, imageSize, isBinary } from '../src/core/binary.ts';

const fx = (name: string) => readFileSync(join(process.cwd(), 'test', 'fixtures', name), 'utf8');
const base = parseNotebook(fx('small.base.ipynb'));
const head = parseNotebook(fx('small.head.ipynb'));
const baseDoc = buildReviewDoc(base);
const headDoc = buildReviewDoc(head);
const commentable = parsePatch(fx('small.patch'));
const PATH = 'nbs/losses.ipynb';

test('source lines know their raw JSON line', () => {
  const cell = head.cells[1];
  assert.equal(cell.id, 'loss-def');
  assert.deepEqual(cell.source, ['#| export', 'def loss(x, y, eps=1e-9):', '    return (x - y) ** 2 + eps']);
  const raw = fx('small.head.ipynb').split('\n');
  assert.match(raw[cell.jsonLines[1] - 1], /def loss\(x, y, eps=1e-9\)/);
});

test('review document has headers, source and output summaries', () => {
  const text = headDoc.text.split('\n');
  assert.match(text[0], /^━━━ markdown · intro ━+$/);
  assert.ok(text.includes('def loss(x, y, eps=1e-9):'));
  assert.ok(text.includes('  ▸ out: stream stdout'));
  assert.ok(text.includes('  │ 0.250000001'));
  assert.ok(text.some(l => /▸ out: image\/png 640×480 #[0-9a-f]{8}/.test(l)));
});

test('patch parsing lists commentable lines per side', () => {
  assert.ok(commentable.right.has(head.cells[1].jsonLines[1]));
  assert.ok(commentable.left.has(base.cells[1].jsonLines[1]));
  assert.ok(!commentable.right.has(1));
});

test('comment on a changed code line becomes a line comment on the ipynb', () => {
  const docLine = docLineForSource(headDoc, 'loss-def', 1)!;
  const plan = planComment({ doc: headDoc, path: PATH, side: 'RIGHT', startDocLine: docLine, endDocLine: docLine, commentable, text: 'Why eps here?' });
  assert.equal(plan.subjectType, 'LINE');
  assert.equal(plan.line, head.cells[1].jsonLines[1]);
  assert.equal(plan.startLine, undefined);
  const parsed = parseBody(plan.body);
  assert.deepEqual(parsed.marker, { v: 1, cell: 'loss-def', side: 'RIGHT', kind: 'source', start: 1, end: 1 });
  assert.equal(parsed.text, 'Why eps here?');
  assert.match(plan.body, /cell 2 · `loss-def` · code · line 2/);
  assert.match(plan.body, /> def loss\(x, y, eps=1e-9\):/);
});

test('multi-line selection inside the diff uses startLine', () => {
  const a = docLineForSource(headDoc, 'loss-def', 1)!;
  const plan = planComment({ doc: headDoc, path: PATH, side: 'RIGHT', startDocLine: a, endDocLine: a + 1, commentable, text: 'x' });
  assert.equal(plan.startLine, head.cells[1].jsonLines[1]);
  assert.equal(plan.line, head.cells[1].jsonLines[2]);
});

test('markdown line outside the diff falls back to a file comment that keeps the cell', () => {
  const big = buildReviewDoc(head);
  const docLine = docLineForSource(big, 'intro', 0)!; // "# Losses" is context, but pretend no diff
  const plan = planComment({ doc: big, path: PATH, side: 'RIGHT', startDocLine: docLine, endDocLine: docLine, commentable: { left: new Set(), right: new Set() }, text: 'Title?' });
  assert.equal(plan.subjectType, 'FILE');
  assert.equal(parseBody(plan.body).marker?.cell, 'intro');
});

test('comment on an output line is a cell comment', () => {
  const docLine = headDoc.lines.findIndex(l => l.kind === 'output' && l.output?.kind === 'image');
  const plan = planComment({ doc: headDoc, path: PATH, side: 'RIGHT', startDocLine: docLine, endDocLine: docLine, commentable, text: 'Axis labels?' });
  assert.equal(parseBody(plan.body).marker?.kind, 'output');
  assert.equal(plan.subjectType, 'FILE'); // first source line of "demo" is not in the diff
});

test('suggestions are re-encoded as notebook JSON lines', () => {
  const docLine = docLineForSource(headDoc, 'loss-def', 2)!;
  const plan = planComment({
    doc: headDoc, path: PATH, side: 'RIGHT', startDocLine: docLine, endDocLine: docLine, commentable,
    text: 'Use a clamp:\n```suggestion\n    d = x - y\n    return d * d + eps\n```',
  });
  assert.equal(plan.subjectType, 'LINE');
  assert.match(plan.body, /```suggestion\n {4}"    d = x - y\\n",\n {4}"    return d \* d \+ eps"\n```/);
  // Read back, the reviewer sees and edits the code they wrote, and editing encodes it only once.
  const text = parseBody(plan.body).text;
  assert.equal(text, 'Use a clamp:\n```suggestion\n    d = x - y\n    return d * d + eps\n```');
  const again = planComment({ doc: headDoc, path: PATH, side: 'RIGHT', startDocLine: docLine, endDocLine: docLine, commentable, text });
  assert.equal(again.body, plan.body);
});

test('a suggestion without the marker (a reply, or a comment from github.com) is left as written', () => {
  const body = 'Like this:\n```suggestion\n"just a string",\n```';
  assert.equal(parseBody(body).text, body);
});

test('suggestion on a middle line keeps newline and comma', () => {
  const docLine = docLineForSource(headDoc, 'loss-def', 1)!;
  const plan = planComment({ doc: headDoc, path: PATH, side: 'RIGHT', startDocLine: docLine, endDocLine: docLine, commentable, text: '```suggestion\ndef loss(x, y, *, eps=1e-9):\n```' });
  assert.match(plan.body, /```suggestion\n {4}"def loss\(x, y, \*, eps=1e-9\):\\n",\n```/);
});

test('a suggestion on lines only partly in the diff is not committable', () => {
  // Only the last line can carry the comment, and committing would replace it with all three.
  const cell = head.cells[1];
  const partial = { left: new Set<number>(), right: new Set([cell.jsonLines[2]]) };
  const plan = planComment({
    doc: headDoc, path: PATH, side: 'RIGHT', commentable: partial,
    startDocLine: docLineForSource(headDoc, 'loss-def', 0)!, endDocLine: docLineForSource(headDoc, 'loss-def', 2)!,
    text: '```suggestion\n#| export\ndef loss(x, y):\n    return (x - y) ** 2\n```',
  });
  assert.equal(plan.line, cell.jsonLines[2]);
  assert.equal(plan.startLine, undefined);
  assert.doesNotMatch(plan.body, /```suggestion/);
  assert.match(plan.body, /```python\n#\| export\ndef loss/);
});

const inlineNotebook = (source: string | string[]) => parseNotebook(JSON.stringify({
  cells: [{ cell_type: 'markdown', id: 'md', metadata: {}, source }],
  metadata: {}, nbformat: 4, nbformat_minor: 5,
}, null, 1));
const allLines = (nb: ReturnType<typeof parseNotebook>) => ({ left: new Set<number>(), right: new Set(nb.rawLines.map((_, i) => i + 1)) });

test('a suggestion keeps the dollar signs it was written with', () => {
  const nb = inlineNotebook(['$$a + b$$\n', 'Cost in $&.']);
  const doc = buildReviewDoc(nb);
  const docLine = docLineForSource(doc, 'md', 0)!;
  const text = '```suggestion\n$$a - b$$ and $& and $1\n```';
  const plan = planComment({ doc, path: PATH, side: 'RIGHT', startDocLine: docLine, endDocLine: docLine, commentable: allLines(nb), text });
  assert.ok(plan.body.includes('```suggestion\n    "$$a - b$$ and $& and $1\\n",\n```'));
  assert.equal(parseBody(plan.body).text, text);
});

test('a suggestion on a cell stored as one string is not committable', () => {
  // The whole source is on one raw line, so committing would replace every line of the cell.
  const nb = inlineNotebook('a = 1\nb = 2\n');
  const doc = buildReviewDoc(nb);
  const docLine = docLineForSource(doc, 'md', 1)!;
  const plan = planComment({ doc, path: PATH, side: 'RIGHT', startDocLine: docLine, endDocLine: docLine, commentable: allLines(nb), text: '```suggestion\nb = 3\n```' });
  assert.equal(plan.subjectType, 'LINE');
  assert.doesNotMatch(plan.body, /```suggestion/);
});

test('threads are put back on their cell by marker, by JSON line, or at the top', () => {
  const docLine = docLineForSource(headDoc, 'loss-def', 1)!;
  const plan = planComment({ doc: headDoc, path: PATH, side: 'RIGHT', startDocLine: docLine, endDocLine: docLine, commentable, text: 'hi' });
  const t = { line: plan.line!, startLine: null, originalLine: plan.line!, diffSide: 'RIGHT' as const, subjectType: 'LINE', isOutdated: false };
  assert.deepEqual(locateNotebookThread({ ...t, body: plan.body }, { base: baseDoc, head: headDoc }), { side: 'RIGHT', docLine, note: undefined });
  assert.equal(locateNotebookThread({ ...t, body: 'plain comment' }, { base: baseDoc, head: headDoc })?.docLine, docLine);
  assert.equal(locateNotebookThread({ ...t, subjectType: 'FILE', body: 'x' }, { base: baseDoc, head: headDoc })?.docLine, 0);
  assert.equal(headerLine(headDoc, 'intro'), 0);
});

test('nbdev markers map .py lines to notebook cells', () => {
  const py = [
    '# AUTOGENERATED! DO NOT EDIT! File to edit: ../../nbs/losses.ipynb.',
    '',
    '# %% auto #0',
    "__all__ = ['loss']",
    '',
    '# %% ../../nbs/losses.ipynb #loss-def',
    'def loss(x, y, eps=1e-9):',
    '    return (x - y) ** 2 + eps',
  ].join('\n');
  const src = nbdevSourceForLine('src/pkg/losses.py', py, 8)!;
  assert.equal(src.notebookPath, 'nbs/losses.ipynb');
  assert.equal(src.cellId, 'loss-def');
  assert.equal(matchExportedLine(head.cells[1], src), 2);
  const old = nbdevSourceForLine('src/pkg/losses.py', py.replace('#loss-def', '1'), 7)!;
  assert.equal(old.cellId, 'index-1');
});

test('output comments remember which output, and come back on it', () => {
  const imageLine = headDoc.lines.findIndex(l => l.kind === 'output' && l.output?.kind === 'image');
  const plan = planComment({ doc: headDoc, path: PATH, side: 'RIGHT', startDocLine: imageLine, endDocLine: imageLine, commentable, text: 'Axis labels?' });
  assert.equal(parseBody(plan.body).marker?.outputIndex, 1);
  const where = locateNotebookThread(
    { line: null, startLine: null, originalLine: null, diffSide: 'RIGHT', subjectType: 'FILE', isOutdated: false, body: plan.body },
    { base: baseDoc, head: headDoc },
  );
  assert.equal(where?.docLine, imageLine);
});

test('multi-line comments come back with their whole range', () => {
  const a = docLineForSource(headDoc, 'loss-def', 1)!;
  const plan = planComment({ doc: headDoc, path: PATH, side: 'RIGHT', startDocLine: a, endDocLine: a + 1, commentable, text: 'x' });
  const where = locateNotebookThread(
    { line: plan.line!, startLine: plan.startLine!, originalLine: plan.line!, diffSide: 'RIGHT', subjectType: 'LINE', isOutdated: false, body: plan.body },
    { base: baseDoc, head: headDoc },
  );
  assert.deepEqual([where?.startDocLine, where?.docLine], [a, a + 1]);
});

test('editing a comment keeps its cell header and marker', () => {
  const docLine = docLineForSource(headDoc, 'loss-def', 1)!;
  const plan = planComment({ doc: headDoc, path: PATH, side: 'RIGHT', startDocLine: docLine, endDocLine: docLine, commentable, text: 'old' });
  const edited = replaceBodyText(plan.body, 'new text');
  assert.equal(parseBody(edited).text, 'new text');
  assert.deepEqual(parseBody(edited).marker, parseBody(plan.body).marker);
  assert.equal(replaceBodyText('a plain reply', 'changed'), 'changed');
});

import { locateFileThread, planFileComment } from '../src/core/fileComments.ts';

test('comments on ordinary files: line comments in the diff, file comments outside it', () => {
  const commentable = { left: new Set([3, 4]), right: new Set([10, 11, 12]) };
  const line = planFileComment({ path: 'src/a.py', side: 'RIGHT', startLine: 11, endLine: 11, commentable, text: 'x' });
  assert.deepEqual([line.subjectType, line.line, line.startLine, line.body], ['LINE', 11, undefined, 'x']);
  const range = planFileComment({ path: 'src/a.py', side: 'RIGHT', startLine: 10, endLine: 12, commentable, text: 'x' });
  assert.deepEqual([range.line, range.startLine], [12, 10]);
  const partly = planFileComment({ path: 'src/a.py', side: 'RIGHT', startLine: 8, endLine: 11, commentable, text: 'x' });
  assert.deepEqual([partly.subjectType, partly.line, partly.startLine], ['LINE', 11, undefined]);
  const outside = planFileComment({ path: 'src/a.py', side: 'RIGHT', startLine: 40, endLine: 40, commentable, text: 'x' });
  assert.equal(outside.subjectType, 'FILE');
  const old = planFileComment({ path: 'src/a.py', side: 'LEFT', startLine: 4, endLine: 4, commentable, text: 'x' });
  assert.deepEqual([old.subjectType, old.side, old.line], ['LINE', 'LEFT', 4]);
});

test('threads on ordinary files go on their own line', () => {
  const base = { startLine: null, originalLine: 7, diffSide: 'RIGHT' as const, subjectType: 'LINE', isOutdated: false };
  assert.deepEqual(locateFileThread({ ...base, line: 7 }), { side: 'RIGHT', docLine: 6 });
  assert.deepEqual(locateFileThread({ ...base, line: 9, startLine: 7 }), { side: 'RIGHT', docLine: 8, startDocLine: 6 });
  assert.deepEqual(locateFileThread({ ...base, line: null, isOutdated: true }), { side: 'RIGHT', docLine: 6, note: 'outdated' });
  assert.deepEqual(locateFileThread({ ...base, line: null, subjectType: 'FILE' }), { side: 'RIGHT', docLine: 0, note: 'file comment' });
});

import { allFolders, buildFolderTree, nameMatches, pageTitle, pathFromPageTitle, treeOrder, viewedToggle } from '../src/paths.ts';

test('Space in the Review panel marks the selection viewed, or unmarks it when all of it is viewed', () => {
  const viewed = new Set(['a.py', 'b.py']);
  const isViewed = (p: string) => viewed.has(p);
  assert.deepEqual(viewedToggle(['a.py', 'c.py'], isViewed), { paths: ['a.py', 'c.py'], viewed: true });
  assert.deepEqual(viewedToggle(['a.py', 'b.py'], isViewed), { paths: ['a.py', 'b.py'], viewed: false });
  assert.deepEqual(viewedToggle(['c.py'], isViewed), { paths: ['c.py'], viewed: true });
  // A file listed twice (selected itself and below a selected folder) counts once.
  assert.deepEqual(viewedToggle(['a.py', 'a.py'], isViewed), { paths: ['a.py'], viewed: false });
  assert.equal(viewedToggle([], isViewed), undefined);
});

test('changed files group into folders, single-folder chains merged', () => {
  const root = buildFolderTree([
    'src/pkg/models/graph.py', 'src/pkg/models/gnn.py', 'src/pkg/trainer.py',
    'configs/a.yaml', 'tests/test_x.py', 'pyproject.toml', 'nbs/steps/val.ipynb',
  ]);
  assert.deepEqual(root.folders.map(f => f.name), ['configs', 'nbs/steps', 'src/pkg', 'tests']);
  assert.deepEqual(root.files, ['pyproject.toml']);
  const pkg = root.folders.find(f => f.name === 'src/pkg')!;
  assert.deepEqual(pkg.folders.map(f => [f.name, f.path]), [['models', 'src/pkg/models']]);
  assert.deepEqual(pkg.files, ['src/pkg/trainer.py']);
  assert.deepEqual(treeOrder(root), [
    'configs/a.yaml', 'nbs/steps/val.ipynb', 'src/pkg/models/gnn.py', 'src/pkg/models/graph.py', 'src/pkg/trainer.py', 'tests/test_x.py', 'pyproject.toml',
  ]);
});

test('every folder at every level, with all the files below it', () => {
  const folders = allFolders(['tests/unit/test_a.py', 'tests/unit/test_b.py', 'tests/test_c.ipynb', 'src/pkg/m.py', 'README.md']);
  assert.deepEqual(folders, [
    { path: 'src', files: ['src/pkg/m.py'] },
    { path: 'src/pkg', files: ['src/pkg/m.py'] },
    { path: 'tests', files: ['tests/unit/test_a.py', 'tests/unit/test_b.py', 'tests/test_c.ipynb'] },
    { path: 'tests/unit', files: ['tests/unit/test_a.py', 'tests/unit/test_b.py'] },
  ]);
});

test('the Comments filter shows all threads, the unresolved ones, or none', () => {
  const thread = (isResolved: boolean, ...pending: boolean[]) => ({ isResolved, comments: pending.map(p => ({ pending: p })) });
  const open = thread(false, false);
  const resolved = thread(true, false, false);
  assert.deepEqual([open, resolved].map(t => showsThread('all', t)), [true, true]);
  assert.deepEqual([open, resolved].map(t => showsThread('unresolved', t)), [true, false]);
  assert.deepEqual([open, resolved].map(t => showsThread('none', t)), [false, false]);
});

test('threads with a pending comment of the viewer show whatever the filter', () => {
  const newThread = { isResolved: false, comments: [{ pending: true }] };
  const replyToResolved = { isResolved: true, comments: [{ pending: false }, { pending: true }] };
  for (const filter of ['all', 'unresolved', 'none'] as const) {
    assert.equal(showsThread(filter, newThread), true);
    assert.equal(showsThread(filter, replyToResolved), true);
  }
});

test('only the three Comments filters are accepted', () => {
  assert.deepEqual(['all', 'unresolved', 'none', 'resolved', undefined, 1].map(isCommentFilter), [true, true, true, false, false, false]);
});

test('a review tab title leads back to its file', () => {
  const files = [
    { path: 'nbs/train.ipynb', notebook: true },
    { path: 'src/train.py', notebook: false },
    { path: 'a/__init__.py', notebook: false },
    { path: 'b/__init__.py', notebook: false },
  ];
  assert.equal(pageTitle('nbs/train.ipynb', true, 14), '📓 train.ipynb · #14');
  for (const f of files.slice(0, 2)) {
    assert.equal(pathFromPageTitle(pageTitle(f.path, f.notebook, 14), 14, files), f.path);
  }
  // Two files with the same name, another pull request, or a title that isn't a review page: no file.
  assert.equal(pathFromPageTitle(pageTitle('a/__init__.py', false, 14), 14, files), undefined);
  assert.equal(pathFromPageTitle(pageTitle('src/train.py', false, 9), 14, files), undefined);
  assert.equal(pathFromPageTitle('train.ipynb', 14, files), undefined);
});

test('images are recognised by extension, binary files by a NUL byte', () => {
  assert.equal(imageMime('docs/figures/fig-1.PNG'), 'image/png');
  assert.equal(imageMime('a/photo.jpeg'), 'image/jpeg');
  assert.equal(imageMime('logo.svg'), 'image/svg+xml');
  assert.equal(imageMime('report.pdf'), undefined);
  assert.equal(imageMime('dir.png/README'), undefined);
  assert.equal(isBinary(Uint8Array.from([0x89, 0x50, 0, 1])), true);
  assert.equal(isBinary(new TextEncoder().encode('plain text')), false);
});

test('image sizes are read from PNG, GIF and JPEG headers', () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0x02, 0x80, 0, 0, 0x01, 0xe0]);
  assert.deepEqual(imageSize(png), { w: 640, h: 480 });
  const gif = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x20, 0x03, 0x58, 0x02]);
  assert.deepEqual(imageSize(gif), { w: 800, h: 600 });
  // SOI, an APP0 segment of 4 bytes, then a baseline frame header.
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0, 100, 0, 200, 3, 0, 0, 0, 0, 0]);
  assert.deepEqual(imageSize(jpeg), { w: 200, h: 100 });
  assert.equal(imageSize(new TextEncoder().encode('not an image')), undefined);
  assert.deepEqual([formatSize(812), formatSize(53_000), formatSize(1_500_000)], ['812 B', '52 KB', '1.4 MB']);
});

test('nameMatches looks at the file name and extension only, ignoring case', () => {
  assert.equal(nameMatches('steps/Train_Model.ipynb', 'train'), true);
  assert.equal(nameMatches('steps/train_model.ipynb', '.IPYNB'), true);
  assert.equal(nameMatches('steps/train_model.ipynb', 'steps'), false);
  assert.equal(nameMatches('data/q_value_step1/run.py', 'q_value'), false);
  assert.equal(nameMatches('run.py', '  run '), true);
  assert.equal(nameMatches('run.py', ''), true);
});

import { alignAnchors, alignPass, type AlignBlock } from '../src/core/align.ts';

test('side-by-side Markdown: matching blocks are put level, and blocks of one version are noted', () => {
  const top = (start: number, end = start): AlignBlock => ({ start, end, parent: -1 });
  // Old: heading, paragraph, heading. New: heading, paragraph, an added table, heading.
  const base = [top(0), top(2), top(4)];
  const head = [top(0), top(2), top(4, 7), top(9)];
  assert.deepEqual(alignAnchors([[0, 0], [2, 2], [4, 9]], base, head), [
    { base: 0, head: 0, baseExtra: false, headExtra: false },
    { base: 1, head: 1, baseExtra: false, headExtra: false },
    { base: 2, head: 3, baseExtra: false, headExtra: true },
    { base: 3, head: 4, baseExtra: false, headExtra: false },
  ]);
});

test('side-by-side Markdown: pairs go to the innermost block, never back up or twice to one block', () => {
  // A list (lines 0-3) with two items; then a paragraph.
  const base: AlignBlock[] = [{ start: 0, end: 3, parent: -1 }, { start: 0, end: 0, parent: 0 }, { start: 2, end: 2, parent: 0 }, { start: 5, end: 5, parent: -1 }];
  const head: AlignBlock[] = [{ start: 0, end: 1, parent: -1 }, { start: 0, end: 0, parent: 0 }, { start: 1, end: 1, parent: 0 }, { start: 3, end: 3, parent: -1 }];
  const anchors = alignAnchors([[0, 0], [2, 1], [2, 1], [5, 3], [0, 0]], base, head);
  assert.deepEqual(anchors.map(a => [a.base, a.head]), [[1, 1], [2, 2], [3, 3], [4, 4]]);
  assert.ok(anchors.every(a => !a.baseExtra && !a.headExtra), 'the list around an item is not a block of its own version');
});

import { lineToY, nextReveal, yToLine, type RevealSearch } from '../src/core/scrollSync.ts';

test('scroll sync: a line maps to a height between its blocks, and back', () => {
  const marks = [{ line: 0, top: 100 }, { line: 10, top: 300 }, { line: 12, top: 900 }];
  assert.equal(lineToY(marks, 0), 100);
  assert.equal(lineToY(marks, 5), 200);
  assert.equal(lineToY(marks, 11), 600);
  // After the last block, the last block's top.
  assert.equal(lineToY(marks, 40), 900);
  assert.equal(yToLine(marks, 200), 5);
  assert.equal(yToLine(marks, 600), 11);
  assert.equal(yToLine(marks, 50), 0);
  assert.equal(yToLine(marks, 2000), 12);
  for (const line of [0, 3, 10, 11.5]) {
    assert.equal(yToLine(marks, lineToY(marks, line)), line);
  }
  assert.equal(lineToY([], 4), 0);
  assert.equal(yToLine([], 4), 0);
});

/**
 * An editor that keeps `pad` rows above a revealed line; line i takes rows[i] rows. Returns the top
 * line after the search and the number of reveals.
 */
function runReveal(rows: number[], pad: number, target: number, start: number): { top: number; reveals: number } {
  const first: number[] = [0];
  rows.forEach(r => first.push(first[first.length - 1] + r));
  const topOf = (line: number) => {
    const row = Math.max(0, first[line] - pad);
    let i = 0;
    while (first[i + 1] <= row) {
      i++;
    }
    return i;
  };
  const s: RevealSearch = { target, line: start, steps: 0 };
  let top = topOf(start);
  let reveals = 1;
  for (let next = nextReveal(s, top); next; next = next.final ? undefined : nextReveal(s, top)) {
    top = topOf(next.line);
    reveals++;
  }
  return { top, reveals };
}

test('scroll sync: a reveal is corrected until its target is the top line', () => {
  const plain = Array<number>(200).fill(1);
  assert.deepEqual(runReveal(plain, 5, 100, 100), { top: 100, reveals: 2 });
  assert.deepEqual(runReveal(plain, 5, 100, 105), { top: 100, reveals: 1 }, 'the last correction is right');
  assert.deepEqual(runReveal(plain, 0, 100, 105), { top: 100, reveals: 2 }, 'too far, then back');
  // Wrapped paragraphs: every third line takes 4 rows. The target must stay in view.
  const wrapped = Array.from({ length: 200 }, (_, i) => (i % 3 === 2 ? 4 : 1));
  for (const target of [60, 61, 62, 63, 100, 150]) {
    for (const start of [target, target + 2, target + 5, target + 9]) {
      const { top, reveals } = runReveal(wrapped, 5, target, start);
      assert.ok(top <= target && top >= target - 1, `target ${target} from ${start}: top ${top}`);
      assert.ok(reveals <= 5);
    }
  }
  // The top line is the end of a paragraph, then a blank line: the target is the first full line.
  assert.equal(nextReveal({ target: 69, line: 69, steps: 0 }, 67, true), undefined);
  assert.deepEqual(nextReveal({ target: 69, line: 69, steps: 0 }, 67, false), { line: 71, final: false });
});

import { diffFormula } from '../src/core/formula.ts';
import { renderMarkdownDiff } from '../src/mdDiff.ts';

test('formula diff: only the changed part of a display formula is marked', () => {
  const d = renderMarkdownDiff(['$$\\frac{a}{b} + c$$'], ['$$\\frac{a}{d} + c$$']);
  assert.match(d.base, /md-changed m-del/);
  assert.equal(d.base.match(/enclosing f-del/g)?.length, 1);
  assert.equal(d.head.match(/enclosing f-ins/g)?.length, 1);
  const marked = d.head.slice(d.head.indexOf('f-ins'));
  assert.ok(marked.includes('>d<'));
  assert.ok(!marked.slice(0, 400).includes('>a<'));
  // The block keeps its source lines, for comments and scroll sync.
  assert.match(d.head, /data-src="0-0"/);
});

test('formula diff: an inline formula marks its changed subscript, not the whole formula', () => {
  const d = renderMarkdownDiff(['Value $x_1 + y$ here.'], ['Value $x_2 + y$ here.']);
  assert.ok(d.head.includes('<span class="m-ins"><span class="katex">'));
  assert.equal(d.head.match(/enclosing f-ins/g)?.length, 1);
  assert.ok(!d.head.includes('x-ins'));
});

test('formula diff: a display formula inside a paragraph marks its changed part', () => {
  const d = renderMarkdownDiff(['A formula: $$\\frac{a}{b} + c$$'], ['A formula: $$\\frac{a}{d} + c$$']);
  assert.equal(d.head.match(/enclosing f-ins/g)?.length, 1);
  assert.match(d.head, /<span class="m-ins"><span class="katex-block">/);
  // No block in the paragraph, which the browser would split.
  assert.ok(!d.head.includes('<p class="katex-block'));
  assert.ok(!/<span class="x-(ins|del)"><\/span>/.test(d.head));
});

test('formula diff: off, or when the formula cannot be marked part by part, the whole formula is marked', () => {
  const whole = renderMarkdownDiff(['Value $x_1 + y$ here.'], ['Value $x_2 + y$ here.'], { formulaParts: false });
  assert.match(whole.head, /<span class="x-ins"><span class="katex">/);
  assert.ok(!whole.head.includes('f-ins'));
  // A mark inside \big( isn't valid LaTeX.
  const big = renderMarkdownDiff(['$$\\big( a \\big)$$'], ['$$\\big[ a \\big]$$']);
  assert.ok(!big.head.includes('katex-error'));
  assert.match(big.head, /md-changed/);
  assert.equal(diffFormula('\\alpha', '\\sum_{i=1}^{n} \\frac{\\beta_i}{\\gamma}', true), undefined);
  assert.ok(diffFormula('\\mathcal{L} = \\sum_n x_n', '\\mathcal{L} = \\sum_n x_n + \\lambda w', false));
  // Cached formula diffs return the same HTML and fallback on repeat calls.
  assert.deepEqual(diffFormula('\\mathcal{L} = \\sum_n x_n', '\\mathcal{L} = \\sum_n x_n + \\lambda w', false), diffFormula('\\mathcal{L} = \\sum_n x_n', '\\mathcal{L} = \\sum_n x_n + \\lambda w', false));
  assert.equal(diffFormula('\\alpha', '\\sum_{i=1}^{n} \\frac{\\beta_i}{\\gamma}', true), undefined);
});

test('alignPass sizes all gaps in one pass and corrects overshoot in a follow-up pass', () => {
  const bh = new Float64Array(3);
  const hh = new Float64Array(3);
  // First pass: block 0 starts 40 px lower on head (bh[0] = 40); block 1 is then 50 px higher on
  // head (hh[1] = 50); block 2 is then 10 px higher on base (bh[2] = 10).
  assert.equal(alignPass([100, 210, 300], [140, 200, 300], bh, hh), true);
  assert.deepEqual([...bh], [40, 0, 10]);
  assert.deepEqual([...hh], [0, 50, 0]);
  // After writing those heights, suppose gap 0 broke margin collapse and pushed base down 12 px too far.
  assert.equal(alignPass([152, 262, 362], [140, 250, 350], bh, hh), true);
  assert.deepEqual([...bh], [28, 0, 10]);
  assert.deepEqual([...hh], [0, 50, 0]);
  // Once level, another pass changes nothing.
  assert.equal(alignPass([140, 250, 350], [140, 250, 350], bh, hh), false);
});

// A pull request's whole diff, as GitHub's `.diff` gives it: a changed file whose hunk removes a
// line that looks like a `---` header, an added file, a deleted one, a binary one, a rename with
// no changes and a path git quotes.
const WHOLE_DIFF = [
  'diff --git a/src/a.py b/src/a.py',
  'index 1111111..2222222 100644',
  '--- a/src/a.py',
  '+++ b/src/a.py',
  '@@ -1,3 +1,3 @@',
  ' x = 1',
  '--- old',
  '+y = 2',
  ' z = 3',
  '@@ -10,2 +10,3 @@ def f():',
  ' a',
  '+b',
  ' c',
  'diff --git a/docs/report.qmd b/docs/report.qmd',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/docs/report.qmd',
  '@@ -0,0 +1,2 @@',
  '+# Title',
  '+text',
  '\\ No newline at end of file',
  'diff --git a/gone.txt b/gone.txt',
  'deleted file mode 100644',
  'index 4444444..0000000',
  '--- a/gone.txt',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-bye',
  'diff --git a/pkg.whl b/pkg.whl',
  'new file mode 100644',
  'index 0000000..5555555',
  'Binary files /dev/null and b/pkg.whl differ',
  'diff --git a/old.md b/new.md',
  'similarity index 100%',
  'rename from old.md',
  'rename to new.md',
  'diff --git "a/caf\\303\\251 \\"x\\".md" "b/caf\\303\\251 \\"x\\".md"',
  'index 6666666..7777777 100644',
  '--- "a/caf\\303\\251 \\"x\\".md"',
  '+++ "b/caf\\303\\251 \\"x\\".md"',
  '@@ -1 +1 @@',
  '-a',
  '+b',
  '',
].join('\n');

test('splitDiff gives each file its patch, as the file list would', () => {
  const patches = splitDiff(WHOLE_DIFF);
  assert.deepEqual([...patches.keys()], ['src/a.py', 'docs/report.qmd', 'gone.txt', 'café "x".md']);
  assert.equal(patches.get('src/a.py'), '@@ -1,3 +1,3 @@\n x = 1\n--- old\n+y = 2\n z = 3\n@@ -10,2 +10,3 @@ def f():\n a\n+b\n c');
  assert.equal(patches.get('docs/report.qmd'), '@@ -0,0 +1,2 @@\n+# Title\n+text\n\\ No newline at end of file');
  assert.equal(patches.get('gone.txt'), '@@ -1 +0,0 @@\n-bye');
  assert.equal(patches.get('café "x".md'), '@@ -1 +1 @@\n-a\n+b');
  assert.deepEqual([...parsePatch(patches.get('src/a.py')).right], [1, 2, 3, 10, 11, 12]);
  assert.deepEqual([...parsePatch(patches.get('src/a.py')).left], [1, 2, 3, 10, 11]);
});

test('addedFilePatch makes every line of an added file commentable', () => {
  const patch = addedFilePatch('a\nb\nc\n');
  assert.equal(patch, '@@ -0,0 +1,3 @@\n+a\n+b\n+c');
  assert.deepEqual([...parsePatch(patch).right], [1, 2, 3]);
  assert.equal(addedFilePatch(''), undefined);
});

test('a comment on a large added file stays on its line once the patch is filled in', () => {
  const lines = Array.from({ length: 2017 }, (_, i) => `line ${i + 1}`).join('\n');
  const plan = (patch: string | undefined) => planFileComment({
    path: 'docs/report.qmd', side: 'RIGHT', startLine: 1500, endLine: 1500, commentable: parsePatch(patch), text: 'x',
  });
  assert.equal(plan(undefined).subjectType, 'FILE');
  const filled = plan(addedFilePatch(lines));
  assert.equal(filled.subjectType, 'LINE');
  assert.equal(filled.line, 1500);
});
