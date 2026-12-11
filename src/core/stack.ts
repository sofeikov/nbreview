// Stacked pull requests: a chain of pull requests where each one targets the branch of the one
// below it. GitHub's Stacks API lists a stack's layers; without it, the chain is found from the
// base and head branches of the open pull requests. This module holds the pure parts: the
// fallback chain, the layers the stepper goes to, the rows of the stack map (a large stack is
// folded around the current layer), and the file to open in the next layer.

export type StackPrState = 'open' | 'draft' | 'merged' | 'closed';

/** The viewer's latest review of a layer. */
export type StackReview = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED';

export interface StackPr {
  number: number;
  title: string;
  state: StackPrState;
  headRef: string;
  baseRef: string;
  /** From the details query; undefined when GitHub didn't answer it. */
  review?: StackReview;
  files?: number;
  viewed?: number;
  /** The paths the layer changes (the first 100). */
  paths?: string[];
}

export interface Stack {
  /** The number of the stack on GitHub; undefined for a chain found from branches. */
  number?: number;
  /** The branch the bottom layer merges into. */
  base: string;
  /** The layers, bottom (next to the base branch) first. */
  prs: StackPr[];
}

/** A layer as the pages show it. */
export interface StackPrVM {
  number: number;
  title: string;
  state: StackPrState;
  review?: StackReview;
  /** What the viewer did on it: "You approved", "2 of 4 viewed · 1 pending", "Not started". */
  note: string;
  files?: number;
  /** It also changes the file of the page. */
  sameFile?: boolean;
}

export interface StackVM {
  number?: number;
  base: string;
  current: number;
  /** Bottom first, as in `Stack`. */
  prs: StackPrVM[];
}

/** A row of the stack map: a layer, or a fold that stands for layers not shown. */
export type StackRow =
  | { kind: 'pr'; pr: StackPrVM }
  | { kind: 'fold'; fold: 'above' | 'below' | 'merged'; count: number };

/** Up to this many layers, the map shows all of them. */
export const STACK_ROWS = 9;
/** In a larger stack, the map shows this many layers on each side of the current one. */
const STACK_SPAN = 3;

export interface PullSummary {
  number: number;
  title: string;
  draft: boolean;
  headRef: string;
  baseRef: string;
}

/**
 * The chain of open pull requests through `number`: down through the pull request whose head
 * branch is this one's base, up through the one whose base is this one's head. Two pull requests
 * on one branch make a tree, not a stack, so the chain stops there. Undefined when `number` has
 * neither a layer below nor above.
 */
export function chainFromPulls(pulls: PullSummary[], number: number): Stack | undefined {
  const start = pulls.find(p => p.number === number);
  if (!start) {
    return undefined;
  }
  const only = (list: PullSummary[]) => (list.length === 1 ? list[0] : undefined);
  const seen = new Set([start.number]);
  const down: PullSummary[] = [];
  for (let p = start; ;) {
    const below = only(pulls.filter(q => q.headRef === p.baseRef && q.number !== p.number));
    if (!below || seen.has(below.number)) {
      break;
    }
    seen.add(below.number);
    down.push(below);
    p = below;
  }
  const up: PullSummary[] = [];
  for (let p = start; ;) {
    const above = only(pulls.filter(q => q.baseRef === p.headRef && q.number !== p.number));
    if (!above || seen.has(above.number)) {
      break;
    }
    seen.add(above.number);
    up.push(above);
    p = above;
  }
  const chain = [...down.reverse(), start, ...up];
  if (chain.length < 2) {
    return undefined;
  }
  return {
    base: chain[0].baseRef,
    prs: chain.map(p => ({ number: p.number, title: p.title, state: p.draft ? 'draft' : 'open', headRef: p.headRef, baseRef: p.baseRef })),
  };
}

function isDone(state: StackPrState): boolean {
  return state === 'merged' || state === 'closed';
}

/** The layers the stepper goes to: the nearest open layer below and above the current one. */
export function stackNeighbours(stack: StackVM): { below?: StackPrVM; above?: StackPrVM } {
  const at = stack.prs.findIndex(p => p.number === stack.current);
  if (at < 0) {
    return {};
  }
  return {
    below: stack.prs.slice(0, at).reverse().find(p => !isDone(p.state)),
    above: stack.prs.slice(at + 1).find(p => !isDone(p.state)),
  };
}

/**
 * The rows of the stack map, top layer first. Two or more merged or closed layers at the bottom
 * fold into one row. If more than `STACK_ROWS` layers are left, the map shows the current layer
 * with `STACK_SPAN` on each side and folds the rest. `open` lists the folds the viewer opened.
 */
export function stackRows(stack: StackVM, open: ReadonlySet<'above' | 'below' | 'merged'> = new Set()): StackRow[] {
  let done = 0;
  while (done < stack.prs.length && isDone(stack.prs[done].state) && stack.prs[done].number !== stack.current) {
    done++;
  }
  const foldDone = done >= 2 && !open.has('merged');
  const rest = foldDone ? stack.prs.slice(done) : stack.prs;
  const at = rest.findIndex(p => p.number === stack.current);
  let from = 0;
  let to = rest.length;
  if (rest.length > STACK_ROWS && at >= 0) {
    // Keep the window the same size near either end.
    from = Math.max(0, Math.min(at - STACK_SPAN, rest.length - (2 * STACK_SPAN + 1)));
    to = Math.min(rest.length, from + 2 * STACK_SPAN + 1);
    if (open.has('below')) {
      from = 0;
    }
    if (open.has('above')) {
      to = rest.length;
    }
  }
  const rows: StackRow[] = [];
  if (to < rest.length) {
    rows.push({ kind: 'fold', fold: 'above', count: rest.length - to });
  }
  for (let i = to - 1; i >= from; i--) {
    rows.push({ kind: 'pr', pr: rest[i] });
  }
  if (from > 0) {
    rows.push({ kind: 'fold', fold: 'below', count: from });
  }
  if (foldDone) {
    rows.push({ kind: 'fold', fold: 'merged', count: done });
  }
  return rows;
}

/** What the viewer did on a layer, for the stack map. */
export function stackNote(p: StackPr, progress?: { files: number; viewed: number; pending: number }): string {
  if (p.state === 'merged') {
    return 'Merged';
  }
  if (p.state === 'closed') {
    return 'Closed';
  }
  const draft = p.state === 'draft' ? 'Draft · ' : '';
  if (progress) {
    return `${draft}${progress.viewed} of ${progress.files} viewed${progress.pending ? ` · ${progress.pending} pending` : ''}`;
  }
  if (p.review === 'APPROVED') {
    return `${draft}You approved`;
  }
  if (p.review === 'CHANGES_REQUESTED') {
    return `${draft}You requested changes`;
  }
  if (p.review === 'COMMENTED') {
    return `${draft}You commented`;
  }
  if (p.viewed && p.files) {
    return `${draft}${p.viewed} of ${p.files} viewed`;
  }
  return p.files === undefined ? draft.slice(0, -3) : `${draft}Not started`;
}

/**
 * The stack as the pages show it. `progress` is the current layer's, from the extension's own
 * state, so it changes as the viewer reviews; `path` is the file of a review page.
 */
export function stackVM(stack: Stack, current: number, progress: { files: number; viewed: number; pending: number }, path?: string): StackVM {
  return {
    ...(stack.number !== undefined ? { number: stack.number } : {}),
    base: stack.base,
    current,
    prs: stack.prs.map(p => ({
      number: p.number,
      title: p.title,
      state: p.state,
      ...(p.review ? { review: p.review } : {}),
      note: stackNote(p, p.number === current ? progress : undefined),
      ...(p.number === current ? { files: progress.files } : p.files !== undefined ? { files: p.files } : {}),
      ...(path && p.number !== current && p.paths?.includes(path) ? { sameFile: true } : {}),
    })),
  };
}

/**
 * The file to open after stepping to another layer from a review page: the same file if that
 * layer changes it, else its first file not marked viewed. Undefined when every file is viewed.
 */
export function landingPath(order: string[], isViewed: (path: string) => boolean, from: string): string | undefined {
  return order.includes(from) ? from : order.find(p => !isViewed(p));
}

/** A stack named by its repository and number on GitHub. */
export interface StackRef {
  owner: string;
  repo: string;
  number: number;
}

/**
 * Reads a stack link: GitHub's stack page (`github.com/owner/repo/stack/42`, also with
 * `stacks`) or `owner/repo stack 42`, the form the pull request picker gives back.
 */
export function parseStackRef(input: string): StackRef | undefined {
  const m = /github\.com\/([^/\s]+)\/([^/\s]+)\/stacks?\/(\d+)/.exec(input) ?? /^([^/\s]+)\/([^\s]+) stack (\d+)$/.exec(input.trim());
  return m ? { owner: m[1], repo: m[2], number: Number(m[3]) } : undefined;
}

/** The layer a stack link opens: the bottom layer that isn't merged or closed, else the bottom one. */
export function firstLayer(prs: StackPr[]): StackPr | undefined {
  return prs.find(p => p.state === 'open' || p.state === 'draft') ?? prs[0];
}
