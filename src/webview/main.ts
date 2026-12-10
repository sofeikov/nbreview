// The visual review page. Renders the notebook pair as cell cards (rendered markdown, highlighted
// code diffs, outputs) and the review threads, and sends comment actions back to the extension.
import type { Anchor, CellVM, CommentVM, CommitVM, Finding, HostMessage, NavLine, OutputVM, PageSpot, PanelState, ReactionVM, Side, ThreadVM, ViewModel, WebviewMessage } from './protocol.ts';
import { findingPlace } from '../core/checks.ts';
import { pickCommits, sameChoice, short, type RangeChoice } from '../core/range.ts';
import { identifierAt, type Identifier } from '../core/navigate.ts';
import { REACTIONS, REACTION_NAMES, type ReactionContent } from '../core/reactions.ts';
import { showsThread, type CommentFilter } from '../core/commentFilter.ts';
import { alignAnchors, alignPass, type AlignBlock } from '../core/align.ts';
import { lineToY, yToLine, type LineMark } from '../core/scrollSync.ts';
import { diffPixels, pairImages, type ImagePair } from './imageDiff.ts';
import { button, h, icon, onThemeChange, restoreSelection, sanitize, saveSelection, setImageBase, timeAgo, type Child } from './dom.ts';
import { drawDiagrams } from './mermaid.ts';
import { stackControls } from './stack.ts';
import { fromOutputFrame, initFrames, parkFrames, placeFrames, scriptReply } from './frames.ts';

declare function acquireVsCodeApi(): {
  postMessage(msg: WebviewMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
};
const vscode = acquireVsCodeApi();

interface UiState {
  layout?: 'split' | 'unified';
  showAll: boolean;
  /** Markdown cells switched to their source diff. */
  mdSource: Record<string, boolean>;
  /** Expanded folds (unchanged cell groups and unchanged line runs). */
  expanded: Record<string, boolean>;
  /** Threads opened or closed by hand (resolved ones start closed). */
  threadOpen: Record<string, boolean>;
  /** How a changed plot is compared with its old version. */
  imageMode?: ImageMode;
  scrollY?: number;
}

interface Composer {
  anchor: Anchor;
  text: string;
  describe?: string;
  saving?: number;
  savingMode?: 'review' | 'single';
}

const saved = (vscode.getState() ?? {}) as Partial<UiState>;
const ui: UiState = { showAll: false, mdSource: {}, expanded: {}, threadOpen: {}, ...saved };
let model: ViewModel | undefined;
let threads: ThreadVM[] = [];
/** The threads on the page: those the Comments filter lets through. */
let shown: ThreadVM[] = [];
let panel: PanelState = { viewed: false, pending: 0, pendingList: [], pendingReview: false, comments: 'all' };
// Another layer opens at this page's file when it changes it (the extension decides).
const stack = stackControls(number => post({ type: 'openStackPr', number }), () => renderToolbarOnly(), () => [
  h('kbd', { text: '[' }), h('kbd', { text: ']' }), h('span', { text: 'previous and next in the stack' }),
  button('Open the Overview', () => post({ type: 'openOverview' }), { class: 'link' }),
]);
/** The Comments filter's menu is open. */
let filterOpen = false;
/** The list of check findings is open. */
let checksOpen = false;
/** The range picker is open. */
let rangeOpen = false;
/** The box of the experimental Quarto build is open. */
let quartoOpen = false;
/** The pull request's commits for the range picker, asked for when it is first opened; `head` is the latest then. */
let commitList: { loading?: boolean; commits?: CommitVM[]; error?: string; head?: string } = {};
/**
 * The range just picked here, until the extension confirms it: loading the two versions can take
 * a moment, and a Shift-click in that time extends this one.
 */
let pickedChoice: RangeChoice | undefined;
/**
 * The place go to definition (or Back) showed on this page. Its line stays unfolded, and `pending`
 * says it is still to be scrolled to: a new page gets it before its model.
 */
let spot: { at: PageSpot; pending: boolean } | undefined;
/** A conversation to scroll to as soon as the page has it ("Your pending comments" leads here). */
let wantedThread: { id: string; until: number } | undefined;
/** Until when the place go to definition showed is marked. */
let spotMarkUntil = 0;
/**
 * The scroll position the page went to for that place. Comments that come later add lines above
 * it: until the reader scrolls, each redraw scrolls to the place again.
 */
let spotScrollY: number | undefined;

function currentChoice(): RangeChoice | undefined {
  return pickedChoice ?? panel.range?.choice;
}
let requestSeq = 0;
const composers = new Map<string, Composer>();
const replies = new Map<string, { text: string; saving?: number; savingMode?: 'review' | 'single' }>();
/** The viewer's comments being edited, by id: their text, and whether the edit is being saved to GitHub. */
const edits = new Map<string, { text: string; saving?: boolean }>();
/** The comment whose reaction picker is open. */
let reactingTo: string | undefined;
let focusKey: string | undefined;
let restoredScroll = false;

const app = document.getElementById('app')!;
let toolbarEl: HTMLElement | undefined;

function post(msg: WebviewMessage): void {
  vscode.postMessage(msg);
}

function persist(): void {
  // `path` lets the extension reopen this tab after VS Code reloads.
  vscode.setState({ ...ui, scrollY: window.scrollY, path: document.body.dataset.path });
}

function layout(): 'split' | 'unified' {
  return ui.layout ?? (window.innerWidth >= 960 ? 'split' : 'unified');
}

function anchorKey(a: Anchor): string {
  return [a.side, a.cellId, a.kind, a.start ?? '', a.end ?? '', a.outputIndex ?? ''].join('|');
}

// --- Rendering ---------------------------------------------------------------------------------

function render(): void {
  if (!model) {
    return;
  }
  const scroll = window.scrollY;
  const active = document.activeElement as HTMLElement | null;
  focusKey = active?.dataset.focusKey;
  const caret = active instanceof HTMLTextAreaElement ? active.selectionStart : undefined;

  shown = threads.filter(t => showsThread(panel.comments, { isResolved: t.resolved, comments: t.comments }));
  // Before the frames are parked, which moves nodes of the page.
  const selected = saveSelection(app);
  parkFrames();
  cachedLineMarks = undefined;
  toolbarEl = renderToolbar(model);
  app.replaceChildren(toolbarEl, renderCells(model), h('div', { class: 'toast', id: 'toast' }));
  // Before the scroll position is restored: the diagrams drawn before go in at once, and the
  // frames of interactive outputs go back in their places.
  drawDiagrams(app);
  placeFrames(app);
  scheduleChangeMap();
  if (!restoredScroll) {
    restoredScroll = true;
    window.scrollTo(0, ui.scrollY ?? 0);
  } else {
    window.scrollTo(0, scroll);
  }
  if (focusKey) {
    const el = app.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(focusKey)}"]`);
    if (el) {
      el.focus({ preventScroll: true });
      if (el instanceof HTMLTextAreaElement && caret !== undefined && caret !== null) {
        el.setSelectionRange(caret, caret);
      }
    }
  }
  restoreSelection(app, selected);
  markSpot();
}

/** Redraws only the sticky toolbar (popovers, viewed state, range picker) without rebuilding the cells. */
function renderToolbarOnly(): void {
  if (!model) {
    return;
  }
  if (!toolbarEl || !toolbarEl.isConnected) {
    render();
    return;
  }
  const prevHeight = toolbarEl.offsetHeight;
  const active = document.activeElement as HTMLElement | null;
  const inToolbar = !!active && toolbarEl.contains(active);
  const savedKey = inToolbar ? active.dataset.focusKey : undefined;
  const caret = inToolbar && active instanceof HTMLTextAreaElement ? active.selectionStart : undefined;
  const next = renderToolbar(model);
  toolbarEl.replaceWith(next);
  toolbarEl = next;
  if (savedKey) {
    const el = toolbarEl.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(savedKey)}"]`);
    if (el) {
      el.focus({ preventScroll: true });
      if (el instanceof HTMLTextAreaElement && caret !== undefined && caret !== null) {
        el.setSelectionRange(caret, caret);
      }
    }
  }
  if (toolbarEl.offsetHeight !== prevHeight) {
    scheduleChangeMap();
  }
}

function renderToolbar(m: ViewModel): HTMLElement {
  const slash = m.path.lastIndexOf('/');
  const pr = m.pr;
  // The preview of one file has nothing to compare.
  const diff = !m.local?.preview;
  const linesTitle = m.range
    ? `Source lines changed ${m.range.describe}.`
    : m.kind === 'notebook'
      ? `Source lines. GitHub counts +${m.fileStats.additions} −${m.fileStats.deletions} in the .ipynb file, outputs and metadata included.`
      : 'Lines added and removed.';
  const chips: Child[] = [
    h('span', { class: 'chip add', text: `+${m.stats.additions}`, title: linesTitle }),
    h('span', { class: 'chip del', text: `−${m.stats.deletions}`, title: linesTitle }),
  ];
  const describe: string[] = [];
  if (m.stats.modified) describe.push(`${m.stats.modified} modified`);
  if (m.stats.added) describe.push(`${m.stats.added} added`);
  if (m.stats.removed) describe.push(`${m.stats.removed} removed`);
  if (m.stats.moved) describe.push(`${m.stats.moved} moved`);
  const segmented = (options: [string, string, boolean, () => void][]) =>
    h('div', { class: 'segmented' }, ...options.map(([label, title, on, act]) => button(label, act, { class: on ? 'on' : '', title })));
  return h(
    'header',
    { class: 'toolbar' },
    h(
      'div',
      { class: 'title' },
      icon(m.kind === 'file' ? 'file' : 'notebook'),
      h('span', { class: 'dir', text: slash >= 0 ? m.path.slice(0, slash + 1) : '' }),
      h('span', { class: 'file', text: m.path.slice(slash + 1) }),
      pr && button(`#${pr.number}`, () => post({ type: 'openOverview' }), { class: 'pr', title: `${pr.title}: show the overview (status, description and conversation)` }),
      pr && panel.stack && stack.stepper(panel.stack),
      pr && button(icon('copy'), () => post({ type: 'copyLink', url: pr.url }), { class: 'icon-btn', title: 'Copy the link to this pull request' }),
      m.local && diff && h('span', { class: 'versions', text: `${m.local.base} ↔ ${m.local.head}` }),
      ...(diff ? chips : []),
      diff && h('span', { class: 'summary', text: (m.kind === 'file' ? fileSummary(m) : describe.join(' · ') || 'no cell changes') + (m.range ? ` ${m.range.describe}` : '') }),
    ),
    h(
      'div',
      { class: 'controls' },
      panel.back && button([icon('arrow-left'), panel.back], () => post({ type: 'back' }), { class: 'ghost back', title: 'Go back to where you went to a definition from (Alt+Left)' }),
      rangeControl(),
      noiseButton(m),
      checksControl(m),
      quartoControl(),
      m.kind === 'notebook' && segmented([
        ['Changes', 'Show changed cells; fold the rest', !ui.showAll, () => { ui.showAll = false; persist(); render(); }],
        ['All cells', 'Show every cell', ui.showAll, () => { ui.showAll = true; persist(); render(); }],
      ]),
      diff && segmented([
        ['Split', 'Old and new side by side', layout() === 'split', () => { ui.layout = 'split'; persist(); render(); }],
        ['Unified', 'One column', layout() === 'unified', () => { ui.layout = 'unified'; persist(); render(); }],
      ]),
      diff && h('div', { class: 'segmented' },
        button(icon('arrow-up'), () => jump(-1), { title: 'Previous change (p)' }),
        button(icon('arrow-down'), () => jump(1), { title: 'Next change (n)' })),
      commentControls(),
      diff
        ? button([icon('diff'), 'Text diff'], () => post({ type: 'openTextDiff' }), { class: 'ghost', title: 'Open the line-by-line text diff' })
        : button([icon('go-to-file'), 'Edit'], () => post({ type: 'openTextDiff' }), { class: 'ghost', title: 'Go to the file in its editor' }),
      pr && button([icon('arrow-right'), 'Next file'], () => post({ type: 'nextFile' }), { class: 'ghost', title: 'Open the next file not marked viewed' }),
      pr && h('label', { class: 'viewed', title: 'Mark this notebook as viewed on GitHub' },
        h('input', { type: 'checkbox', checked: panel.viewed, onchange: (e: Event) => post({ type: 'setViewed', viewed: (e.target as HTMLInputElement).checked }) }),
        'Viewed'),
      pr && h('div', { class: 'submit-wrap' },
        button(
          h('span', {}, 'Submit review', panel.pending ? h('span', { class: 'count', text: String(panel.pending) }) : null, icon('chevron-down')),
          () => { submitBox.open = !submitBox.open; renderToolbarOnly(); if (submitBox.open) { focus('submit-summary'); } },
          { class: 'primary', title: 'Send your pending comments as one review', 'aria-expanded': submitBox.open ? 'true' : 'false' },
        ),
        submitBox.open && renderSubmitBox()),
    ),
  );
}

/** What happened to a file that isn't a notebook: it is one cell. */
function fileSummary(m: ViewModel): string {
  const c = m.cells[0];
  if (m.notice || !c) {
    return '';
  }
  return c.status === 'unchanged' ? (c.noiseHidden ? 'only whitespace changed' : 'no changes') : c.status;
}

/**
 * "Hide noise": cells whose only change is their outputs (a notebook run again) or whitespace in
 * their source (code reformatted) fold away like unchanged ones.
 */
function noiseButton(m: ViewModel): HTMLElement | false {
  if (!m.noise.cells && !m.hideNoise) {
    return false;
  }
  const cells = (n: number) => `${n} cell${n === 1 ? '' : 's'}`;
  const what = [
    m.noise.outputs && `${cells(m.noise.outputs)} whose outputs changed but not their source`,
    m.noise.whitespace && `${cells(m.noise.whitespace)} whose source changed only in whitespace`,
  ].filter(Boolean).join(', and ');
  const title = (m.hideNoise ? `Hidden: ${what || 'nothing in this notebook'}. Click to show them.` : `Hide ${what}.`)
    + ' Execution counts and metadata are always left out.';
  return button([icon(m.hideNoise ? 'eye-closed' : 'eye'), m.hideNoise ? 'Noise hidden' : 'Hide noise', m.noise.cells ? h('span', { class: 'count', text: String(m.noise.cells) }) : null], () => post({ type: 'setHideNoise', on: !m.hideNoise }), {
    class: `ghost noise${m.hideNoise ? ' on' : ''}`,
    title,
    'aria-pressed': m.hideNoise ? 'true' : 'false',
  });
}

// Quarto build (experimental) ---------------------------------------------------------------------
// A Quarto file is drawn from its source, which can't say what its code computes. On request the
// extension builds the file with Quarto, at both versions the page shows, and the page then has
// the values, tables and figures in place of the placeholders. A build runs the pull request's
// code, so it starts only from this box, after a confirmation.

function quartoControl(): HTMLElement | false {
  const q = panel.quarto;
  if (!q) {
    return false;
  }
  const built = q.sides.filter(s => s.built).length;
  const title = q.building
    ? `Quarto build: ${q.building}`
    : built ? 'Experimental: this page shows what a Quarto build of the document computed' : 'Experimental: build this document with Quarto to see what it computes';
  return h('div', { class: 'quarto-wrap' },
    button([icon('beaker'), q.building ? 'Building…' : built ? 'Built' : null, icon('chevron-down')], () => { quartoOpen = !quartoOpen; renderToolbarOnly(); }, {
      class: `ghost quarto${built ? ' on' : ''}${q.building ? ' busy' : ''}`,
      title,
      'aria-haspopup': 'true',
      'aria-expanded': quartoOpen ? 'true' : 'false',
    }),
    quartoOpen && renderQuartoBox(q));
}

function renderQuartoBox(q: NonNullable<PanelState['quarto']>): HTMLElement {
  const built = q.sides.some(s => s.built);
  const all = q.sides.every(s => s.built);
  const what = q.sides.length > 1 ? 'the old and the new version' : 'this version';
  return h('div', { class: 'quarto-box', role: 'dialog', 'aria-label': 'Quarto build' },
    h('div', { class: 'quarto-box-head' }, 'Quarto build', h('span', { class: 'tag', text: 'Experimental' })),
    h('div', { class: 'muted', text: `Builds the document with Quarto at ${what}, and shows what it computes: the values in its sentences, its tables and its figures.${q.sides.length > 1 ? ' With both versions built, a number that changed is marked even where the text around it didn\u2019t.' : ''}` }),
    h('div', { class: 'quarto-sides' }, ...q.sides.map(s =>
      h('div', { class: `quarto-side${s.built ? ' built' : ''}` },
        s.built ? icon('check') : h('span', { class: 'codicon' }),
        h('span', { text: s.label ?? `${s.side === 'RIGHT' ? 'New' : 'Old'} version` }),
        s.sha ? h('code', { text: short(s.sha) }) : null,
        h('span', { class: 'muted', text: s.stale ? 'built, changed since' : s.built ? 'built' : 'not built', title: s.error ? `The last build failed: ${s.error}` : '' }),
        s.error ? h('span', { class: 'quarto-failed', text: 'failed' }) : null))),
    q.building
      ? h('div', { class: 'quarto-busy', text: q.building })
      : h('div', { class: 'quarto-actions' },
        button(all ? 'Build again' : built ? 'Build the other version' : 'Build with Quarto…', () => { quartoOpen = false; post({ type: 'buildQuarto' }); renderToolbarOnly(); }, { class: 'primary' }),
        built && button('Remove', () => { post({ type: 'clearQuarto' }); }, { class: 'ghost', title: 'Show the document as it is without a build' })),
    h('div', { class: 'muted', text: `A build runs the ${q.local ? 'document' : 'pull request'}\u2019s code on this computer and can take a while. It asks before it starts.` }));
}

// Checks -----------------------------------------------------------------------------------------
// Findings of the hygiene checks (src/core/checks.ts) on what the pull request adds: a list in the
// toolbar, a strip on each cell, and marks on the lines and outputs they are about. A finding can
// start a review comment; keys are masked and never go into the comment.

function findings(): Finding[] {
  return model?.findings ?? [];
}

function findingsOf(c: CellVM): Finding[] {
  return c.headId ? findings().filter(f => f.cellId === c.headId) : [];
}

function findingIcon(f: Finding): HTMLElement {
  const high = f.severity === 'high';
  return icon(high ? 'shield' : 'warning');
}

function findingAnchor(f: Finding): Anchor {
  return f.kind === 'source'
    ? { side: 'RIGHT', cellId: f.cellId, kind: 'source', start: f.line, end: f.line }
    : f.kind === 'output'
      ? { side: 'RIGHT', cellId: f.cellId, kind: 'output', outputIndex: f.outputIndex }
      : { side: 'RIGHT', cellId: f.cellId, kind: 'cell' };
}

/** Where a finding is inside its cell: "line 2", "output 1", or nothing for the whole cell. */
function placeInCell(f: Finding): string {
  return f.kind === 'source' ? `line ${f.line! + 1}` : f.kind === 'output' ? `output ${f.outputIndex! + 1}` : '';
}

function checksControl(m: ViewModel): HTMLElement | false {
  const list = m.findings ?? [];
  if (!list.length) {
    return false;
  }
  const high = list.filter(f => f.severity === 'high').length;
  return h('div', { class: 'checks-wrap' },
    button([icon(high ? 'shield' : 'warning'), `${list.length} check${list.length === 1 ? '' : 's'}`, icon('chevron-down')], () => { checksOpen = !checksOpen; renderToolbarOnly(); }, {
      class: `ghost checks${high ? ' high' : ''}`,
      title: `${list.length} finding${list.length === 1 ? '' : 's'} in what this pull request adds${high ? `, ${high} of them possible keys or passwords` : ''}`,
      'aria-haspopup': 'true',
      'aria-expanded': checksOpen ? 'true' : 'false',
    }),
    checksOpen && renderChecksBox(list));
}

function renderChecksBox(list: Finding[]): HTMLElement {
  return h('div', { class: 'checks-box', role: 'dialog', 'aria-label': 'Checks' },
    h('div', { class: 'checks-box-head', text: 'Checks on what this pull request adds' }),
    ...list.map(f => h('div', {
      class: `finding-item ${f.severity}`,
      role: 'button',
      tabindex: '0',
      onclick: () => { checksOpen = false; renderToolbarOnly(); revealFinding(f); },
    }, findingIcon(f), h('span', { class: 'finding-title', text: f.title }), h('span', { class: 'muted', text: findingPlace(f) }))),
    h('div', { class: 'muted', text: 'Keys are masked and never go into a comment. The nbreview.checks setting switches the checks off.' }));
}

function revealFinding(f: Finding): void {
  const el = app.querySelector<HTMLElement>(`.finding[data-finding="${findings().indexOf(f)}"]`);
  if (el) {
    reveal(el);
  } else {
    toast('This finding is on a part of the file that this page doesn’t show. Open the text diff to see it.');
  }
}

function renderFindings(list: Finding[]): HTMLElement {
  return h('div', { class: 'cell-findings' }, ...list.map((f, i) => {
    const place = placeInCell(f);
    // Several findings of one kind in a cell (a path on three lines) explain themselves once.
    const repeated = i > 0 && list[i - 1].rule === f.rule;
    return h('div', { class: `finding ${f.severity}`, data: { finding: String(findings().indexOf(f)) } },
      findingIcon(f),
      h('div', { class: 'finding-body' },
        h('div', { class: 'finding-line' },
          h('b', { text: f.title }),
          place && h('span', { class: 'muted', text: place }),
          f.evidence && h('code', { class: 'evidence', text: f.evidence })),
        !repeated && h('div', { class: 'muted', text: f.detail })),
      commentable('RIGHT') && button([icon('comment'), 'Comment'], () => openComposer(findingAnchor(f), f.comment), {
        class: 'ghost',
        title: 'Start a review comment from this finding. You can edit it before you add it.',
      }));
  }));
}

/** "3" when every thread shown is open, "2/5" when some are resolved. */
function threadCount(): string {
  const open = shown.filter(t => !t.resolved).length;
  return open === shown.length ? String(open) : `${open}/${shown.length}`;
}

const FILTERS: [CommentFilter, string, string][] = [
  ['all', 'All comments', 'Every conversation; resolved ones start folded.'],
  ['unresolved', 'Unresolved only', 'Leave resolved conversations out.'],
  ['none', 'No comments', 'Leave every conversation out.'],
];

/**
 * The thread count, which jumps to the next thread, and the Comments filter: all threads, the
 * unresolved ones, or none. The filter is shared with the text diff and the Review panel.
 */
function commentControls(): HTMLElement | false {
  if (!threads.length) {
    return false;
  }
  const filter = panel.comments;
  const hidden = threads.length - shown.length;
  const name = FILTERS.find(([value]) => value === filter)![1];
  const filtering = filter !== 'all';
  return h('div', { class: 'filter-wrap' },
    h('div', { class: 'segmented' },
      shown.length > 0 && button([icon('comment-discussion'), threadCount()], () => jumpThread(1), {
        title: 'Next comment (c). The count is of unresolved threads, out of all those shown.',
      }),
      button([icon(filtering ? 'filter-filled' : 'filter'), hidden ? `${hidden} hidden` : null, icon('chevron-down')], () => { filterOpen = !filterOpen; renderToolbarOnly(); }, {
        class: filtering ? 'on' : '',
        title: `Comments: ${name}${hidden ? ` (${hidden} of ${threads.length} conversations hidden)` : ''}`,
        'aria-haspopup': 'true',
        'aria-expanded': filterOpen ? 'true' : 'false',
      })),
    filterOpen && renderFilterBox());
}

function renderFilterBox(): HTMLElement {
  const pick = (value: CommentFilter) => {
    filterOpen = false;
    panel = { ...panel, comments: value };
    post({ type: 'setCommentFilter', filter: value });
    render();
  };
  return h('div', { class: 'filter-box', role: 'dialog', 'aria-label': 'Show comments' },
    h('div', { class: 'submit-options' }, ...FILTERS.map(([value, label, hint]) =>
      h('label', { class: `option${panel.comments === value ? ' on' : ''}` },
        h('input', { type: 'radio', name: 'comment-filter', value, checked: panel.comments === value, onchange: () => pick(value) }),
        h('span', {}, h('b', { text: label }), h('span', { class: 'muted', text: hint }))))),
    h('div', { class: 'muted', text: 'Your pending comments always show. The text diff and the Review panel’s counts follow this too.' }));
}

/**
 * Comments go on the pull request's own versions only: not on the old side when it is an earlier
 * commit (since the last review, or a range of commits), and nowhere when the new side is.
 */
function commentable(side: Side): boolean {
  return !!model?.pr && !model.range?.readOnly && !(model.range && side === 'LEFT');
}

// Range picker -----------------------------------------------------------------------------------
// What the page compares, as on github.com: all changes, the changes since your last review, or
// those of one commit or a run of them (click, then Shift-click). The choice holds for every file.

const RANGE_ICONS: Record<RangeChoice['kind'], string> = { all: 'git-compare', since: 'history', commits: 'git-commit' };

function rangeControl(): HTMLElement | false {
  const r = panel.range;
  if (!r) {
    return false;
  }
  const title = r.choice.kind === 'since' && r.auto
    ? `The changes since ${r.review?.label}: this ${model?.kind === 'file' ? 'file' : 'notebook'} changed after it. Click to pick other changes.`
    : 'Pick what to compare: all changes, the changes since your review, or some of the commits';
  return h('div', { class: 'range-wrap' },
    button([icon(RANGE_ICONS[r.choice.kind]), r.label, icon('chevron-down')], () => openRange(!rangeOpen), {
      class: `ghost range${r.choice.kind === 'all' ? '' : ' on'}`,
      title,
      'aria-haspopup': 'true',
      'aria-expanded': rangeOpen ? 'true' : 'false',
    }),
    rangeOpen && renderRangeBox());
}

function openRange(open: boolean): void {
  rangeOpen = open;
  if (open && !commitList.commits && !commitList.loading) {
    commitList = { loading: true, head: panel.range?.head };
    post({ type: 'loadCommits' });
  }
  renderToolbarOnly();
}

function setRange(choice: RangeChoice, close: boolean): void {
  if (close) {
    rangeOpen = false;
  }
  if (!sameChoice(choice, currentChoice()) || panel.range?.auto) {
    pickedChoice = choice;
    post({ type: 'setRange', choice });
  }
  renderToolbarOnly();
}

function renderRangeBox(): HTMLElement {
  const r = panel.range!;
  const option = (choice: RangeChoice, label: string, hint: string, disabled = false) => {
    const on = r.choice.kind === choice.kind;
    return h('label', { class: `option${on ? ' on' : ''}${disabled ? ' disabled' : ''}` },
      h('input', { type: 'radio', name: 'range', checked: on, disabled, onchange: () => setRange(choice, true) }),
      h('span', {}, h('b', { text: label }), h('span', { class: 'muted', text: hint })));
  };
  const review = r.review;
  return h('div', { class: 'range-box', role: 'dialog', 'aria-label': 'Compare' },
    h('div', { class: 'submit-options' },
      option({ kind: 'all' }, 'All changes', `Everything the pull request changes, in ${r.commits} commit${r.commits === 1 ? '' : 's'}.`),
      review && option({ kind: 'since' }, 'Since your review', review.problem ?? `What changed after ${review.label}.`, review.blocked)),
    h('div', { class: 'range-head' }, h('b', { text: 'Commits' }), h('span', { class: 'muted', text: 'Click one, or Shift-click to pick several.' })),
    renderCommitList(),
    review && !review.blocked && h('div', { class: 'muted foot', text: 'Until you pick, a file that changed after your review shows the changes since then.' }));
}

function renderCommitList(): HTMLElement {
  if (commitList.loading) {
    return h('div', { class: 'muted commit-note', text: 'Loading commits…' });
  }
  if (commitList.error || !commitList.commits) {
    return h('div', { class: 'muted commit-note', text: commitList.error ?? '' });
  }
  const commits = commitList.commits;
  const choice = currentChoice();
  const at = (sha: string) => commits.findIndex(c => c.sha === sha);
  const reviewed = panel.range?.review && !panel.range.review.blocked ? at(panel.range.review.sha) : -1;
  // The commits the page's range takes in are ticked, whichever way it was picked.
  const [from, to] = choice?.kind === 'commits' ? [at(choice.first), at(choice.last)]
    : choice?.kind === 'since' ? (reviewed >= 0 ? [reviewed + 1, commits.length - 1] : [-1, -1])
      : [0, commits.length - 1];
  const rows: HTMLElement[] = [];
  commits.forEach((c, i) => {
    const picked = from >= 0 && i >= from && i <= to;
    rows.push(h('div', {
      class: `commit${picked ? ' on' : ''}${c.touches === false ? ' untouched' : ''}`,
      role: 'button',
      tabindex: '0',
      title: c.touches === false ? `${c.headline}

Doesn’t change this ${model?.kind === 'file' ? 'file' : 'notebook'}.` : c.headline,
      onclick: (e: MouseEvent) => setRange(pickCommits(commits, c.sha, choice, e.shiftKey), false),
      onkeydown: (e: KeyboardEvent) => e.key === 'Enter' && setRange(pickCommits(commits, c.sha, choice, e.shiftKey), false),
    },
    h('span', { class: 'mark' }, picked ? icon('check') : null),
    h('code', { text: short(c.sha) }),
    h('span', { class: 'headline', text: c.headline }),
    h('span', { class: 'muted', text: [c.author, timeAgo(c.date)].filter(Boolean).join(' · ') })));
    if (i === reviewed && i < commits.length - 1) {
      rows.push(h('div', { class: 'review-mark' }, h('span', { text: 'your last review' })));
    }
  });
  return h('div', { class: 'commit-list' }, ...rows);
}

/** Outputs of a notebook cell take comments; the picture of an image file is the file, commented on as a whole. */
function outputCommentable(side: Side): boolean {
  return model?.kind !== 'file' && commentable(side);
}

/** Why Approve and Request changes are greyed out on the viewer's own pull request (GitHub refuses both). */
const OWN_PR_NOTES: Partial<Record<'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES', string>> = {
  APPROVE: "You can't approve your own pull request.",
  REQUEST_CHANGES: "You can't request changes on your own pull request.",
};

// "Finish your review", like on GitHub: a summary, how to submit, and the pending count.
const submitBox: { open: boolean; text: string; event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'; sending: boolean; error?: string } = {
  open: false,
  text: '',
  event: 'COMMENT',
  sending: false,
};

function submitProblem(): string | undefined {
  const ownPrNote = OWN_PR_NOTES[submitBox.event];
  if (ownPrNote && panel.ownPr) {
    return ownPrNote;
  }
  if (submitBox.event === 'REQUEST_CHANGES' && !panel.pending && !submitBox.text.trim()) {
    return 'Write a summary or add a comment to request changes.';
  }
  if (submitBox.event === 'COMMENT' && !panel.pending && !submitBox.text.trim()) {
    return 'Add a comment or write a summary first.';
  }
  return undefined;
}

function renderSubmitBox(): HTMLElement {
  const send = () => {
    if (submitBox.sending || submitProblem()) {
      return;
    }
    submitBox.sending = true;
    submitBox.error = undefined;
    post({ type: 'submitReview', event: submitBox.event, body: submitBox.text.trim() });
    renderToolbarOnly();
  };
  const close = () => { submitBox.open = false; renderToolbarOnly(); };
  const area = textarea('submit-summary', submitBox.text, v => { submitBox.text = v; updateSubmitState(); }, send, close);
  area.placeholder = 'Leave a summary (optional)';
  // On the viewer's own pull request only Comment is open: the others say why they are greyed out.
  const ownNote = (event: typeof submitBox.event) => (panel.ownPr ? OWN_PR_NOTES[event] : undefined);
  // A choice made before the page learnt the pull request is the viewer's own falls back to Comment.
  if (ownNote(submitBox.event)) {
    submitBox.event = 'COMMENT';
  }
  const options: [typeof submitBox.event, string, string][] = [
    ['COMMENT', 'Comment', 'Send feedback without approving.'],
    ['APPROVE', 'Approve', 'Approve the pull request.'],
    ['REQUEST_CHANGES', 'Request changes', 'Ask for changes before merging.'],
  ];
  const n = panel.pending;
  const problem = submitProblem();
  return h('div', { class: 'submit-box', role: 'dialog', 'aria-label': 'Finish your review' },
    h('div', { class: 'submit-head' }, h('b', { text: 'Finish your review' }), h('span', { class: 'spacer' }),
      h('span', { class: 'muted', text: n ? `${n} pending comment${n === 1 ? '' : 's'}` : 'no pending comments' })),
    area,
    h('div', { class: 'submit-options' }, ...options.map(([value, label, hint]) => {
      const note = ownNote(value);
      return h('label', { class: `option${submitBox.event === value ? ' on' : ''}${note ? ' disabled' : ''}`, title: note },
        h('input', { type: 'radio', name: 'event', value, disabled: !!note, checked: submitBox.event === value, onchange: () => { submitBox.event = value; renderToolbarOnly(); focus('submit-summary'); } }),
        h('span', {}, h('b', { text: label }), h('span', { class: 'muted', text: note ?? hint })));
    })),
    pendingList(close),
    submitBox.error && h('div', { class: 'submit-error', text: submitBox.error }),
    h('div', { class: 'actions' },
      panel.pendingReview && discardButton(),
      h('span', { class: 'hint', id: 'submit-hint', text: problem ?? 'Ctrl+Enter to submit' }),
      button('Cancel', close),
      button(submitBox.sending ? 'Submitting…' : 'Submit review', send, { class: 'primary', id: 'submit-send', disabled: submitBox.sending || !!problem })));
}

/** Whether the "Pending comments" section of the Submit review box is unfolded. */
let pendingOpen = true;

/**
 * Your pending comments, on every file, under the review options as on github.com: a foldable
 * section whose list has a limited height and scrolls. Each comment reads as it will on GitHub
 * (Markdown, code highlighted), with its file and place. A click closes the box and jumps to it,
 * on this page or another file's.
 */
function pendingList(close: () => void): HTMLElement | null {
  if (!panel.pendingList.length) {
    return null;
  }
  return h('div', { class: 'pending-section' },
    h('button', {
      class: 'pending-toggle', type: 'button', 'aria-expanded': pendingOpen ? 'true' : 'false',
      onclick: () => { pendingOpen = !pendingOpen; renderToolbarOnly(); },
    }, icon(pendingOpen ? 'chevron-down' : 'chevron-right'), h('b', { text: 'Pending comments' }), h('span', { class: 'count', text: String(panel.pendingList.length) })),
    pendingOpen && h('div', { class: 'pending-list', 'aria-label': 'Your pending comments' },
    ...panel.pendingList.map(c => {
      const go = () => { close(); post({ type: 'goToPendingComment', id: c.id }); };
      return h('div', {
        class: 'pending-item',
        role: 'button',
        tabindex: '0',
        title: 'Jump to this comment',
        onclick: go,
        onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } },
      },
      h('div', { class: 'pending-where' }, icon(c.reply ? 'comment' : 'edit'), h('b', { text: c.path.split('/').pop() ?? c.path }), h('span', { class: 'muted', text: `${c.where}${c.reply ? ' · reply' : ''}`, title: c.path })),
      h('div', { class: 'body markdown', html: c.html }));
    })));
}

/** "Discard review", with a second click to confirm: it deletes every pending comment on GitHub. */
function discardButton(): HTMLButtonElement {
  const btn = button('Discard review', () => {
    if (btn.dataset.armed) {
      submitBox.open = false;
      post({ type: 'discardReview' });
      renderToolbarOnly();
    } else {
      btn.dataset.armed = '1';
      btn.classList.add('armed');
      btn.textContent = `Discard ${panel.pending} pending comment${panel.pending === 1 ? '' : 's'}?`;
      setTimeout(() => { delete btn.dataset.armed; btn.classList.remove('armed'); btn.textContent = 'Discard review'; }, 4000);
    }
  }, { class: 'ghost danger', title: 'Delete your pending review and all its comments on GitHub' });
  return btn;
}

/** Updates the hint and button while typing, without re-rendering the text box. */
function updateSubmitState(): void {
  const problem = submitProblem();
  const hint = document.getElementById('submit-hint');
  const sendButton = document.getElementById('submit-send') as HTMLButtonElement | null;
  if (hint) {
    hint.textContent = problem ?? 'Ctrl+Enter to submit';
  }
  if (sendButton) {
    sendButton.disabled = submitBox.sending || !!problem;
  }
}

function threadsFor(pred: (t: ThreadVM) => boolean): ThreadVM[] {
  return shown.filter(pred);
}

function cellHasThreads(c: CellVM): boolean {
  return shown.some(t => (t.anchor.side === 'LEFT' ? t.anchor.cellId === c.baseId : t.anchor.cellId === c.headId))
    || [...composers.values()].some(x => (x.anchor.side === 'LEFT' ? x.anchor.cellId === c.baseId : x.anchor.cellId === c.headId));
}

function renderCells(m: ViewModel): HTMLElement {
  const root = h('main', { class: `cells ${layout()}` });
  if (m.range?.readOnly) {
    root.append(h('div', { class: 'range-note' }, icon('info'),
      h('span', { text: 'This shows an earlier version than the latest. GitHub takes comments on the latest version only, so comments are off and threads are hidden here.' }),
      button('Show all changes', () => setRange({ kind: 'all' }, true), { class: 'ghost' })));
  }
  if (m.notice) {
    root.append(h('div', { class: 'notice' }, h('span', { text: m.notice }),
      button([icon('diff'), 'Open text diff'], () => post({ type: 'openTextDiff' }), { class: 'ghost' })));
    return root;
  }
  let group: CellVM[] = [];
  const flush = () => {
    if (!group.length) {
      return;
    }
    const key = `group:${group[0].key}`;
    if (ui.expanded[key]) {
      group.forEach(c => root.append(renderCell(c)));
    } else {
      const cells = group;
      const titles = cells.map(c => c.title).filter(Boolean).slice(0, 3).join(' · ');
      const noisy = cells.filter(c => c.noiseHidden).length;
      root.append(
        h('div', { class: 'fold-cells', role: 'button', tabindex: '0', title: 'Show these cells', onclick: () => { ui.expanded[key] = true; persist(); render(); } },
          icon('unfold'),
          h('span', { class: 'n', text: `${cells.length} unchanged cell${cells.length === 1 ? '' : 's'}` }),
          noisy > 0 && h('span', { class: 'noisy', text: `${noisy} with only outputs or whitespace changed` }),
          h('span', { class: 'titles', text: titles })),
      );
    }
    group = [];
  };
  for (const c of m.cells) {
    if (!ui.showAll && !m.local?.preview && c.status === 'unchanged' && !c.moved && !cellHasThreads(c) && !findingsOf(c).length && !isSpotCell(c)) {
      group.push(c);
    } else {
      flush();
      root.append(renderCell(c));
    }
  }
  flush();
  if (!m.cells.length) {
    root.append(h('div', { class: 'empty', text: 'This notebook has no cells.' }));
  }
  return root;
}

function renderCell(c: CellVM): HTMLElement {
  const isMd = c.type === 'markdown';
  const rendered = isMd && !ui.mdSource[c.key];
  const number = c.headNumber ?? c.baseNumber;
  const renumbered = c.headNumber && c.baseNumber && c.headNumber !== c.baseNumber ? ` (was ${c.baseNumber})` : '';
  const cellAnchor = (): Anchor => (c.headId ? { side: 'RIGHT', cellId: c.headId, kind: 'cell' } : { side: 'LEFT', cellId: c.baseId!, kind: 'cell' });
  const file = model?.kind === 'file';
  const head = h(
    'div',
    { class: 'cell-head' },
    h('span', { class: `type ${c.type}`, text: file ? fileType(model!) : c.type }),
    !file && h('span', { class: 'num', text: `cell ${number}${renumbered}` }),
    !file && h('span', { class: 'id', text: c.headId ?? c.baseId }),
    c.status !== 'unchanged' && h('span', { class: `status ${c.status}`, text: c.status === 'modified' && !c.sourceChanged && !file ? 'outputs changed' : c.status }),
    c.moved && h('span', { class: 'status moved', text: 'moved' }),
    c.noiseHidden && h('span', { class: 'status noise', text: `${c.noiseHidden} changed`, title: 'Hidden as noise. Switch "Noise hidden" off in the toolbar to see the change.' }),
    !file && c.sourceChanged && c.outputsChanged && c.status === 'modified' && h('span', { class: 'status outputs', text: 'outputs changed' }),
    h('span', { class: 'spacer' }),
    isMd && h('div', { class: 'segmented small' },
      button('Rendered', () => { delete ui.mdSource[c.key]; persist(); render(); }, { class: rendered ? 'on' : '' }),
      button('Source', () => { ui.mdSource[c.key] = true; persist(); render(); }, { class: rendered ? '' : 'on' })),
    commentable(cellAnchor().side) && button(icon('comment'), () => openComposer(cellAnchor()), { class: 'icon-btn', title: file ? 'Comment on the whole file' : 'Comment on this cell' }),
    c.headId && !model?.local?.preview && button(icon('diff'), () => post({ type: 'openTextDiff', cellId: file ? undefined : c.headId }), { class: 'icon-btn', title: 'Show in text diff' }),
    panel.local && !model?.image && button(icon('go-to-file'), () => post({ type: 'openInWorkspace', at: cellNavLine(c) }), {
      class: 'icon-btn',
      title: `Open in your workspace${panel.local.branch ? ` (${panel.local.branch})` : ''}, with VS Code's own editor and language tools. ${NAV_KEY}+click a name to go to its definition.`,
    }),
  );
  const card = h('section', { class: `cell ${c.status}${c.moved ? ' moved' : ''}${model?.image ? ' image-file' : ''}`, data: { key: c.key, head: c.headId, base: c.baseId } }, head);
  const cellFindings = findingsOf(c);
  if (cellFindings.length) {
    card.append(renderFindings(cellFindings));
  }
  const cellThreads = threadsFor(t => t.anchor.kind === 'cell' && matchesCell(t.anchor, c));
  const cellComposers = [...composers.values()].filter(x => x.anchor.kind === 'cell' && matchesCell(x.anchor, c));
  if (cellThreads.length || cellComposers.length) {
    card.append(h('div', { class: 'cell-threads' }, ...cellThreads.map(renderThread), ...cellComposers.map(renderComposer)));
  }
  if (!model?.image) {
    card.append(rendered ? renderMarkdown(c) : renderSource(c));
  }
  const outputs = renderOutputs(c);
  if (outputs) {
    card.append(outputs);
  }
  return card;
}

/** "py", "toml", "Dockerfile": what kind of file it is, for the cell header. */
function fileType(m: ViewModel): string {
  const name = m.path.slice(m.path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1) : name;
}

function matchesCell(a: Anchor, c: CellVM): boolean {
  return a.side === 'LEFT' ? a.cellId === c.baseId : a.cellId === c.headId;
}

// Source diffs ---------------------------------------------------------------------------------

interface Half {
  side: Side;
  line: number;
  number: number;
  html: string;
  kind: 'same' | 'del' | 'add';
}

interface Row {
  left?: Half;
  right?: Half;
  /** Unified layout: old and new line numbers of one line. */
  kind: 'same' | 'del' | 'add' | 'mod';
}

/** Cells with one side (added, removed) or two identical sides use the full width. */
function oneColumn(c: CellVM): boolean {
  return layout() === 'unified' || c.status === 'added' || c.status === 'removed' || (c.status === 'unchanged' && !c.moved) || (c.status === 'modified' && !c.sourceChanged);
}

/** The old version's highlighted lines; unchanged cells share the new version's. */
function baseLines(c: CellVM): string[] {
  return c.baseSameAsHead ? c.headLines : c.baseLines;
}

function buildRows(c: CellVM): Row[] {
  const rows: Row[] = [];
  const unified = oneColumn(c);
  let dels: Half[] = [];
  let adds: Half[] = [];
  const flush = () => {
    if (unified) {
      dels.forEach(d => rows.push({ left: d, kind: 'del' }));
      adds.forEach(a => rows.push({ right: a, kind: 'add' }));
    } else {
      for (let i = 0; i < Math.max(dels.length, adds.length); i++) {
        rows.push({ left: dels[i], right: adds[i], kind: dels[i] && adds[i] ? 'mod' : dels[i] ? 'del' : 'add' });
      }
    }
    dels = [];
    adds = [];
  };
  for (const op of c.ops) {
    if (op.op === 'del') {
      dels.push({ side: 'LEFT', line: op.b, number: op.b + 1, html: baseLines(c)[op.b] ?? '', kind: 'del' });
    } else if (op.op === 'add') {
      adds.push({ side: 'RIGHT', line: op.h, number: op.h + 1, html: c.headLines[op.h] ?? '', kind: 'add' });
    } else {
      flush();
      rows.push({
        left: { side: 'LEFT', line: op.b, number: op.b + 1, html: baseLines(c)[op.b] ?? '', kind: 'same' },
        right: { side: 'RIGHT', line: op.h, number: op.h + 1, html: c.headLines[op.h] ?? '', kind: 'same' },
        kind: 'same',
      });
    }
  }
  flush();
  return rows;
}

interface SourceIndex {
  leftThreads: Map<number, ThreadVM[]>;
  rightThreads: Map<number, ThreadVM[]>;
  leftComposers: Map<number, Composer[]>;
  rightComposers: Map<number, Composer[]>;
  findings: Map<number, Finding[]>;
}

/** Pre-indexes a cell's source threads, composers and findings by line so rendering is linear in the line count. */
function indexSource(c: CellVM): SourceIndex {
  const push = <T>(map: Map<number, T[]>, line: number, item: T) => {
    let list = map.get(line);
    if (!list) {
      list = [];
      map.set(line, list);
    }
    list.push(item);
  };
  const idx: SourceIndex = {
    leftThreads: new Map(),
    rightThreads: new Map(),
    leftComposers: new Map(),
    rightComposers: new Map(),
    findings: new Map(),
  };
  for (const t of shown) {
    if (t.anchor.kind !== 'source') {
      continue;
    }
    const line = t.anchor.end ?? t.anchor.start;
    if (line === undefined) {
      continue;
    }
    if (t.anchor.side === 'LEFT' && t.anchor.cellId === c.baseId) {
      push(idx.leftThreads, line, t);
    } else if (t.anchor.side === 'RIGHT' && t.anchor.cellId === c.headId) {
      push(idx.rightThreads, line, t);
    }
  }
  for (const x of composers.values()) {
    if (x.anchor.kind !== 'source') {
      continue;
    }
    const line = x.anchor.end ?? x.anchor.start;
    if (line === undefined) {
      continue;
    }
    if (x.anchor.side === 'LEFT' && x.anchor.cellId === c.baseId) {
      push(idx.leftComposers, line, x);
    } else if (x.anchor.side === 'RIGHT' && x.anchor.cellId === c.headId) {
      push(idx.rightComposers, line, x);
    }
  }
  for (const f of findingsOf(c)) {
    if (f.kind === 'source' && f.line !== undefined) {
      push(idx.findings, f.line, f);
    }
  }
  return idx;
}

const EMPTY_THREADS: ThreadVM[] = [];
const EMPTY_COMPOSERS: Composer[] = [];
const EMPTY_FINDINGS: Finding[] = [];

function sourceThreads(idx: SourceIndex, half: Half | undefined): ThreadVM[] {
  if (!half) {
    return EMPTY_THREADS;
  }
  return (half.side === 'LEFT' ? idx.leftThreads : idx.rightThreads).get(half.line) ?? EMPTY_THREADS;
}

function sourceComposers(idx: SourceIndex, half: Half | undefined): Composer[] {
  if (!half) {
    return EMPTY_COMPOSERS;
  }
  return (half.side === 'LEFT' ? idx.leftComposers : idx.rightComposers).get(half.line) ?? EMPTY_COMPOSERS;
}

function renderSource(c: CellVM): HTMLElement {
  const unified = oneColumn(c);
  const rows = buildRows(c);
  const body = h('div', { class: `source ${unified ? 'unified' : 'split'}` });
  if (!rows.length) {
    body.append(h('div', { class: 'empty-cell', text: 'empty cell' }));
    return body;
  }
  const idx = indexSource(c);
  const hasAnchor = (r: Row) =>
    sourceThreads(idx, r.left).length + sourceThreads(idx, r.right).length + sourceComposers(idx, r.left).length + sourceComposers(idx, r.right).length > 0
    || (!!r.right && idx.findings.has(r.right.line))
    || isSpotRow(c, r);
  // Removed code is rarely what a review is about: show its start and fold the rest.
  const removedKey = `${c.key}:removed`;
  if (c.status === 'removed' && rows.length > 12 && !ui.expanded[removedKey] && !rows.some(hasAnchor)) {
    rows.slice(0, 6).forEach(r => appendRow(body, c, r, idx, unified));
    const more = rows.length - 6;
    body.append(h('div', { class: 'fold-lines', role: 'button', tabindex: '0', onclick: () => { ui.expanded[removedKey] = true; persist(); render(); } },
      icon('unfold'), `${more} more removed line${more === 1 ? '' : 's'}`));
    return body;
  }
  // Fold long unchanged runs, keeping three lines of context. An unchanged cell shown in
  // "Changes" mode only because it has a comment folds down to the lines around the comment; one
  // the reviewer expanded on purpose shows in full.
  const foldable = c.status !== 'unchanged' || (!ui.showAll && cellHasThreads(c));
  let i = 0;
  while (i < rows.length) {
    if (foldable && rows[i].kind === 'same') {
      let j = i;
      while (j < rows.length && rows[j].kind === 'same' && !hasAnchor(rows[j])) {
        j++;
      }
      const ctxBefore = i === 0 ? 0 : 3;
      const ctxAfter = j === rows.length ? 0 : 3;
      const hidden = j - i - ctxBefore - ctxAfter;
      const key = `${c.key}:${i}`;
      if (hidden >= 4 && !ui.expanded[key]) {
        for (let k = i; k < i + ctxBefore; k++) {
          appendRow(body, c, rows[k], idx, unified);
        }
        body.append(h('div', { class: 'fold-lines', role: 'button', tabindex: '0', onclick: () => { ui.expanded[key] = true; persist(); render(); } },
          icon('unfold'), `${hidden} unchanged line${hidden === 1 ? '' : 's'}`));
        for (let k = j - ctxAfter; k < j; k++) {
          appendRow(body, c, rows[k], idx, unified);
        }
        i = j;
        continue;
      }
      for (let k = i; k < Math.max(j, i + 1); k++) {
        appendRow(body, c, rows[k], idx, unified);
      }
      i = Math.max(j, i + 1);
      continue;
    }
    appendRow(body, c, rows[i], idx, unified);
    i++;
  }
  return body;
}

function appendRow(body: HTMLElement, c: CellVM, r: Row, idx: SourceIndex, unified: boolean): void {
  if (unified) {
    // In one column, unchanged lines take comments on the new version.
    const half = r.kind === 'del' ? r.left! : r.right!;
    const old = r.kind === 'add' ? undefined : r.left?.number;
    const row = h('div', { class: `row ${r.kind}` },
      h('span', { class: 'ln', text: old ?? '' }),
      h('span', { class: 'ln', text: r.kind === 'del' ? '' : r.right?.number ?? '' }),
      halfCells(c, half, false, idx));
    body.append(row);
    const ts = r.kind === 'same' ? [...sourceThreads(idx, half), ...sourceThreads(idx, r.left)] : sourceThreads(idx, half);
    const cs = sourceComposers(idx, half);
    if (ts.length || cs.length) {
      body.append(h('div', { class: 'thread-row' }, h('div', { class: 'thread-col full' }, ...ts.map(renderThread), ...cs.map(renderComposer))));
    }
    return;
  }
  const row = h('div', { class: `row ${r.kind}` },
    r.left ? h('span', { class: 'ln', text: r.left.number }) : h('span', { class: 'ln blank' }),
    r.left ? halfCells(c, r.left, true, idx) : h('div', { class: 'code blank' }),
    r.right ? h('span', { class: 'ln', text: r.right.number }) : h('span', { class: 'ln blank' }),
    r.right ? halfCells(c, r.right, true, idx) : h('div', { class: 'code blank' }));
  body.append(row);
  const left = [...sourceThreads(idx, r.left).map(renderThread), ...sourceComposers(idx, r.left).map(renderComposer)];
  const right = [...sourceThreads(idx, r.right).map(renderThread), ...sourceComposers(idx, r.right).map(renderComposer)];
  if (left.length || right.length) {
    body.append(h('div', { class: 'thread-row' }, h('div', { class: 'thread-col' }, ...left), h('div', { class: 'thread-col' }, ...right)));
  }
}

function halfCells(c: CellVM, half: Half, split: boolean, idx: SourceIndex): HTMLElement {
  const cellId = half.side === 'LEFT' ? c.baseId : c.headId;
  const lineFindings = half.side === 'RIGHT' ? idx.findings.get(half.line) ?? EMPTY_FINDINGS : EMPTY_FINDINGS;
  const marked = lineFindings.length ? ` has-finding ${lineFindings.some(f => f.severity === 'high') ? 'high' : 'low'}` : '';
  const code = h('div', { class: `code ${half.kind}${split ? ` side-${half.side}` : ''}${marked}`, data: { side: half.side, line: half.line, cell: cellId } });
  if (lineFindings.length) {
    code.title = lineFindings.map(f => f.title).join('\n');
  }
  if (!commentable(half.side)) {
    code.append(h('span', { class: 'text', html: half.html || '&#8203;' }));
    return code;
  }
  const add = h('button', {
    type: 'button',
    class: 'add-comment',
    title: 'Comment on this line (drag to select several)',
    'aria-label': 'Add comment',
  }, '+');
  add.addEventListener('mousedown', e => startLineSelection(e, cellId!, half));
  code.append(add, h('span', { class: 'text', html: half.html || '&#8203;' }));
  return code;
}

// Dragging the "+" across lines selects a range, like on GitHub.
let selection: { cellId: string; side: Side; from: number; to: number } | undefined;

function startLineSelection(e: MouseEvent, cellId: string, half: Half): void {
  e.preventDefault();
  selection = { cellId, side: half.side, from: half.line, to: half.line };
  highlightSelection();
  const move = (ev: MouseEvent) => {
    const el = (ev.target as HTMLElement).closest<HTMLElement>('.code[data-line]');
    if (el && selection && el.dataset.cell === selection.cellId && el.dataset.side === selection.side) {
      selection.to = Number(el.dataset.line);
      highlightSelection();
    }
  };
  const up = () => {
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    if (selection) {
      const { cellId: id, side, from, to } = selection;
      selection = undefined;
      highlightSelection();
      openComposer({ side, cellId: id, kind: 'source', start: Math.min(from, to), end: Math.max(from, to) });
    }
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
}

function highlightSelection(): void {
  for (const el of app.querySelectorAll<HTMLElement>('.code.selected')) {
    el.classList.remove('selected');
  }
  if (!selection) {
    return;
  }
  const lo = Math.min(selection.from, selection.to);
  const hi = Math.max(selection.from, selection.to);
  for (const el of app.querySelectorAll<HTMLElement>(`.code[data-cell="${CSS.escape(selection.cellId)}"][data-side="${selection.side}"]`)) {
    const n = Number(el.dataset.line);
    if (n >= lo && n <= hi) {
      el.classList.add('selected');
    }
  }
}

// Rendered markdown ----------------------------------------------------------------------------

function renderMarkdown(c: CellVM): HTMLElement {
  const sides: { side: Side; html: string; cellId: string }[] = [];
  const both = c.baseHtml !== undefined && c.headHtml !== undefined && c.sourceChanged;
  if (c.baseHtml !== undefined && (both ? layout() === 'split' : c.headHtml === undefined)) {
    sides.push({ side: 'LEFT', html: c.baseHtml, cellId: c.baseId! });
  }
  if (c.headHtml !== undefined) {
    sides.push({ side: 'RIGHT', html: c.headHtml, cellId: c.headId! });
  }
  const wrap = h('div', { class: `rendered${sides.length === 2 ? ' two' : ''}` });
  const cols: HTMLElement[] = [];
  for (const s of sides) {
    const col = h('div', { class: `md-col side-${s.side} ${c.status}`, html: s.html });
    if (sides.length === 2) {
      col.prepend(h('div', { class: 'col-label', text: sideLabel(s.side) }));
    }
    decorateBlocks(col, c, s.side, s.cellId);
    wrap.append(col);
    cols.push(col);
  }
  if (!sides.length || !c.headHtml && !c.baseHtml) {
    wrap.append(h('div', { class: 'empty-cell', text: 'empty cell' }));
  }
  if (cols.length === 2 && c.mdPairs) {
    alignColumns(wrap, cols[0], cols[1], c.mdPairs);
  }
  return wrap;
}

/** A column's heading: Before and After, or on a local diff the names of its versions ("HEAD", "Working tree"). */
function sideLabel(side: Side): string {
  return model?.local ? model.local[side === 'LEFT' ? 'base' : 'head'] : side === 'LEFT' ? 'Before' : 'After';
}

// Side-by-side Markdown: blocks that are in both versions start level ------------------------

/** The gaps of a pair of columns: one before each anchor block on each side, and one at the end. */
interface AlignGap {
  base: HTMLElement | undefined;
  head: HTMLElement | undefined;
  baseGap: HTMLElement;
  headGap: HTMLElement;
}

const alignedPairs = new Map<HTMLElement, { base: HTMLElement; head: HTMLElement; gaps: AlignGap[] }>();
const alignDue = new Set<HTMLElement>();
let alignFrame = 0;
// A column grows when a thread opens, an image loads or the page gets narrower: line up its pair
// again, in the next frame, so the observer doesn't see its own changes in the same one.
const alignObserver = new ResizeObserver(entries => {
  for (const e of entries) {
    const wrap = e.target.parentElement;
    if (wrap) {
      alignDue.add(wrap);
    }
  }
  cancelAnimationFrame(alignFrame);
  alignFrame = requestAnimationFrame(realignDue);
});

/**
 * Puts a gap before each block of the two columns that matches a block of the other column, and
 * one at the end of each column. Their heights are set once the columns are laid out (`realign`).
 * A gap opposite blocks that only one version has is hatched.
 */
function alignColumns(wrap: HTMLElement, base: HTMLElement, head: HTMLElement, pairs: [number, number][]): void {
  const blocksA = alignBlocks(base);
  const blocksB = alignBlocks(head);
  const gap = (side: 'add' | 'del', filled: boolean) => h('div', { class: `md-gap${filled ? ` fill-${side}` : ''}`, 'aria-hidden': 'true' });
  const gaps = alignAnchors(pairs, blocksA.map(b => b.info), blocksB.map(b => b.info)).map(a => {
    const g: AlignGap = { base: blocksA[a.base]?.el, head: blocksB[a.head]?.el, baseGap: gap('add', a.headExtra), headGap: gap('del', a.baseExtra) };
    g.base ? g.base.before(g.baseGap) : base.append(g.baseGap);
    g.head ? g.head.before(g.headGap) : head.append(g.headGap);
    return g;
  });
  wrap.classList.add('aligned');
  alignedPairs.set(wrap, { base, head, gaps });
  alignObserver.observe(base);
  alignObserver.observe(head);
}

/** The blocks of a column that can be put level, in document order, looked into as for comments. */
function alignBlocks(parent: HTMLElement, parentIndex = -1, out: { el: HTMLElement; info: AlignBlock }[] = []): { el: HTMLElement; info: AlignBlock }[] {
  for (const el of parent.children) {
    if (!(el instanceof HTMLElement) || el.matches('.col-label, .md-gap')) {
      continue;
    }
    // A code block has source lines on its lines only: its own lines take in the fences too.
    const own = el.dataset.src?.split('-').map(Number);
    const lines = el.tagName === 'PRE' && !own ? blockRange(el) : undefined;
    const src = own ?? (lines && [lines[0] - 1, lines[1] + 1]);
    let index = parentIndex;
    if (src?.length === 2) {
      index = out.length;
      out.push({ el, info: { start: src[0], end: src[1], parent: parentIndex } });
    }
    if (el.matches('ul, ol, li, blockquote, .qdiv')) {
      alignBlocks(el, index, out);
    }
  }
  return out;
}

function realignDue(): void {
  let did = false;
  for (const [wrap, pair] of alignedPairs) {
    if (!wrap.isConnected) {
      alignedPairs.delete(wrap);
      alignObserver.unobserve(pair.base);
      alignObserver.unobserve(pair.head);
    } else if (alignDue.has(wrap)) {
      realign(pair.base, pair.head, pair.gaps);
      did = true;
    }
  }
  alignDue.clear();
  if (did) {
    cachedLineMarks = undefined;
  }
}

/**
 * Sets the gaps' heights, from the top: each anchor block starts as low as its partner. All block
 * tops are read in one pass and all gap heights written in one pass (at most 4 passes for
 * margin-collapse corrections) instead of forcing a full layout per gap. When the columns are
 * stacked (a narrow page) there are no gaps.
 */
function realign(base: HTMLElement, head: HTMLElement, gaps: AlignGap[]): void {
  const n = gaps.length;
  const bh = new Float64Array(n);
  const hh = new Float64Array(n);
  for (const g of gaps) {
    g.baseGap.style.height = g.headGap.style.height = '0px';
  }
  if (base.offsetWidth === 0 || Math.abs(base.getBoundingClientRect().top - head.getBoundingClientRect().top) > 1) {
    return;
  }
  // The end of a column is the bottom of its last gap.
  const baseTops = new Float64Array(n);
  const headTops = new Float64Array(n);
  const prevB = new Float64Array(n);
  const prevH = new Float64Array(n);
  for (let pass = 0; pass < 4; pass++) {
    for (let i = 0; i < n; i++) {
      const g = gaps[i];
      baseTops[i] = g.base ? g.base.getBoundingClientRect().top : g.baseGap.getBoundingClientRect().bottom;
      headTops[i] = g.head ? g.head.getBoundingClientRect().top : g.headGap.getBoundingClientRect().bottom;
    }
    if (!alignPass(baseTops, headTops, bh, hh)) {
      break;
    }
    for (let i = 0; i < n; i++) {
      if (bh[i] !== prevB[i]) {
        gaps[i].baseGap.style.height = `${bh[i]}px`;
        prevB[i] = bh[i];
      }
      if (hh[i] !== prevH[i]) {
        gaps[i].headGap.style.height = `${hh[i]}px`;
        prevH[i] = hh[i];
      }
    }
  }
  // A thin gap is from the blocks' heights, not from blocks of one version: it isn't hatched.
  for (let i = 0; i < n; i++) {
    gaps[i].baseGap.classList.toggle('thin', bh[i] < 12);
    gaps[i].headGap.classList.toggle('thin', hh[i] < 12);
  }
}

function blockRange(el: HTMLElement): [number, number] | undefined {
  const own = el.dataset.src ?? el.querySelector<HTMLElement>('[data-src]')?.dataset.src;
  if (!own) {
    return undefined;
  }
  const ranges = [el, ...el.querySelectorAll<HTMLElement>('[data-src]')]
    .map(x => x.dataset.src)
    .filter((x): x is string => !!x)
    .map(x => x.split('-').map(Number) as [number, number]);
  return [Math.min(...ranges.map(r => r[0])), Math.max(...ranges.map(r => r[1]))];
}

/**
 * A block of a rendered column that gets a comment button: `item` is the list item whose own text
 * `el` holds, `row` a table row, and `code` says `el` is a line of the code block `code.block`.
 */
interface CommentBlock {
  el: HTMLElement;
  item?: HTMLElement;
  row?: HTMLTableRowElement;
  code?: { block: HTMLElement; first?: number; last?: number };
}

/**
 * The blocks of a rendered column that each get a comment button. Lists, quotes, tables and code
 * blocks are looked into, so every list item, quoted paragraph, table row and code line can be
 * commented on by itself.
 */
function commentBlocks(parent: Element): CommentBlock[] {
  const out: CommentBlock[] = [];
  for (const el of [...parent.children]) {
    if (!(el instanceof HTMLElement) || el.classList.contains('col-label')) {
      continue;
    }
    const lines = el.matches('pre, .qcell') ? [...el.querySelectorAll<HTMLElement>('pre .code-line[data-src]')] : [];
    if (lines.length) {
      // A code block is looked into like a table: every line is a block. The first and last lines
      // also take the threads on the fences, such as those made on the block before it had lines.
      const whole = blockRange(el)!;
      lines.forEach((line, i) => out.push({ el: line, code: { block: el, first: i === 0 ? whole[0] : undefined, last: i === lines.length - 1 ? whole[1] : undefined } }));
    } else if (el.matches('ul, ol, blockquote, .qdiv')) {
      // A Quarto div (a callout, say) is looked into like a quote: its paragraphs are the blocks.
      out.push(...commentBlocks(el));
    } else if (el.tagName === 'TABLE') {
      // A table is looked into like a list: every row is a block, as it is one line of the source.
      for (const row of el.querySelectorAll<HTMLTableRowElement>(':scope > thead > tr, :scope > tbody > tr, :scope > tr')) {
        if (blockRange(row)) {
          out.push({ el: row, row });
        }
      }
    } else if (el.tagName === 'LI') {
      // Items of a loose list hold their text in paragraphs, which are blocks of their own. In a
      // tight list the item's text is wrapped, so its button, change bar and threads stay beside
      // the text and not beside its nested list.
      if (![...el.children].some(x => x.tagName === 'P')) {
        const nested = [...el.childNodes].findIndex(x => x instanceof HTMLElement && blockRange(x));
        const own = [...el.childNodes].slice(0, nested < 0 ? undefined : nested);
        if (own.some(x => x.textContent?.trim())) {
          const text = h('div', { class: 'li-text' }, ...own);
          el.prepend(text);
          out.push({ el: text, item: el });
        }
      }
      out.push(...commentBlocks(el));
    } else if (blockRange(el)) {
      out.push({ el });
    }
  }
  return out;
}

/**
 * A row of a rendered table: a comment button beside it, a bar in the margin when a cell changed,
 * and the threads on its line in a full-width row right below it. The line under the header (the
 * `---` row) belongs to the header, so a thread made on it elsewhere still lands in the table.
 */
function decorateRow(row: HTMLTableRowElement, range: [number, number], side: Side, cellId: string, items: (ThreadVM | Composer)[], placed: Set<ThreadVM | Composer>): void {
  row.classList.add('md-row');
  if (row.querySelector('.md-changed, .md-added, .md-removed')) {
    row.classList.add(side === 'LEFT' ? 'changed-del' : 'changed-add');
  }
  const first = row.cells[0];
  if (commentable(side) && first) {
    row.classList.add('can-comment');
    first.prepend(button('+', () => openComposer({ side, cellId, kind: 'source', start: range[0], end: range[1] }), {
      class: 'add-comment block',
      title: 'Comment on this row',
      'aria-label': 'Add comment on this row',
    }));
  }
  const last = range[1] + (row.parentElement?.tagName === 'THEAD' ? 1 : 0);
  const here = items.filter(x => {
    const line = x.anchor.end ?? x.anchor.start ?? -1;
    return line >= range[0] && line <= last && !placed.has(x);
  });
  if (here.length) {
    here.forEach(x => placed.add(x));
    const cols = [...(row.parentElement?.parentElement as HTMLTableElement | null)?.rows[0]?.cells ?? row.cells].reduce((n, c) => n + c.colSpan, 0);
    row.after(h('tr', { class: 'md-row-threads' }, h('td', { colspan: cols },
      h('div', { class: 'md-threads' }, ...here.map(x => ('comments' in x ? renderThread(x) : renderComposer(x)))))));
  }
}

/**
 * A line of a rendered code block: a comment button beside it, a bar when the line changed, and the
 * threads on its line right below it, inside the block. The block as a whole keeps the change bar
 * and tint of a changed block, without a button of its own.
 */
function decorateCodeLine(line: HTMLElement, range: [number, number], code: NonNullable<CommentBlock['code']>, side: Side, cellId: string, items: (ThreadVM | Composer)[], placed: Set<ThreadVM | Composer>): void {
  line.classList.add('md-line');
  line.closest('pre')?.classList.add('md-lines');
  const block = code.block;
  if (!block.classList.contains('md-block')) {
    block.classList.add('md-block');
    if (block.matches('.md-changed, .md-added, .md-removed') || block.querySelector('.md-changed, .md-added, .md-removed')) {
      block.classList.add(side === 'LEFT' ? 'changed-del' : 'changed-add');
    }
  }
  if (line.matches('.line-ins, .line-del')) {
    line.classList.add(side === 'LEFT' ? 'changed-del' : 'changed-add');
  }
  if (commentable(side)) {
    line.classList.add('can-comment');
    line.prepend(button('+', () => openComposer({ side, cellId, kind: 'source', start: range[0], end: range[1] }), {
      class: 'add-comment block',
      title: 'Comment on this line',
      'aria-label': 'Add comment on this line',
    }));
  }
  const from = code.first ?? range[0];
  const to = code.last ?? range[1];
  const here = items.filter(x => {
    const n = x.anchor.end ?? x.anchor.start ?? -1;
    return n >= from && n <= to && !placed.has(x);
  });
  if (here.length) {
    here.forEach(x => placed.add(x));
    line.after(h('div', { class: 'md-threads md-line-threads' }, ...here.map(x => ('comments' in x ? renderThread(x) : renderComposer(x)))));
  }
}

function decorateBlocks(col: HTMLElement, c: CellVM, side: Side, cellId: string): void {
  const placed = new Set<ThreadVM | Composer>();
  const items = [
    ...shown.filter(t => t.anchor.kind === 'source' && t.anchor.side === side && t.anchor.cellId === cellId),
    ...[...composers.values()].filter(x => x.anchor.kind === 'source' && x.anchor.side === side && x.anchor.cellId === cellId),
  ];
  for (const { el: block, item, row, code } of commentBlocks(col)) {
    // A list item's own lines are its text, without its nested list (see render.ts).
    const range = item ? item.dataset.src?.split('-').map(Number) as [number, number] | undefined : blockRange(block);
    if (!range) {
      continue;
    }
    if (row) {
      decorateRow(row, range, side, cellId, items, placed);
      continue;
    }
    if (code) {
      decorateCodeLine(block, range, code, side, cellId, items, placed);
      continue;
    }
    block.classList.add('md-block');
    // The extension marks changed words and paragraphs; a bar in the margin points them out. A
    // list item is marked itself when its own text changed.
    const marks = '.md-changed, .md-added, .md-removed';
    if (item ? item.matches(marks) : block.matches(marks) || block.querySelector(marks)) {
      block.classList.add(side === 'LEFT' ? 'changed-del' : 'changed-add');
    }
    if (commentable(side)) {
      block.prepend(button('+', () => openComposer({ side, cellId, kind: 'source', start: range[0], end: range[1] }), {
        class: 'add-comment block',
        title: item ? 'Comment on this list item' : 'Comment on this paragraph',
        'aria-label': 'Add comment',
      }));
    }
    const here = items.filter(x => {
      const line = x.anchor.end ?? x.anchor.start ?? -1;
      return line >= range[0] && line <= range[1] && !placed.has(x);
    });
    if (here.length) {
      here.forEach(x => placed.add(x));
      block.after(h('div', { class: 'md-threads' }, ...here.map(x => ('comments' in x ? renderThread(x) : renderComposer(x)))));
    }
  }
  const rest = items.filter(x => !placed.has(x));
  if (rest.length) {
    col.append(h('div', { class: 'md-threads' }, ...rest.map(x => ('comments' in x ? renderThread(x) : renderComposer(x)))));
  }
  // Code a Quarto document doesn't show is folded; one opened or closed by hand stays so when the
  // page is drawn again, and one with threads on its lines starts open.
  for (const d of col.querySelectorAll<HTMLDetailsElement>('details.qcode')) {
    const key = `qcode:${c.key}:${side}:${d.querySelector<HTMLElement>('[data-src]')?.dataset.src ?? ''}`;
    if (key in ui.expanded) {
      d.open = ui.expanded[key];
    } else if (d.querySelector('.md-threads')) {
      // A thread on a line of folded code is not hidden until it is closed by hand.
      d.open = true;
    }
    d.addEventListener('toggle', () => {
      ui.expanded[key] = d.open;
      persist();
    });
  }
}

// Outputs --------------------------------------------------------------------------------------

function renderOutputs(c: CellVM): HTMLElement | undefined {
  if (!c.baseOutputs.length && !c.headOutputs.length) {
    return undefined;
  }
  const wrap = h('div', { class: 'outputs' });
  const changed = c.outputsChanged && c.status !== 'added' && c.status !== 'removed';
  if (!changed) {
    const side: Side = c.headId ? 'RIGHT' : 'LEFT';
    const list = side === 'RIGHT' ? c.headOutputs : c.baseOutputs;
    wrap.append(h('div', { class: 'outputs-col' }, ...list.map(o => renderOutput(c, side, o))));
    return wrap;
  }
  // Changed plots get a comparison of their own; the other outputs stay before and after.
  const pairs = pairImages(c.baseOutputs, c.headOutputs);
  const paired = new Set(pairs.flatMap(p => [p.base, p.head]));
  const baseRest = c.baseOutputs.filter(o => !paired.has(o));
  const headRest = c.headOutputs.filter(o => !paired.has(o));
  if (!pairs.length || baseRest.length || headRest.length) {
    wrap.append(h('div', { class: `output-cols ${layout() === 'split' ? 'two' : 'stacked'}` },
      h('div', { class: 'outputs-col before' }, h('div', { class: 'col-label', text: 'Before' }), ...(baseRest.length ? baseRest.map(o => renderOutput(c, 'LEFT', o)) : [h('div', { class: 'none', text: 'no output' })])),
      h('div', { class: 'outputs-col after' }, h('div', { class: 'col-label', text: 'After' }), ...(headRest.length ? headRest.map(o => renderOutput(c, 'RIGHT', o)) : [h('div', { class: 'none', text: 'no output' })]))));
  }
  for (const pair of pairs) {
    wrap.append(renderImageCompare(c, pair));
  }
  return wrap;
}

// Changed plots ---------------------------------------------------------------------------------

type ImageMode = 'side' | 'swipe' | 'onion' | 'diff';

const IMAGE_MODES: [ImageMode, string, string][] = [
  ['side', 'Side by side', 'The old and the new plot next to each other'],
  ['swipe', 'Swipe', 'The new plot over the old one; drag across to swipe between them'],
  ['onion', 'Onion skin', 'Fade from the old plot to the new one'],
  ['diff', 'Difference', 'The pixels that changed, in magenta, over a faded copy of the new plot'],
];

/** Swipe and fade positions (0 = old, 100 = new) by pair, kept while the page redraws. */
const sliders = new Map<string, number>();
/** Pixel comparisons by pair: worked out once, in the page, from the two images. */
const pixelDiffs = new Map<string, { url: string; percent: number; box?: string; note?: string } | { error: string } | 'pending'>();

function renderImageCompare(c: CellVM, { base, head }: ImagePair): HTMLElement {
  const key = `${base.hash}:${head.hash}`;
  const mode = ui.imageMode ?? 'side';
  const ends = (side: Side, o: OutputVM) => {
    const cellId = (side === 'LEFT' ? c.baseId : c.headId)!;
    return h('span', { class: `compare-end ${side === 'LEFT' ? 'before' : 'after'}` },
      h('span', { class: 'col-label', text: side === 'LEFT' ? 'Before' : 'After' }),
      h('span', { class: 'output-label', text: o.label }),
      outputCommentable(side) && button(icon('comment'), () => openComposer({ side, cellId, kind: 'output', outputIndex: o.index }), {
        class: 'icon-btn',
        title: `Comment on the ${side === 'LEFT' ? 'old' : 'new'} plot`,
      }));
  };
  const modes = h('div', { class: 'segmented small' }, ...IMAGE_MODES.map(([m, label, title]) =>
    button(label, () => { ui.imageMode = m; persist(); render(); }, { class: mode === m ? 'on' : '', title, 'aria-pressed': mode === m ? 'true' : 'false' })));
  const pos = sliders.get(key) ?? 50;
  const slide = (apply: (v: number) => void) => (e: Event) => {
    const v = Number((e.target as HTMLInputElement).value);
    sliders.set(key, v);
    apply(v);
  };
  let body: HTMLElement;
  if (mode === 'swipe') {
    const before = h('img', { class: 'before', src: base.imageSrc, alt: base.label, style: `clip-path: inset(0 ${100 - pos}% 0 0)` });
    const handle = h('div', { class: 'swipe-handle', style: `left: ${pos}%` });
    body = h('div', { class: 'compare-stage swipe' },
      h('img', { class: 'after', src: head.imageSrc, alt: head.label }),
      before,
      handle,
      h('input', {
        type: 'range', min: 0, max: 100, value: pos, class: 'swipe-range', 'aria-label': 'Swipe between the old plot (left) and the new one (right)',
        oninput: slide(v => { before.style.clipPath = `inset(0 ${100 - v}% 0 0)`; handle.style.left = `${v}%`; }),
      }));
  } else if (mode === 'onion') {
    const before = h('img', { class: 'before', src: base.imageSrc, alt: base.label, style: `opacity: ${1 - pos / 100}` });
    body = h('div', { class: 'compare-onion' },
      h('div', { class: 'compare-stage' }, h('img', { class: 'after', src: head.imageSrc, alt: head.label }), before),
      h('label', { class: 'onion-slider' }, 'Before',
        h('input', { type: 'range', min: 0, max: 100, value: pos, 'aria-label': 'Fade from the old plot to the new one', oninput: slide(v => (before.style.opacity = String(1 - v / 100))) }),
        'After'));
  } else if (mode === 'diff') {
    const d = pixelDiffs.get(key);
    if (!d) {
      comparePixels(key, base.imageSrc!, head.imageSrc!);
    }
    body = !d || d === 'pending'
      ? h('div', { class: 'compare-wait', text: 'Comparing pixels…' })
      : 'error' in d
        ? h('div', { class: 'none', text: d.error })
        : h('figure', { class: 'compare-diff' },
          h('img', { src: d.url, alt: 'Changed pixels' }),
          h('figcaption', {}, d.percent === 0 ? 'No visible difference' : `${d.percent < 0.1 ? '<0.1' : d.percent.toFixed(1)}% of pixels changed`, d.box ? ` · in ${d.box}` : '', d.note ? ` · ${d.note}` : ''));
  } else {
    body = h('div', { class: 'compare-side-by-side' },
      h('img', { src: base.imageSrc, alt: base.label }),
      h('img', { src: head.imageSrc, alt: head.label }));
  }
  const on = (t: { anchor: Anchor }) => t.anchor.kind === 'output'
    && ((t.anchor.side === 'LEFT' && t.anchor.cellId === c.baseId && t.anchor.outputIndex === base.index)
      || (t.anchor.side === 'RIGHT' && t.anchor.cellId === c.headId && t.anchor.outputIndex === head.index));
  return h('div', { class: `image-compare ${mode}` },
    h('div', { class: 'compare-head' }, ends('LEFT', base), modes, ends('RIGHT', head)),
    h('div', { class: 'compare-body' }, body),
    ...shown.filter(on).map(renderThread),
    ...[...composers.values()].filter(on).map(renderComposer));
}

/** Draws both plots at the new one's size and marks the pixels that differ, then redraws the page. */
function comparePixels(key: string, beforeSrc: string, afterSrc: string): void {
  pixelDiffs.set(key, 'pending');
  const load = (src: string) => new Promise<HTMLImageElement>((ok, fail) => {
    const img = new Image();
    img.onload = () => ok(img);
    img.onerror = () => fail(new Error('could not load the image'));
    img.src = src;
  });
  Promise.all([load(beforeSrc), load(afterSrc)]).then(([before, after]) => {
    const w = after.naturalWidth || 300;
    const hgt = after.naturalHeight || 150;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = hgt;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const pixelsOf = (img: HTMLImageElement) => {
      ctx.clearRect(0, 0, w, hgt);
      ctx.drawImage(img, 0, 0, w, hgt);
      return ctx.getImageData(0, 0, w, hgt).data;
    };
    const a = pixelsOf(before);
    const b = pixelsOf(after);
    const diff = diffPixels(a, b, w, hgt);
    ctx.putImageData(new ImageData(diff.pixels, w, hgt), 0, 0);
    if (diff.box) {
      ctx.strokeStyle = 'rgba(255, 0, 170, 0.9)';
      ctx.lineWidth = 2;
      ctx.strokeRect(diff.box.x - 3, diff.box.y - 3, diff.box.w + 6, diff.box.h + 6);
    }
    const sameSize = before.naturalWidth === after.naturalWidth && before.naturalHeight === after.naturalHeight;
    pixelDiffs.set(key, {
      url: canvas.toDataURL('image/png'),
      percent: (diff.changed / (w * hgt)) * 100,
      ...(diff.box ? { box: `${diff.box.w}×${diff.box.h} px at (${diff.box.x}, ${diff.box.y})` } : {}),
      ...(sameSize ? {} : { note: `the old plot was ${before.naturalWidth}×${before.naturalHeight}, stretched to ${w}×${hgt}` }),
    });
  }).catch((e: unknown) => {
    pixelDiffs.set(key, { error: `Can't compare these images: ${e instanceof Error ? e.message : String(e)}` });
  }).finally(() => render());
}

function renderOutput(c: CellVM, side: Side, o: OutputVM): HTMLElement {
  const cellId = (side === 'LEFT' ? c.baseId : c.headId)!;
  const anchor: Anchor = { side, cellId, kind: 'output', outputIndex: o.index };
  let content: HTMLElement;
  if (o.imageSrc) {
    content = h('img', { src: o.imageSrc, alt: o.label, loading: 'lazy' });
  } else if (o.html) {
    content = h('div', { class: 'html-output', html: o.html });
  } else if (o.text !== undefined) {
    content = h('pre', { class: o.kind === 'error' ? 'error' : '', text: o.text });
  } else {
    content = h('div', { class: 'none', text: o.label });
  }
  const ts = shown.filter(t => t.anchor.kind === 'output' && t.anchor.side === side && t.anchor.cellId === cellId && t.anchor.outputIndex === o.index);
  const cs = [...composers.values()].filter(x => x.anchor.kind === 'output' && x.anchor.side === side && x.anchor.cellId === cellId && x.anchor.outputIndex === o.index);
  const outFindings = side === 'RIGHT' ? findingsOf(c).filter(f => f.kind === 'output' && f.outputIndex === o.index) : [];
  return h('div', { class: `output ${o.kind}` },
    h('div', { class: 'output-head' },
      h('span', { text: o.label }),
      ...outFindings.map(f => h('span', { class: `finding-badge ${f.severity}`, title: f.detail }, findingIcon(f), f.title)),
      h('span', { class: 'spacer' }),
      outputCommentable(side) && button(icon('comment'), () => openComposer(anchor), { class: 'icon-btn', title: 'Comment on this output' })),
    h('div', { class: 'output-body' }, content),
    ...ts.map(renderThread),
    ...cs.map(renderComposer));
}

// Threads and composers ------------------------------------------------------------------------

function renderThread(t: ThreadVM): HTMLElement {
  const open = ui.threadOpen[t.id] ?? !t.resolved;
  const el = h('div', { class: `thread${t.resolved ? ' resolved' : ''}${t.draft ? ' draft' : ''}${open ? '' : ' closed'}`, data: { thread: t.id } });
  el.append(h('div', { class: 'thread-head', role: 'button', tabindex: '0', onclick: () => { ui.threadOpen[t.id] = !open; persist(); render(); } },
    icon(open ? 'chevron-down' : 'chevron-right'),
    icon(t.draft ? 'edit' : 'comment'),
    h('span', { class: 'label', text: t.label }),
    t.resolved && h('span', { class: 'pill', text: 'resolved' }),
    t.outdated && h('span', { class: 'pill', text: 'outdated' }),
    !open && h('span', { class: 'preview', text: `${t.comments[0]?.author ?? ''}: ${stripTags(t.comments[0]?.html ?? '')}` })));
  if (!open) {
    return el;
  }
  for (const c of t.comments) {
    el.append(renderComment(c));
  }
  if (t.canReply) {
    el.append(renderReply(t));
  }
  if (t.canResolve || t.canUnresolve) {
    const busy = resolving.has(t.id);
    el.append(h('div', { class: 'thread-actions' },
      button(
        [icon(t.canResolve ? 'check' : 'issue-reopened'), busy ? (t.canResolve ? 'Resolving…' : 'Unresolving…') : t.canResolve ? 'Resolve conversation' : 'Unresolve conversation'],
        () => {
          resolving.add(t.id);
          post({ type: 'resolve', threadId: t.id, resolved: t.canResolve });
          render();
        },
        { class: 'ghost', disabled: busy, title: t.canResolve ? 'Mark this thread resolved on GitHub' : 'Open this thread again on GitHub' },
      )));
  }
  return el;
}

/** Threads being resolved or unresolved on GitHub. */
const resolving = new Set<string>();

function stripTags(html: string): string {
  const div = document.createElement('div');
  div.innerHTML = sanitize(html);
  return (div.textContent ?? '').replace(/\s+/g, ' ').slice(0, 120);
}

function renderComment(c: CommentVM): HTMLElement {
  const editing = edits.has(c.id);
  const avatar = c.avatarUrl ? h('img', { class: 'avatar', src: c.avatarUrl, alt: '' }) : h('span', { class: 'avatar me', text: c.author.slice(0, 1) });
  const meta = h('div', { class: 'meta' },
    h('b', { text: c.author }),
    c.createdAt && h('span', { class: 'time', title: new Date(c.createdAt).toLocaleString(), text: timeAgo(c.createdAt) }),
    c.pending && h('span', { class: 'pill pending', text: 'Pending' }),
    h('span', { class: 'spacer' }),
    c.reactions && !editing && reactionPicker(c, c.reactions),
    c.url && button(icon('link-external'), () => post({ type: 'openExternal', url: c.url! }), { class: 'icon-btn', title: 'View on GitHub' }),
    c.canEdit && !editing && button(icon('edit'), () => { edits.set(c.id, { text: c.text ?? '' }); focusKey = `edit:${c.id}`; render(); focus(`edit:${c.id}`); }, { class: 'icon-btn', title: 'Edit' }),
    c.canDelete && !editing && deleteButton(c));
  let body: HTMLElement;
  if (editing) {
    const edit = edits.get(c.id)!;
    const area = textarea(`edit:${c.id}`, edit.text, v => (edit.text = v), () => save(), () => cancel());
    // The editor stays open until GitHub has the new text; if saving fails, the text is still here.
    const save = () => {
      if (!edit.saving && area.value.trim()) {
        edit.saving = true;
        post({ type: 'editComment', id: c.id, text: area.value });
        render();
      }
    };
    const cancel = () => { edits.delete(c.id); render(); };
    body = h('div', { class: 'editor' }, area, h('div', { class: 'actions' },
      button('Cancel', cancel),
      button(edit.saving ? 'Saving…' : 'Save', save, { class: 'primary', disabled: !!edit.saving })));
  } else {
    body = h('div', { class: 'body markdown', html: c.html });
  }
  const given = c.reactions?.filter(r => r.count > 0) ?? [];
  return h('div', { class: 'comment' }, avatar, h('div', { class: 'content' }, meta, body,
    !editing && given.length > 0 && h('div', { class: 'reactions' },
      ...given.map(r => button([h('span', { class: 'emoji', text: REACTIONS[r.content] }), String(r.count)], () => react(c, c.reactions!, r.content), {
        class: `reaction${r.mine ? ' mine' : ''}`,
        title: `${REACTION_NAMES[r.content]}: ${r.mine ? 'click to take back your reaction' : 'click to react too'}`,
      })))));
}

/** Adds or takes back the viewer's reaction. Shown at once; GitHub's answer replaces it when the threads come back. */
function react(c: CommentVM, reactions: ReactionVM[], content: ReactionContent): void {
  reactingTo = undefined;
  const r = reactions.find(x => x.content === content);
  const add = !r?.mine;
  if (r) {
    r.mine = add;
    r.count += add ? 1 : -1;
  } else {
    reactions.push({ content, count: 1, mine: true });
  }
  post({ type: 'react', commentId: c.id, content, add });
  render();
}

/** The smiley button among the comment's icons, and the eight reactions it offers, as on github.com. */
function reactionPicker(c: CommentVM, reactions: ReactionVM[]): HTMLElement {
  return h('span', { class: 'reaction-wrap' },
    button(icon('reactions'), () => { reactingTo = reactingTo === c.id ? undefined : c.id; render(); }, {
      class: 'icon-btn',
      title: 'Add a reaction',
      'aria-expanded': reactingTo === c.id ? 'true' : 'false',
    }),
    reactingTo === c.id && h('div', { class: 'reaction-picker', role: 'menu' },
      ...(Object.keys(REACTIONS) as ReactionContent[]).map(content => button(REACTIONS[content], () => react(c, reactions, content), {
        class: reactions.some(r => r.content === content && r.mine) ? 'mine' : '',
        title: REACTION_NAMES[content],
        role: 'menuitem',
      }))));
}

function deleteButton(c: CommentVM): HTMLButtonElement {
  const btn = button(icon('trash'), () => {
    if (btn.dataset.armed) {
      post({ type: 'deleteComment', id: c.id });
    } else {
      btn.dataset.armed = '1';
      btn.classList.add('armed');
      btn.title = 'Click again to delete';
      btn.append(' Delete?');
      setTimeout(() => { delete btn.dataset.armed; btn.classList.remove('armed'); btn.lastChild?.remove(); }, 3000);
    }
  }, { class: 'icon-btn', title: c.pending ? 'Delete pending comment' : 'Delete this comment from GitHub' });
  return btn;
}

function renderReply(t: ThreadVM): HTMLElement {
  const state = replies.get(t.id);
  if (!state) {
    return h('div', { class: 'reply' }, h('div', {
      class: 'reply-stub', role: 'button', tabindex: '0', text: 'Reply…',
      onclick: () => { replies.set(t.id, { text: '' }); render(); focus(`reply:${t.id}`); },
    }));
  }
  const submit = (mode: 'review' | 'single') => {
    if (!area.value.trim() || state.saving) {
      return;
    }
    const requestId = ++requestSeq;
    replies.set(t.id, { text: area.value, saving: requestId, savingMode: mode });
    post({ type: 'reply', threadId: t.id, text: area.value, requestId, mode });
    render();
  };
  const cancel = () => { replies.delete(t.id); render(); };
  const area = textarea(`reply:${t.id}`, state.text, v => (state.text = v), () => submit('review'), cancel);
  return h('div', { class: 'reply open' }, area,
    h('div', { class: 'actions' },
      h('span', { class: 'hint', text: 'Ctrl+Enter adds it to your review' }),
      button('Cancel', cancel),
      submitButtons(state, submit, 'Add to review')));
}

/**
 * GitHub's two ways to send a comment: "Add single comment" posts it now; the primary button
 * adds it to the review, which goes out with "Submit review".
 */
function submitButtons(state: { saving?: number; savingMode?: 'review' | 'single' }, submit: (mode: 'review' | 'single') => void, reviewLabel: string): HTMLElement {
  const busy = !!state.saving;
  return h('span', { class: 'submit-buttons' },
    button(busy && state.savingMode === 'single' ? 'Posting…' : 'Add single comment', () => submit('single'), {
      class: 'ghost',
      disabled: busy || panel.pendingReview,
      title: panel.pendingReview
        ? 'You have a pending review: submit or discard it to post single comments (as on GitHub)'
        : 'Post this comment on GitHub now, on its own',
    }),
    button(busy && state.savingMode === 'review' ? 'Adding…' : panel.pending ? reviewLabel : 'Start a review', () => submit('review'), {
      class: 'primary',
      disabled: busy,
      title: 'Add this comment to your pending review on GitHub; it is sent with your other comments when you submit the review (Ctrl+Enter)',
    }));
}

function renderComposer(x: Composer): HTMLElement {
  const key = anchorKey(x.anchor);
  const submit = (mode: 'review' | 'single') => {
    if (!area.value.trim() || x.saving) {
      return;
    }
    const requestId = ++requestSeq;
    x.text = area.value;
    x.saving = requestId;
    x.savingMode = mode;
    post({ type: 'addComment', anchor: x.anchor, text: area.value, requestId, mode });
    render();
  };
  const cancel = () => { composers.delete(key); render(); };
  const area = textarea(`compose:${key}`, x.text, v => (x.text = v), () => submit('review'), cancel);
  const what = x.anchor.kind === 'source'
    ? x.anchor.start === x.anchor.end ? `line ${x.anchor.start! + 1}` : `lines ${x.anchor.start! + 1}–${x.anchor.end! + 1}`
    : x.anchor.kind === 'output' ? 'this output' : 'this cell';
  const suggest = x.anchor.kind === 'source' && x.anchor.side === 'RIGHT'
    ? button([icon('git-pull-request-create'), 'Suggest change'], () => {
      const lines = sourceText(x.anchor);
      const block = '```suggestion\n' + lines.join('\n') + '\n```\n';
      area.value = area.value ? `${area.value}\n${block}` : block;
      area.dispatchEvent(new Event('input'));
      area.focus();
    }, { class: 'ghost', title: 'Propose replacement lines that the author can commit from GitHub' })
    : null;
  return h('div', { class: 'composer' },
    h('div', { class: 'composer-head' }, icon('comment'), h('span', { text: `Comment on ${what}${x.anchor.side === 'LEFT' ? ' (old version)' : ''}` })),
    area,
    h('div', { class: 'actions' },
      h('span', { class: 'hint', text: x.describe ?? '' }),
      suggest,
      button('Cancel', cancel),
      submitButtons(x, submit, 'Add review comment')));
}

function sourceText(a: Anchor): string[] {
  const c = model?.cells.find(x => (a.side === 'LEFT' ? x.baseId : x.headId) === a.cellId);
  const lines = (a.side === 'LEFT' ? (c?.baseSameAsHead ? c.headSource : c?.baseSource) : c?.headSource) ?? [];
  return lines.slice(a.start ?? 0, (a.end ?? a.start ?? 0) + 1);
}

function textarea(focusId: string, value: string, onInput: (v: string) => void, onSubmit: () => void, onCancel: () => void): HTMLTextAreaElement {
  const area = h('textarea', {
    rows: '3',
    placeholder: 'Leave a comment (Markdown supported)',
    data: { focusKey: focusId },
  });
  area.value = value;
  const grow = () => {
    area.style.height = 'auto';
    area.style.height = `${Math.min(400, area.scrollHeight + 2)}px`;
  };
  area.addEventListener('input', () => { onInput(area.value); grow(); });
  area.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      onSubmit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    }
    e.stopPropagation();
  });
  requestAnimationFrame(grow);
  return area;
}

function focus(key: string): void {
  requestAnimationFrame(() => app.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`)?.focus());
}

function openComposer(anchor: Anchor, text = ''): void {
  if (!commentable(anchor.side)) {
    return;
  }
  const key = anchorKey(anchor);
  const open = composers.get(key);
  if (open && !open.text.trim() && text) {
    open.text = text;
  }
  if (!open) {
    const requestId = ++requestSeq;
    composers.set(key, { anchor, text });
    planRequests.set(requestId, key);
    post({ type: 'plan', anchor, requestId });
  }
  render();
  focus(`compose:${key}`);
}

const planRequests = new Map<number, string>();


// --- Code navigation ---------------------------------------------------------------------------
// Ctrl+click (⌘+click) on a name asks the extension for its definition, which VS Code's language
// server finds in the viewer's own checkout; while the key is down, the name under the mouse is
// underlined. Only when the workspace has a clone of the pull request's repository.

/** The source of a cell on one side, as lines. */
function sideSource(c: CellVM, side: Side): string[] {
  return side === 'RIGHT' ? c.headSource : c.baseSameAsHead ? c.headSource : c.baseSource;
}

/**
 * The line where "Open in workspace" opens a cell: its first changed line on the new side that
 * isn't blank (a blank line can't be found in the checkout by its text), else its first line.
 */
function cellNavLine(c: CellVM): NavLine {
  const side: Side = c.headId ? 'RIGHT' : 'LEFT';
  const source = sideSource(c, side);
  const lines = c.ops.flatMap(o => (side === 'RIGHT' && o.op === 'add' ? [o.h] : side === 'LEFT' && o.op === 'del' ? [o.b] : []));
  const line = lines.find(i => source[i]?.trim()) ?? source.findIndex(l => l.trim());
  return navLine(c, side, Math.max(line, 0));
}

/**
 * The key that goes to a definition, as in VS Code's editor: ⌘ on macOS (where Ctrl+click opens
 * the context menu), Ctrl elsewhere.
 */
const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const NAV_KEY = MAC ? '⌘' : 'Ctrl';
const navKey = (e: MouseEvent) => (MAC ? e.metaKey : e.ctrlKey);

function navLine(c: CellVM, side: Side, line: number): NavLine {
  const source = sideSource(c, side);
  const id = (side === 'RIGHT' ? c.headId : c.baseId)!;
  return { side, line, text: source[line] ?? '', ...(model?.kind === 'notebook' ? { cell: { id, source: source.join('\n') } } : {}) };
}

/** The character of a line's text element under the mouse. */
function caretOffset(textEl: HTMLElement, x: number, y: number): number | undefined {
  const d = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const pos = d.caretPositionFromPoint?.(x, y);
  const range = pos ? undefined : d.caretRangeFromPoint?.(x, y);
  const node = pos?.offsetNode ?? range?.startContainer;
  const offset = pos?.offset ?? range?.startOffset ?? 0;
  if (!node || !textEl.contains(node)) {
    return undefined;
  }
  const before = document.createRange();
  before.setStart(textEl, 0);
  before.setEnd(node, offset);
  return before.toString().length;
}

/** The name under the mouse in a code line of the page, with what the extension needs to find it. */
function navTarget(e: MouseEvent): { textEl: HTMLElement; id: Identifier; at: NavLine } | undefined {
  const textEl = (e.target as HTMLElement | null)?.closest?.('.code .text') as HTMLElement | null;
  const code = textEl?.parentElement;
  if (!textEl || !code || !model) {
    return undefined;
  }
  const side = code.dataset.side as Side;
  const line = Number(code.dataset.line);
  const c = model.cells.find(x => (side === 'RIGHT' ? x.headId : x.baseId) === code.dataset.cell);
  const offset = caretOffset(textEl, e.clientX, e.clientY);
  if (!c || offset === undefined) {
    return undefined;
  }
  const at = navLine(c, side, line);
  const id = identifierAt(at.text, offset);
  return id && { textEl, id, at };
}

/** A range over characters `start` to `end` of an element's text, across its highlighting spans. */
function textRange(el: HTMLElement, start: number, end: number): Range | undefined {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let pos = 0;
  let started = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const len = node.textContent?.length ?? 0;
    if (!started && start < pos + len) {
      range.setStart(node, start - pos);
      started = true;
    }
    if (started && end <= pos + len) {
      range.setEnd(node, end - pos);
      return range;
    }
    pos += len;
  }
  return undefined;
}

const highlights = (globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
const HighlightClass = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;

let navTargetActive = false;

function showNavTarget(e: MouseEvent | undefined): void {
  // Only while the page has the focus: without it, the page gets no key events and can't see
  // Ctrl released, so the mark would stay until the mouse moves. Ctrl+click works either way.
  const t = e && navKey(e) && document.hasFocus() ? navTarget(e) : undefined;
  if (!t && !navTargetActive) {
    return;
  }
  const range = t && textRange(t.textEl, t.id.start, t.id.end);
  navTargetActive = !!range;
  document.body.classList.toggle('nav-target', navTargetActive);
  if (highlights && HighlightClass) {
    if (range) {
      highlights.set('nav-target', new HighlightClass(range));
    } else {
      highlights.delete('nav-target');
    }
  }
}

window.addEventListener('mousemove', e => showNavTarget(e), { passive: true });
window.addEventListener('keyup', e => {
  if (e.key === 'Control' || e.key === 'Meta') {
    showNavTarget(undefined);
  }
});
// Losing the focus while the key is down, or leaving the page, clears the mark.
window.addEventListener('blur', () => showNavTarget(undefined));
document.documentElement.addEventListener('mouseleave', () => showNavTarget(undefined));
app.addEventListener('click', e => {
  // A drag that selected text isn't a click on a name. The click goes to the extension even
  // before the page knows of a local clone (it is looked up after the page is drawn): the
  // extension then looks itself, and uses a copy of the pull request's files if there is none.
  if (!navKey(e) || !(window.getSelection()?.isCollapsed ?? true)) {
    return;
  }
  const t = navTarget(e);
  if (t) {
    e.preventDefault();
    e.stopPropagation();
    showNavTarget(undefined);
    post({ type: 'goToDefinition', at: t.at, name: t.id.name, column: t.id.start });
  }
});

// --- Change map --------------------------------------------------------------------------------
// A strip down the right edge, like the marks in VS Code's scrollbar, showing where on the page the
// changes and comments are; a click scrolls there. A one-line change in a long README or a long
// notebook is easy to miss otherwise.

const changeMap = h('div', { class: 'change-map', title: 'Where the changes are: removed (red), added (green), outputs (blue), comments (yellow). Click to go there.' });
const mapView = h('div', { class: 'map-view' });
document.body.append(changeMap);

/** What goes in each lane of the map. Precise marks (changed words, lines) win over their whole block. */
const MAP_LANES: [lane: string, selector: string][] = [
  ['del', '.row.del, .row.mod, .x-del, .line-del, .md-removed, .side-LEFT div.md-changed, section.cell.removed > .rendered'],
  ['add', '.row.add, .row.mod, .x-ins, .line-ins, .md-added, .side-RIGHT div.md-changed, section.cell.added > .rendered'],
  ['out', '.image-compare, .output-cols'],
  ['note', '.thread, .composer'],
  ['find', '.cell-findings, .code.has-finding'],
];

let mapQueued = false;
let mapViewFrame = 0;
let mapScale = 0;

function scheduleChangeMap(): void {
  if (!mapQueued) {
    mapQueued = true;
    requestAnimationFrame(() => {
      mapQueued = false;
      drawChangeMap();
    });
  }
}

function drawChangeMap(): void {
  cachedLineMarks = undefined;
  const top = toolbarEl?.offsetHeight ?? 0;
  const pageHeight = document.documentElement.scrollHeight;
  changeMap.style.top = `${top}px`;
  const scrolls = pageHeight > window.innerHeight + 8;
  document.body.classList.toggle('with-map', scrolls);
  const height = changeMap.clientHeight;
  if (!scrolls || !height) {
    mapScale = 0;
    changeMap.replaceChildren();
    return;
  }
  const scale = height / pageHeight;
  mapScale = scale;
  const marks: HTMLElement[] = [];
  for (const [lane, selector] of MAP_LANES) {
    // Page positions of the marks, joined when they would touch on the map.
    const spans = [...app.querySelectorAll<HTMLElement>(selector)]
      .filter(el => !el.closest('.toolbar'))
      .map(el => {
        const r = el.getBoundingClientRect();
        return [r.top + window.scrollY, r.bottom + window.scrollY];
      })
      .filter(([a, b]) => b > a)
      .sort((x, y) => x[0] - y[0]);
    const joined: number[][] = [];
    for (const [a, b] of spans) {
      const last = joined[joined.length - 1];
      if (last && a - last[1] < 3 / scale) {
        last[1] = Math.max(last[1], b);
      } else {
        joined.push([a, b]);
      }
    }
    for (const [a, b] of joined) {
      marks.push(h('div', { class: `map-mark ${lane}`, style: `top: ${a * scale}px; height: ${Math.max(3, (b - a) * scale)}px` }));
    }
  }
  changeMap.replaceChildren(mapView, ...marks);
  moveMapView();
}

function moveMapView(): void {
  mapViewFrame = 0;
  const scale = mapScale || (changeMap.clientHeight / document.documentElement.scrollHeight);
  if (!scale) {
    return;
  }
  mapView.style.transform = `translateY(${window.scrollY * scale}px)`;
  mapView.style.height = `${window.innerHeight * scale}px`;
}

changeMap.addEventListener('click', e => {
  const scale = mapScale || (changeMap.clientHeight / document.documentElement.scrollHeight);
  const y = e.clientY - changeMap.getBoundingClientRect().top;
  window.scrollTo({ top: y / scale - window.innerHeight / 2, behavior: 'smooth' });
});
window.addEventListener('scroll', () => {
  if (!mapViewFrame) {
    mapViewFrame = requestAnimationFrame(moveMapView);
  }
}, { passive: true });
window.addEventListener('resize', scheduleChangeMap);
// Plots and maths change the page's height after it is drawn.
new ResizeObserver(scheduleChangeMap).observe(app);

// --- Navigation --------------------------------------------------------------------------------

function jump(dir: 1 | -1): void {
  // A notebook steps from changed cell to changed cell; any other file, from change to change.
  const cards = model?.kind === 'file'
    ? [...app.querySelectorAll<HTMLElement>('.source .row:not(.same), .md-block.changed-add, .md-block.changed-del')]
      .filter(el => !el.previousElementSibling?.matches('.source .row:not(.same)'))
    : [...app.querySelectorAll<HTMLElement>('section.cell')].filter(el => !el.classList.contains('unchanged') || el.querySelector('.thread, .cell-findings'));
  if (!cards.length) {
    return;
  }
  const top = toolbarHeight() + 4;
  const positions = cards.map(el => el.getBoundingClientRect().top - top);
  let target = dir > 0 ? positions.findIndex(p => p > 4) : positions.map((p, i) => [p, i] as const).filter(([p]) => p < -4).pop()?.[1] ?? -1;
  if (target < 0) {
    target = dir > 0 ? cards.length - 1 : 0;
  }
  reveal(cards[target]);
}

let threadCursor = -1;

function jumpThread(dir: 1 | -1): void {
  const all = [...app.querySelectorAll<HTMLElement>('.thread')];
  if (!all.length) {
    return;
  }
  threadCursor = (threadCursor + dir + all.length) % all.length;
  reveal(all[threadCursor]);
}

// Scroll sync of a local diff -------------------------------------------------------------------
// The rendered new version and the source editor beside it show the same part of the file. The
// top-level blocks of the new version carry their source lines (`data-src`), and a line between
// two blocks' first lines maps to a height between their tops.

let cachedLineMarks: LineMark[] | undefined;

/** The top-level blocks of the new version, with their first source line and their top on the page. */
function lineMarks(): LineMark[] {
  if (cachedLineMarks) {
    return cachedLineMarks;
  }
  const col = app.querySelector<HTMLElement>('.md-col.side-RIGHT');
  if (!col) {
    return [];
  }
  const scrollY = window.scrollY;
  const marks: LineMark[] = [];
  for (const el of col.querySelectorAll<HTMLElement>(':scope > [data-src]')) {
    const line = Number(el.dataset.src!.split('-')[0]);
    const top = el.getBoundingClientRect().top + scrollY;
    if (Number.isFinite(line) && (!marks.length || line > marks.at(-1)!.line)) {
      marks.push({ line, top });
    }
  }
  cachedLineMarks = marks;
  return marks;
}

/** Until this time, scroll events come from a scroll that the editor asked for. */
let syncedUntil = 0;

function scrollToLine(line: number): void {
  const marks = lineMarks();
  if (!marks.length) {
    return;
  }
  syncedUntil = Date.now() + 200;
  window.scrollTo(0, line <= 0 ? 0 : Math.max(0, lineToY(marks, line) - toolbarHeight()));
}

let lineFrame = 0;

/** Tells the extension which line of the new version is at the top, after the reader scrolled. */
function reportTopLine(): void {
  lineFrame = 0;
  const marks = lineMarks();
  if (!marks.length || Date.now() < syncedUntil) {
    return;
  }
  post({ type: 'scrolledToLine', line: window.scrollY <= 0 ? 0 : yToLine(marks, window.scrollY + toolbarHeight()) });
}

window.addEventListener('scroll', () => {
  if (model?.local && !lineFrame) {
    lineFrame = requestAnimationFrame(reportTopLine);
  }
}, { passive: true });

/** Height of the sticky toolbar, which wraps onto two rows in narrow editors. */
function toolbarHeight(): number {
  return (toolbarEl?.offsetHeight ?? 50) + 10;
}

function isSpotCell(c: CellVM): boolean {
  return !!spot && (spot.at.side === 'RIGHT' ? c.headId : c.baseId) === spot.at.cellId;
}

function isSpotRow(c: CellVM, r: Row): boolean {
  return isSpotCell(c) && (spot!.at.side === 'RIGHT' ? r.right : r.left)?.line === spot!.at.line;
}

/**
 * Scrolls to the place go to definition showed, once the page has its model: the line, unfolded,
 * with the name on it marked for a moment. Without its line (a Markdown cell shown rendered), the
 * cell.
 */
function showSpot(redraw = true): void {
  if (!model || !spot?.pending) {
    return;
  }
  spot.pending = false;
  const at = spot.at;
  if (redraw) {
    render();
  }
  const code = app.querySelector<HTMLElement>(`.code[data-cell="${CSS.escape(at.cellId)}"][data-side="${at.side}"][data-line="${at.line}"]`);
  const card = app.querySelector<HTMLElement>(`section.cell[data-${at.side === 'RIGHT' ? 'head' : 'base'}="${CSS.escape(at.cellId)}"]`);
  if (!code) {
    if (card) {
      reveal(card);
    } else {
      toast('That place isn’t on this page.');
    }
    return;
  }
  spotMarkUntil = Date.now() + 3000;
  scrollToSpot(code);
  markSpot();
  setTimeout(markSpot, 3100);
}

/** Unfolds the wanted conversation and scrolls to it, once the page has it. */
function showThread(): void {
  const want = wantedThread;
  if (!model || !want) {
    return;
  }
  const target = threads.find(t => t.id === want.id);
  if (!target) {
    if (Date.now() > want.until) {
      wantedThread = undefined;
      toast('That comment isn’t on this page.');
    }
    return;
  }
  wantedThread = undefined;
  const wasOpen = ui.threadOpen[want.id] ?? !target.resolved;
  ui.threadOpen[want.id] = true;
  persist();
  if (!wasOpen) {
    render();
  }
  const el = app.querySelector<HTMLElement>(`.thread[data-thread="${CSS.escape(want.id)}"]`);
  if (el) {
    reveal(el);
  } else {
    toast('That comment isn’t on this page.');
  }
}

/**
 * Scrolls to a line at once, not smoothly: the page draws itself again when its comments come, and
 * keeps the scroll position it has then, which would stop a smooth scroll half-way. Some lines
 * stay above the place.
 */
function scrollToSpot(code: HTMLElement): void {
  window.scrollTo({ top: window.scrollY + code.getBoundingClientRect().top - toolbarHeight() - 80 });
  spotScrollY = window.scrollY;
}

/**
 * Marks the place go to definition showed, for a few seconds: its line and the name on it. Done
 * again after every redraw, which replaces the page's elements.
 */
function markSpot(): void {
  const at = spot?.at;
  const live = !!at && Date.now() < spotMarkUntil;
  const code = live ? app.querySelector<HTMLElement>(`.code[data-cell="${CSS.escape(at.cellId)}"][data-side="${at.side}"][data-line="${at.line}"]`) : null;
  app.querySelectorAll('.spot').forEach(el => el.classList.remove('spot'));
  code?.classList.add('spot');
  if (code && spotScrollY !== undefined && Math.abs(window.scrollY - spotScrollY) < 2) {
    scrollToSpot(code);
  }
  const text = code?.querySelector<HTMLElement>('.text');
  const range = text && at?.col !== undefined && at.length ? textRange(text, at.col, at.col + at.length) : undefined;
  if (!highlights || !HighlightClass) {
    return;
  }
  if (range) {
    highlights.set('nav-spot', new HighlightClass(range));
  } else {
    highlights.delete('nav-spot');
  }
}

function reveal(el: HTMLElement): void {
  window.scrollTo({ top: window.scrollY + el.getBoundingClientRect().top - toolbarHeight(), behavior: 'smooth' });
  el.classList.remove('flash');
  void el.offsetWidth;
  el.classList.add('flash');
}

/**
 * Scrolls a cross-reference's target to the top of the page, even when it is already in view, and
 * tints it for a moment, so a click always shows where it went. A table's id is on its caption,
 * which Quarto puts after the table: the table and its caption both count, from the top of the first.
 * A figure or table that a code cell makes is the whole cell: its code and its caption.
 */
function revealXref(target: HTMLElement): void {
  const els = [target.closest<HTMLElement>('.qcell') ?? target];
  if (target.classList.contains('tbl-cap')) {
    // The table above the caption, or the cell that prints it; threads can sit in between.
    let before = target.previousElementSibling;
    while (before?.classList.contains('md-threads')) {
      before = before.previousElementSibling;
    }
    const table = [before, target.nextElementSibling].find(el => el?.tagName === 'TABLE' || el?.classList.contains('qcell'));
    if (table) {
      els.push(table as HTMLElement);
    }
  }
  const top = Math.min(...els.map(el => el.getBoundingClientRect().top));
  window.scrollTo({ top: window.scrollY + top - toolbarHeight(), behavior: 'smooth' });
  for (const el of els) {
    el.classList.remove('xref-flash');
    void el.offsetWidth;
    el.classList.add('xref-flash');
  }
}

// Every link opens once, in the browser. Without this, VS Code also follows the link itself, and
// other extensions (such as GitHub Pull Requests) can open github.com links inside VS Code too.
window.addEventListener('click', e => {
  const link = (e.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
  if (!link) {
    return;
  }
  e.preventDefault();
  e.stopImmediatePropagation();
  const href = link.getAttribute('href') ?? '';
  if (/^https?:\/\//.test(href)) {
    post({ type: 'openExternal', url: href });
  } else if (href.startsWith('#') && href.length > 1) {
    // A Quarto cross-reference (`@sec-intro`) goes to its section or table, on the same side.
    const target = link.closest('.md-col')?.querySelector<HTMLElement>(`[id="${CSS.escape(decodeURIComponent(href.slice(1)))}"]`);
    if (target) {
      revealXref(target);
    }
  }
}, true);

window.addEventListener('mousedown', e => {
  const target = e.target as HTMLElement;
  let closed = false;
  if (filterOpen && !target.closest('.filter-wrap')) {
    filterOpen = false;
    closed = true;
  }
  if (checksOpen && !target.closest('.checks-wrap')) {
    checksOpen = false;
    closed = true;
  }
  if (rangeOpen && !target.closest('.range-wrap')) {
    rangeOpen = false;
    closed = true;
  }
  if (quartoOpen && !target.closest('.quarto-wrap')) {
    quartoOpen = false;
    closed = true;
  }
  if (submitBox.open && !submitBox.sending && !target.closest('.submit-wrap')) {
    submitBox.open = false;
    closed = true;
  }
  if (closed) {
    renderToolbarOnly();
  }
});

window.addEventListener('keydown', e => {
  const target = e.target as HTMLElement;
  if (e.key === 'Escape' && (filterOpen || checksOpen || rangeOpen || quartoOpen)) {
    filterOpen = false;
    checksOpen = false;
    rangeOpen = false;
    quartoOpen = false;
    renderToolbarOnly();
    return;
  }
  if (target.closest('textarea, input') || e.ctrlKey || e.metaKey || e.altKey) {
    return;
  }
  if (stack.key(e, panel.stack)) {
    return;
  }
  if (e.key === 'n' || e.key === 'j') {
    jump(1);
  } else if (e.key === 'p' || e.key === 'k') {
    jump(-1);
  } else if (e.key === 'c') {
    jumpThread(1);
  } else if (e.key === 'C') {
    jumpThread(-1);
  }
});

let scrollTimer: number | undefined;
window.addEventListener('scroll', () => {
  clearTimeout(scrollTimer);
  scrollTimer = window.setTimeout(persist, 200);
});

let lastLayout = layout();
window.addEventListener('resize', () => {
  if (!ui.layout && layout() !== lastLayout) {
    lastLayout = layout();
    render();
  }
});

function toast(message: string): void {
  const el = document.getElementById('toast');
  if (!el) {
    return;
  }
  el.textContent = message;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 6000);
}

// --- Messages from the extension ---------------------------------------------------------------

// Diagrams are drawn again to match a new colour theme.
onThemeChange(render);

initFrames(scripts => post({ type: 'outputScripts', scripts }));

function applyThreads(next: ThreadVM[]): void {
  threads = next;
  // Comments that were being saved are now part of the threads.
  for (const [key, x] of composers) {
    if (x.saving) {
      composers.delete(key);
    }
  }
  for (const [key, r] of replies) {
    if (r.saving) {
      replies.delete(key);
    }
  }
  for (const [key, e] of edits) {
    if (e.saving) {
      edits.delete(key);
    }
  }
  resolving.clear();
}

/** Updates `panel` and returns whether anything inside the cells (not just the toolbar) changed. */
function applyState(next: PanelState): boolean {
  pickedChoice = undefined;
  // New commits were pushed (or the branch was rewritten): the list is out of date.
  if (next.range && (commitList.commits || commitList.loading) && commitList.head !== next.range.head) {
    commitList = {};
  }
  const prev = panel;
  panel = next;
  if (rangeOpen && !commitList.commits && !commitList.loading && !commitList.error) {
    commitList = { loading: true, head: panel.range?.head };
    post({ type: 'loadCommits' });
  }
  return (prev.comments !== panel.comments && threads.length > 0)
    || (prev.local?.branch !== panel.local?.branch || !!prev.local !== !!panel.local)
    || ((composers.size > 0 || replies.size > 0) && (prev.pendingReview !== panel.pendingReview || !!prev.pending !== !!panel.pending));
}

window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
  // A script of the pull request, in the frame of an interactive output, can post here too.
  if (fromOutputFrame(event)) {
    return;
  }
  const msg = event.data;
  switch (msg.type) {
    case 'outputScript':
      scriptReply(msg.url, { text: msg.text, error: msg.error });
      break;
    case 'model': {
      // A local diff's panel follows the active diff editor: another file starts at its top.
      const other = !!model && model.path !== msg.model.path;
      model = msg.model;
      if (msg.threads) {
        applyThreads(msg.threads);
      }
      if (msg.state) {
        applyState(msg.state);
      }
      setImageBase(model.local?.imageBase);
      document.body.dataset.path = model.path;
      render();
      if (other) {
        window.scrollTo(0, 0);
      }
      showSpot(false);
      showThread();
      if (model.local) {
        post({ type: 'drawn' });
      }
      break;
    }
    case 'goTo':
      spot = { at: msg.spot, pending: true };
      showSpot();
      break;
    case 'revealThread':
      // The threads may still be on their way, or come again for another range: it waits a while.
      wantedThread = { id: msg.threadId, until: Date.now() + 4000 };
      showThread();
      setTimeout(showThread, 4100);
      break;
    case 'threads':
      applyThreads(msg.threads);
      if (msg.state) {
        applyState(msg.state);
      }
      render();
      showThread();
      break;
    case 'toast':
      toast(msg.message);
      break;
    case 'scrollToLine':
      scrollToLine(msg.line);
      break;
    case 'commits':
      // A list from before new commits arrived is left out. After an error the list is asked
      // for again the next time the picker opens.
      if (!panel.range || msg.head === panel.range.head) {
        commitList = msg.error ? { error: msg.error } : { commits: msg.commits, head: msg.head };
        renderToolbarOnly();
      }
      break;
    case 'state':
      if (applyState(msg.state)) {
        render();
      } else {
        renderToolbarOnly();
      }
      break;
    case 'plan': {
      const key = planRequests.get(msg.requestId);
      planRequests.delete(msg.requestId);
      const x = key ? composers.get(key) : undefined;
      if (x) {
        x.describe = msg.describe;
        const hint = app.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(`compose:${key}`)}"]`)?.parentElement?.querySelector('.hint');
        if (hint) {
          hint.textContent = msg.describe;
        }
      }
      break;
    }
    case 'reveal': {
      const card = app.querySelector<HTMLElement>(`section.cell[data-head="${CSS.escape(msg.cellKey)}"], section.cell[data-key="${CSS.escape(msg.cellKey)}"]`);
      if (card) {
        reveal(card);
      }
      break;
    }
    case 'submitted':
      submitBox.sending = false;
      if (msg.ok) {
        submitBox.open = false;
        submitBox.text = '';
        submitBox.event = 'COMMENT';
      } else {
        submitBox.error = msg.message;
      }
      renderToolbarOnly();
      break;
    case 'error':
      for (const x of composers.values()) {
        x.saving = undefined;
        x.savingMode = undefined;
      }
      for (const r of replies.values()) {
        r.saving = undefined;
        r.savingMode = undefined;
      }
      for (const e of edits.values()) {
        e.saving = undefined;
      }
      resolving.clear();
      render();
      toast(msg.message);
      break;
  }
});

persist();
post({ type: 'ready' });
