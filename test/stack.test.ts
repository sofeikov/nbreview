import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chainFromPulls, firstLayer, landingPath, parseStackRef, stackNeighbours, stackNote, stackRows, stackVM, type Stack, type StackPr, type StackVM } from '../src/core/stack.ts';
import { GitHub, type PrInfo } from '../src/github.ts';

const pull = (number: number, baseRef: string, headRef: string, draft = false) => ({ number, title: `PR ${number}`, draft, baseRef, headRef });

test('chainFromPulls follows base and head branches both ways', () => {
  const pulls = [pull(1, 'main', 'a'), pull(2, 'a', 'b', true), pull(3, 'b', 'c'), pull(9, 'main', 'other')];
  const s = chainFromPulls(pulls, 2)!;
  assert.equal(s.base, 'main');
  assert.deepEqual(s.prs.map(p => [p.number, p.state]), [[1, 'open'], [2, 'draft'], [3, 'open']]);
  assert.equal(chainFromPulls(pulls, 9), undefined);
  assert.equal(chainFromPulls(pulls, 404), undefined);
});

test('chainFromPulls stops where two pull requests share a branch, and at a cycle', () => {
  const tree = [pull(1, 'main', 'a'), pull(2, 'a', 'b'), pull(3, 'a', 'c')];
  assert.deepEqual(chainFromPulls(tree, 1), undefined);
  assert.deepEqual(chainFromPulls(tree, 2)!.prs.map(p => p.number), [1, 2]);
  const cycle = [pull(1, 'b', 'a'), pull(2, 'a', 'b')];
  assert.deepEqual(chainFromPulls(cycle, 1)!.prs.map(p => p.number).sort(), [1, 2]);
});

const vm = (n: number, current: number, done = 0): StackVM => ({
  base: 'main',
  current,
  prs: Array.from({ length: n }, (_, i) => ({ number: i + 1, title: `PR ${i + 1}`, state: i < done ? 'merged' : 'open', note: '' })),
});

test('stackNeighbours skips merged and closed layers', () => {
  const s = vm(5, 3);
  s.prs[1].state = 'merged';
  s.prs[3].state = 'closed';
  const n = stackNeighbours(s);
  assert.equal(n.below?.number, 1);
  assert.equal(n.above?.number, 5);
  assert.deepEqual(stackNeighbours(vm(2, 1, 0)).below, undefined);
});

test('stackRows shows a small stack whole, top first', () => {
  const rows = stackRows(vm(4, 2));
  assert.deepEqual(rows.map(r => (r.kind === 'pr' ? r.pr.number : r.fold)), [4, 3, 2, 1]);
});

test('stackRows folds merged layers and keeps a window around the current layer', () => {
  const s = vm(30, 18, 8);
  const rows = stackRows(s);
  const show = (rs: typeof rows) => rs.map(r => (r.kind === 'pr' ? r.pr.number : `${r.fold}:${r.count}`));
  assert.deepEqual(show(rows), ['above:9', 21, 20, 19, 18, 17, 16, 15, 'below:6', 'merged:8']);
  // With the merged layers open, they count among the layers below the window.
  assert.deepEqual(show(stackRows(s, new Set(['merged']))).slice(-2), [15, 'below:14']);
  // Near the top the window stays the same size.
  assert.deepEqual(show(stackRows(vm(30, 30, 0))), [30, 29, 28, 27, 26, 25, 24, 'below:23']);
  assert.deepEqual(show(stackRows(s, new Set(['above', 'below', 'merged']))).length, 30);
  // One merged layer isn't worth a fold.
  assert.deepEqual(show(stackRows(vm(3, 3, 1))), [3, 2, 1]);
});

test('stackNote says what the viewer did', () => {
  const p = (more: Partial<StackPr>): StackPr => ({ number: 1, title: '', state: 'open', headRef: '', baseRef: '', ...more });
  assert.equal(stackNote(p({ state: 'merged' })), 'Merged');
  assert.equal(stackNote(p({ review: 'APPROVED', files: 2 })), 'You approved');
  assert.equal(stackNote(p({ state: 'draft', files: 2, viewed: 0 })), 'Draft · Not started');
  assert.equal(stackNote(p({ files: 4, viewed: 1 })), '1 of 4 viewed');
  assert.equal(stackNote(p({})), '');
  assert.equal(stackNote(p({}), { files: 4, viewed: 2, pending: 1 }), '2 of 4 viewed · 1 pending');
});

test('stackVM marks layers that also change the page file', () => {
  const stack: Stack = {
    number: 7, base: 'main',
    prs: [
      { number: 1, title: 'a', state: 'open', headRef: 'a', baseRef: 'main', paths: ['x.ipynb'], files: 1, viewed: 0 },
      { number: 2, title: 'b', state: 'open', headRef: 'b', baseRef: 'a', paths: ['x.ipynb'] },
    ],
  };
  const out = stackVM(stack, 2, { files: 3, viewed: 1, pending: 0 }, 'x.ipynb');
  assert.equal(out.prs[0].sameFile, true);
  assert.equal(out.prs[1].sameFile, undefined);
  assert.equal(out.prs[1].note, '1 of 3 viewed');
  assert.equal(out.prs[1].files, 3);
});

test('landingPath keeps the file, else the first not viewed', () => {
  const viewed = new Set(['a']);
  assert.equal(landingPath(['a', 'b', 'c'], p => viewed.has(p), 'c'), 'c');
  assert.equal(landingPath(['a', 'b', 'c'], p => viewed.has(p), 'z'), 'b');
  assert.equal(landingPath(['a'], p => viewed.has(p), 'z'), undefined);
});

const pr: PrInfo = {
  owner: 'o', repo: 'r', number: 2, nodeId: 'PR_2', title: 't', url: 'u', author: 'a',
  baseRef: 'a', headRef: 'b', baseSha: 'b'.repeat(40), headSha: 'h'.repeat(40), commits: 1,
};

test('getStack reads the Stacks API and adds the details', async () => {
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: string, init: any) => {
    urls.push(url);
    if (url.includes('/stacks?pull_request=2')) {
      assert.equal(init.headers['X-GitHub-Api-Version'], '2026-03-10');
      return Response.json([{ number: 35, pull_requests: [{ number: 1 }, { number: 2 }] }]);
    }
    if (url.endsWith('/stacks/35')) {
      return Response.json({
        number: 35, base: { ref: 'main' },
        pull_requests: [
          { number: 1, title: 'one', state: 'closed', merged_at: '2026-01-01', draft: false, head: { ref: 'a' }, base: { ref: 'main' } },
          { number: 2, title: 'two', state: 'open', merged_at: null, draft: false, head: { ref: 'b' }, base: { ref: 'a' } },
        ],
      });
    }
    if (url.endsWith('/graphql')) {
      return Response.json({ data: {
        viewer: { login: 'me' },
        repository: {
          p1: { title: 'One', state: 'MERGED', isDraft: false, changedFiles: 2, files: { nodes: [{ path: 'x', viewerViewedState: 'VIEWED' }] }, latestReviews: { nodes: [{ author: { login: 'me' }, state: 'APPROVED' }] } },
          p2: { title: 'Two', state: 'OPEN', isDraft: true, changedFiles: 1, files: { nodes: [] }, latestReviews: { nodes: [{ author: { login: 'you' }, state: 'APPROVED' }] } },
        },
      } });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  try {
    const s = (await new GitHub('t').getStack(pr))!;
    assert.equal(s.number, 35);
    assert.deepEqual(s.prs.map(p => [p.number, p.title, p.state, p.review, p.viewed, p.files]), [[1, 'One', 'merged', 'APPROVED', 1, 2], [2, 'Two', 'draft', undefined, 0, 1]]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('getStack falls back to the branch chain without the Stacks API', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    if (url.includes('/pulls?state=open')) {
      return Response.json([
        { number: 1, title: 'one', draft: false, head: { ref: 'a' }, base: { ref: 'main' } },
        { number: 2, title: 'two', draft: false, head: { ref: 'b' }, base: { ref: 'a' } },
      ]);
    }
    if (url.endsWith('/graphql')) {
      return new Response('nope', { status: 502 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  try {
    const s = (await new GitHub('t').getStack(pr))!;
    assert.equal(s.number, undefined);
    assert.deepEqual(s.prs.map(p => p.number), [1, 2]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('parseStackRef reads stack links and the picker form, not pull request links', () => {
  const ref = { owner: 'octo', repo: 'hello.world', number: 42 };
  assert.deepEqual(parseStackRef('https://github.com/octo/hello.world/stack/42'), ref);
  assert.deepEqual(parseStackRef('github.com/octo/hello.world/stacks/42/files'), ref);
  assert.deepEqual(parseStackRef(' octo/hello.world stack 42 '), ref);
  assert.equal(parseStackRef('https://github.com/octo/hello.world/pull/42'), undefined);
  assert.equal(parseStackRef('octo/hello.world#42'), undefined);
});

test('firstLayer skips merged and closed layers at the bottom', () => {
  const layer = (number: number, state: StackPr['state']): StackPr => ({ number, title: '', state, headRef: '', baseRef: '' });
  assert.equal(firstLayer([layer(1, 'open'), layer(2, 'open')])?.number, 1);
  assert.equal(firstLayer([layer(1, 'merged'), layer(2, 'closed'), layer(3, 'draft')])?.number, 3);
  assert.equal(firstLayer([layer(1, 'merged'), layer(2, 'merged')])?.number, 1);
  assert.equal(firstLayer([]), undefined);
});
