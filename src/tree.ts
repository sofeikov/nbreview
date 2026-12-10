// The "Review" side panel: the pull request, its notebooks and its other files, with GitHub
// "Viewed" checkboxes, shown as a folder tree or as a flat list (setting `nbreview.fileLayout`).
import * as vscode from 'vscode';
import type { NotebookChanges, NotebookEntry, OtherFile } from './session.ts';
import type { ReviewState } from './state.ts';
import type { GhThread } from './github.ts';
import type { CommentFilter } from './core/commentFilter.ts';
import type { Tone } from './core/prStatus.ts';
import type { PendingComment } from './core/pending.ts';
import type { OverviewPage } from './overview.ts';
import { findingPlace, type Finding } from './core/checks.ts';
import { stackVM, type StackVM } from './core/stack.ts';
import { basename, buildFolderTree, nameMatches, dirname, shortPath, treeOrder, type FolderNode } from './paths.ts';

export type Node =
  | { kind: 'pr' }
  | { kind: 'group'; id: Group; label: string; paths: string[] }
  | { kind: 'folder'; group: Group; folder: FolderNode }
  | { kind: 'notebook'; entry: NotebookEntry }
  | { kind: 'file'; other: OtherFile };

type Group = 'notebooks' | 'other';

export type FileLayout = 'tree' | 'list';

// As in Source Control, the title bar buttons remember a choice of their own instead of writing
// the setting, which only gives the default. Writing a setting fails when VS Code hasn't
// registered it yet, as after an update without a window reload.
let memento: vscode.Memento | undefined;
const layoutChanged = new vscode.EventEmitter<void>();

export function initFileLayout(state: vscode.Memento): vscode.Disposable {
  memento = state;
  return vscode.Disposable.from(
    layoutChanged,
    // Changing the setting takes over from the last button press.
    vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration('nbreview.fileLayout') && void setFileLayout(undefined)),
  );
}

export function fileLayout(): FileLayout {
  const chosen = memento?.get<FileLayout>('fileLayout') ?? vscode.workspace.getConfiguration('nbreview').get<FileLayout>('fileLayout');
  return chosen === 'list' ? 'list' : 'tree';
}

export async function setFileLayout(layout: FileLayout | undefined): Promise<void> {
  await memento?.update('fileLayout', layout);
  layoutChanged.fire();
}

export const onDidChangeFileLayout = layoutChanged.event;

// The name filter of the title bar, as on GitHub: it keeps the files whose own name contains the
// text. It belongs to the pull request in view, so it is kept only in memory.
let filterText = '';
const filterChanged = new vscode.EventEmitter<void>();

export function fileFilter(): string {
  return filterText;
}

export function setFileFilter(text: string): void {
  if (text.trim() !== filterText) {
    filterText = text.trim();
    filterChanged.fire();
  }
}

export const onDidChangeFileFilter = filterChanged.event;

/** The paths the name filter keeps. */
function shown(paths: string[]): string[] {
  return filterText ? paths.filter(p => nameMatches(p, filterText)) : paths;
}

export class FilesTree implements vscode.TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(private readonly state: ReviewState, private readonly overview: OverviewPage) {
    state.onDidChange(e => {
      if (e.session || e.drafts || e.threads || e.viewed || e.filter) {
        this.changed.fire();
      }
    });
    overview.onDidChangeStatus(() => this.changed.fire());
    onDidChangeFileLayout(() => this.changed.fire());
    onDidChangeFileFilter(() => this.changed.fire());
    vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration('nbreview.checks') && this.changed.fire());
  }

  getChildren(node?: Node): Node[] {
    const s = this.state.session;
    if (!s) {
      return [];
    }
    if (!node) {
      const notebooks = shown([...s.notebooks.keys()]);
      const others = shown(s.others.map(o => o.file.filename));
      const nodes: Node[] = [{ kind: 'pr' }];
      // While filtering, a group with no match is left out, as GitHub leaves out empty folders.
      if (notebooks.length || !filterText) {
        nodes.push({ kind: 'group', id: 'notebooks', label: 'Notebooks', paths: notebooks });
      }
      if (others.length) {
        nodes.push({ kind: 'group', id: 'other', label: 'Other files', paths: others });
      }
      return nodes;
    }
    if (node.kind === 'group') {
      if (fileLayout() === 'tree') {
        return this.folderChildren(node.id, buildFolderTree(node.paths));
      }
      const keep = new Set(node.paths);
      return node.id === 'notebooks'
        ? notebookNodes(this.state).filter(n => keep.has(nodePath(n)!))
        : s.others.filter(o => keep.has(o.file.filename)).map(other => ({ kind: 'file', other }));
    }
    if (node.kind === 'folder') {
      return this.folderChildren(node.group, node.folder);
    }
    return [];
  }

  private folderChildren(group: Group, folder: FolderNode): Node[] {
    const s = this.state.session!;
    const others = new Map(s.others.map(o => [o.file.filename, o]));
    return [
      ...folder.folders.map(f => ({ kind: 'folder' as const, group, folder: f })),
      ...folder.files.map((p): Node => (group === 'notebooks' ? { kind: 'notebook', entry: s.notebooks.get(p)! } : { kind: 'file', other: others.get(p)! })),
    ];
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const s = this.state.session!;
    switch (node.kind) {
      case 'pr': {
        const item = new vscode.TreeItem(`#${s.pr.number} ${s.pr.title}`);
        // Where it stands, once GitHub has said: "Ready to merge", "Checks failing" and so on.
        const status = this.overview.status();
        item.description = status ? status.verdict.title : `${s.pr.headRef} → ${s.pr.baseRef}`;
        const lines = status ? `\n\n**${status.verdict.title}**: ${status.verdict.detail}\n\n${status.reviews.title} · ${status.checks.title}` : '';
        item.tooltip = new vscode.MarkdownString(`**${s.pr.title}**\n\n${s.pr.owner}/${s.pr.repo}#${s.pr.number} by @${s.pr.author}\n\n\`${s.pr.headRef}\` → \`${s.pr.baseRef}\`${lines}${sinceReviewNote(this.state)}\n\nClick for the overview: status, description and conversation.`);
        item.iconPath = new vscode.ThemeIcon(status?.verdict.tone === 'merged' ? 'git-merge' : 'git-pull-request', status && toneColor(status.verdict.tone));
        item.contextValue = 'pr';
        item.command = { command: 'nbreview.openOverview', title: 'Show Overview' };
        return item;
      }
      case 'group': {
        const item = new vscode.TreeItem(
          node.label,
          node.id === 'notebooks' || filterText ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed,
        );
        // A new id while filtering, so the matches show unfolded and the reviewer's own folding is back afterwards.
        item.id = filterText ? `group:${node.id}:${filterText}` : undefined;
        const viewed = node.paths.filter(p => this.state.isViewed(p)).length;
        item.description = viewed ? `${viewed}/${node.paths.length} viewed` : String(node.paths.length);
        item.iconPath = new vscode.ThemeIcon(node.id === 'notebooks' ? 'notebook' : 'files');
        this.folderViewed(item, 'group', viewed, node.paths.length);
        return item;
      }
      case 'folder': {
        const { folder } = node;
        const item = new vscode.TreeItem(folder.name, vscode.TreeItemCollapsibleState.Expanded);
        const files = treeOrder(folder);
        const viewed = files.filter(p => this.state.isViewed(p)).length;
        item.id = `${node.group}:${folder.path}`;
        item.description = viewed ? `${viewed}/${files.length} viewed` : undefined;
        item.tooltip = folder.path;
        item.iconPath = vscode.ThemeIcon.Folder;
        item.resourceUri = vscode.Uri.file(`/${folder.path}`);
        this.folderViewed(item, 'folder', viewed, files.length);
        return item;
      }
      case 'notebook': {
        const { entry } = node;
        const threads = s.threadsFor(entry.path).map(p => p.gh);
        const drafts = this.state.draftsFor(entry.path).length;
        const fresh = freshness(this.state, entry.path);
        const item = new vscode.TreeItem(fileLayout() === 'tree' ? basename(entry.path) : shortPath(entry.path, [...s.notebooks.keys()]));
        const changes = s.notebookChanges(entry.path);
        const filter = this.state.commentFilter();
        const findings = this.state.findings(entry.path);
        item.description = [findingsBadge(findings), fresh && 'new', unresolved(threads, filter), drafts ? `✎${drafts}` : '', changeCounts(changes)]
          .filter(Boolean)
          .join(' ');
        item.tooltip = [
          entry.path,
          entry.file.status,
          changesSummary(changes),
          `In the .ipynb file on GitHub: +${entry.file.additions} −${entry.file.deletions} lines`,
          fresh,
          threadSummary(threads, filter),
          entry.error && `⚠ ${entry.error}`,
          findingsSummary(findings),
        ].filter(Boolean).join('\n');
        item.iconPath = new vscode.ThemeIcon('notebook', statusColor(entry.file.status));
        item.contextValue = s.changedSince(entry.path) ? 'notebook since' : 'notebook';
        item.checkboxState = this.checkbox(entry.path);
        item.command = { command: 'nbreview.openNotebook', title: 'Review notebook', arguments: [entry.path] };
        return item;
      }
      case 'file': {
        const { other } = node;
        const item = new vscode.TreeItem(basename(other.file.filename));
        const threads = (s.fileThreads.get(other.file.filename) ?? []).map(f => f.gh);
        const pending = threads.reduce((n, t) => n + t.comments.filter(c => c.pending).length, 0);
        const fresh = freshness(this.state, other.file.filename);
        const filter = this.state.commentFilter();
        const findings = this.state.findings(other.file.filename);
        item.description = [
          findingsBadge(findings),
          fresh && 'new',
          unresolved(threads, filter),
          pending ? `✎${pending}` : '',
          `+${other.file.additions} −${other.file.deletions}`,
          fileLayout() === 'list' ? dirname(other.file.filename) : '',
        ].filter(Boolean).join(' ');
        item.tooltip = [other.file.filename, fresh, threadSummary(threads, filter), findingsSummary(findings)].filter(Boolean).join('\n');
        item.iconPath = new vscode.ThemeIcon('file', statusColor(other.file.status));
        item.contextValue = s.changedSince(other.file.filename) ? 'file since' : 'file';
        item.checkboxState = this.checkbox(other.file.filename);
        item.command = { command: 'nbreview.openNotebook', title: 'Review file', arguments: [other.file.filename] };
        return item;
      }
    }
  }

  /**
   * A folder's checkbox is ticked when every file below it is viewed, and ticking it marks them
   * all. The context value says which of the folder's two menu commands apply.
   */
  private folderViewed(item: vscode.TreeItem, kind: 'group' | 'folder', viewed: number, total: number): void {
    if (!total) {
      return;
    }
    item.checkboxState = viewed === total ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
    item.contextValue = [kind, viewed < total && 'canView', viewed > 0 && 'canUnview'].filter(Boolean).join(' ');
  }

  private checkbox(path: string): vscode.TreeItemCheckboxState {
    return this.state.isViewed(path) ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
  }
}

/** The pending comments in the order of the panel's files, then by line. */
export function pendingInOrder(state: ReviewState): PendingComment[] {
  const order = new Map(reviewOrder(state).map((p, i) => [p, i]));
  const at = (c: PendingComment) => order.get(c.path) ?? order.size;
  return state.pendingComments().sort((a, b) => at(a) - at(b) || (a.docLine?.line ?? 0) - (b.docLine?.line ?? 0));
}

function notebookNodes(state: ReviewState): Node[] {
  return reviewOrder(state)
    .filter(p => state.session!.notebooks.has(p))
    .map(p => ({ kind: 'notebook', entry: state.session!.notebooks.get(p)! }));
}

/** Every changed file in the order the panel shows them: notebooks first, then the others. */
/** The stack of the open pull request as the pages show it, with the viewer's progress on this layer. */
export function currentStack(state: ReviewState, path?: string): StackVM | undefined {
  const s = state.session;
  if (!s?.stack) {
    return undefined;
  }
  const order = reviewOrder(state);
  const progress = { files: order.length, viewed: order.filter(p => state.isViewed(p)).length, pending: state.pendingCount() };
  return stackVM(s.stack, s.pr.number, progress, path);
}

export function reviewOrder(state: ReviewState): string[] {
  const s = state.session;
  if (!s) {
    return [];
  }
  const notebooks = [...s.notebooks.keys()];
  const others = s.others.map(o => o.file.filename);
  if (fileLayout() === 'tree') {
    return [...treeOrder(buildFolderTree(notebooks)), ...treeOrder(buildFolderTree(others))];
  }
  return [...notebooks.sort((a, b) => a.localeCompare(b)), ...others];
}

export function nodePath(node: Node): string | undefined {
  return node.kind === 'notebook' ? node.entry.path : node.kind === 'file' ? node.other.file.filename : undefined;
}

/** The repository path a node names, for the copy commands: a file, or a folder (`folder`). */
export function nodeTarget(node: Node): { path: string; folder: boolean; removed: boolean } | undefined {
  if (node.kind === 'folder') {
    return { path: node.folder.path, folder: true, removed: false };
  }
  const file = node.kind === 'notebook' ? node.entry.file : node.kind === 'file' ? node.other.file : undefined;
  return file && { path: file.filename, folder: false, removed: file.status === 'removed' };
}

/** The files a node stands for: itself, or everything below a folder or group. */
export function nodePaths(node: Node): string[] {
  if (node.kind === 'group') {
    return node.paths;
  }
  if (node.kind === 'folder') {
    return treeOrder(node.folder);
  }
  const path = nodePath(node);
  return path ? [path] : [];
}

/**
 * "+3 −1" in source lines, or "outputs only" for a notebook that was only run again: GitHub's
 * own counts are of the JSON, mostly outputs and metadata.
 */
function changeCounts(c: NotebookChanges | undefined): string {
  if (!c) {
    return '';
  }
  if (c.additions || c.deletions || c.sourceCells) {
    return `+${c.additions} −${c.deletions}`;
  }
  return c.outputCells ? 'outputs only' : 'metadata only';
}

function changesSummary(c: NotebookChanges | undefined): string {
  if (!c) {
    return '';
  }
  const cells = (n: number) => `${n} cell${n === 1 ? '' : 's'}`;
  const parts = [
    c.sourceCells && `source: +${c.additions} −${c.deletions} lines in ${cells(c.sourceCells)}`,
    c.outputCells && `only the outputs of ${cells(c.outputCells)}`,
  ].filter(Boolean);
  return parts.length ? `Changed: ${parts.join('; ')}` : 'Only execution counts or metadata changed';
}

/** "💬2": the threads on GitHub still waiting to be resolved, unless comments are hidden. */
function unresolved(threads: GhThread[], filter: CommentFilter): string {
  if (filter === 'none') {
    return '';
  }
  const n = threads.filter(t => !t.isResolved && t.comments.some(c => !c.pending)).length;
  return n ? `💬${n}` : '';
}

function threadSummary(threads: GhThread[], filter: CommentFilter): string {
  const published = threads.filter(t => t.comments.some(c => !c.pending));
  const resolved = published.filter(t => t.isResolved).length;
  const plural = (n: number) => `conversation${n === 1 ? '' : 's'}`;
  if (!published.length) {
    return '';
  }
  if (filter === 'none') {
    return `${published.length} ${plural(published.length)}, hidden`;
  }
  if (filter === 'unresolved' && resolved) {
    return `${published.length - resolved} unresolved ${plural(published.length - resolved)}; ${resolved} resolved, hidden`;
  }
  return `${published.length - resolved} unresolved, ${resolved} resolved ${plural(published.length)}`;
}

/** Why a file is marked new: it changed after the viewer's last review, or after they marked it viewed. */
function freshness(state: ReviewState, path: string): string {
  const s = state.session!;
  if (s.changedSince(path)) {
    return `Changed since ${reviewLabel(s)}`;
  }
  return s.viewedDismissed.has(path) ? 'Changed since you marked it viewed' : '';
}

function reviewLabel(s: NonNullable<ReviewState['session']>): string {
  const last = s.lastReview!;
  return `your review on ${new Date(last.submittedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} (${last.sha.slice(0, 7)})`;
}

function sinceReviewNote(state: ReviewState): string {
  const s = state.session!;
  if (!s.lastReview) {
    return '';
  }
  if (s.sinceReviewProblem) {
    return `\n\n${s.sinceReviewProblem}`;
  }
  const n = s.files.filter(f => s.changedSince(f.filename)).length;
  return `\n\n${n ? `${n} file${n === 1 ? '' : 's'} changed` : 'Nothing changed'} since ${reviewLabel(s)}`;
}

function toneColor(tone: Tone): vscode.ThemeColor | undefined {
  switch (tone) {
    case 'success':
      return new vscode.ThemeColor('testing.iconPassed');
    case 'danger':
      return new vscode.ThemeColor('testing.iconFailed');
    case 'warning':
    case 'running':
      return new vscode.ThemeColor('editorWarning.foreground');
    case 'merged':
      return new vscode.ThemeColor('charts.purple');
    default:
      return undefined;
  }
}

function statusColor(status: string): vscode.ThemeColor {
  if (status === 'added') {
    return new vscode.ThemeColor('gitDecoration.addedResourceForeground');
  }
  if (status === 'removed') {
    return new vscode.ThemeColor('gitDecoration.deletedResourceForeground');
  }
  return new vscode.ThemeColor('gitDecoration.modifiedResourceForeground');
}

/** "⚠2" after a file with findings from the hygiene checks. */
function findingsBadge(findings: Finding[]): string {
  return findings.length ? `⚠${findings.length}` : '';
}

/** One line per finding, for the tooltip. */
function findingsSummary(findings: Finding[]): string {
  if (!findings.length) {
    return '';
  }
  const lines = findings.slice(0, 8).map(f => `⚠ ${f.title} (${findingPlace(f)})`);
  if (findings.length > 8) {
    lines.push(`… and ${findings.length - 8} more`);
  }
  return ['Checks:', ...lines].join('\n');
}
