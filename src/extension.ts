import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { GitHub, type ReviewEvent } from './github.ts';
import { ReviewSession } from './session.ts';
import { ReviewState } from './state.ts';
import { TextReview } from './textReview.ts';
import { VisualReview } from './visualReview.ts';
import { LocalDiff } from './localDiff.ts';
import { LocalQuartoBuilds } from './localBuild.ts';
import { OverviewPage } from './overview.ts';
import { firstLayer, landingPath, parseStackRef } from './core/stack.ts';
import { FilesTree, fileFilter, fileLayout, onDidChangeFileFilter, setFileFilter, initFileLayout, nodePath, nodePaths, nodeTarget, onDidChangeFileLayout, pendingInOrder, reviewOrder, setFileLayout, type Node } from './tree.ts';
import { allFolders, nameMatches, viewedToggle } from './paths.ts';
import { githubFileUrl } from './core/navigate.ts';
import type { PendingComment } from './core/pending.ts';
import { showError } from './notify.ts';
import { PrBadges, PrList, pickPullRequest, type RepoRef } from './prList.ts';

let ctx: vscode.ExtensionContext;
let log: vscode.OutputChannel;
let state: ReviewState;
let text: TextReview;
let visual: VisualReview;
let overview: OverviewPage;
let treeView: vscode.TreeView<Node>;
let status: vscode.StatusBarItem;
let prList: PrList;

export function activate(context: vscode.ExtensionContext): void {
  ctx = context;
  // The extension starts with VS Code for this: a diff of a Markdown file opens its rendered diff.
  const localBuilds = new LocalQuartoBuilds(context.globalStorageUri.fsPath);
  context.subscriptions.push(localBuilds, new LocalDiff(context, 'diff', localBuilds), new LocalDiff(context, 'preview', localBuilds));
  log = vscode.window.createOutputChannel('Notebook Review');
  state = new ReviewState(context);
  text = new TextReview(state, context);
  visual = new VisualReview(state, text, context);
  overview = new OverviewPage(state, visual, context);
  visual.openStackPr = (number, fromPath) => openStackPr(number, fromPath).catch(showError);
  overview.openStackPr = number => openStackPr(number).catch(showError);
  context.subscriptions.push(initFileLayout(context.globalState), overview);
  treeView = vscode.window.createTreeView('nbreview.files', {
    treeDataProvider: new FilesTree(state, overview),
    showCollapseAll: true,
    manageCheckboxStateManually: true,
  });
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  prList = new PrList({
    github: async interactive => {
      const token = await getToken(interactive);
      return token ? new GitHub(token) : undefined;
    },
    currentRepo,
    activeKey: () => (state.session ? `${state.session.pr.owner}/${state.session.pr.repo}#${state.session.pr.number}` : undefined),
  });
  const prsView = vscode.window.createTreeView('nbreview.prs', { treeDataProvider: prList });
  const refreshIfStale = () => {
    if (prsView.visible && (!prList.sections || prList.isStale())) {
      void prList.refresh();
    }
  };

  context.subscriptions.push(
    prList,
    prsView,
    vscode.window.registerFileDecorationProvider(new PrBadges()),
    prsView.onDidChangeVisibility(refreshIfStale),
    vscode.window.onDidChangeWindowState(e => e.focused && refreshIfStale()),
    state.onDidChange(e => e.session && prList.redraw()),
    vscode.commands.registerCommand('nbreview.refreshPrs', () => prList.refresh(true)),
    vscode.commands.registerCommand('nbreview.signIn', () => prList.refresh(true)),
    vscode.commands.registerCommand('nbreview.openPrOnGitHub', (node?: { pr?: { url: string } }) =>
      node?.pr && vscode.env.openExternal(vscode.Uri.parse(node.pr.url))),
    log,
    text,
    visual,
    treeView,
    status,
    state.onDidChange(updateStatus),
    vscode.commands.registerCommand('nbreview.viewAsTree', () => setFileLayout('tree')),
    vscode.commands.registerCommand('nbreview.viewAsList', () => setFileLayout('list')),
    onDidChangeFileLayout(updateLayoutContext),
    vscode.commands.registerCommand('nbreview.filterFiles', filterFiles),
    vscode.commands.registerCommand('nbreview.clearFileFilter', () => setFileFilter('')),
    onDidChangeFileFilter(updateFileFilterView),
    // A filter is for the pull request it was typed on, as on GitHub.
    state.onDidChange(e => {
      const key = state.session && `${state.session.pr.owner}/${state.session.pr.repo}#${state.session.pr.number}`;
      if (e.session && key !== filteredPr) {
        filteredPr = key;
        setFileFilter('');
      }
    }),
    vscode.commands.registerCommand('nbreview.showAllComments', () => state.setCommentFilter('all')),
    vscode.commands.registerCommand('nbreview.showUnresolvedComments', () => state.setCommentFilter('unresolved')),
    vscode.commands.registerCommand('nbreview.hideComments', () => state.setCommentFilter('none')),
    state.onDidChange(e => e.filter && updateFilterContext()),
    // Changing the setting takes over from the last choice.
    vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration('nbreview.showComments') && void state.setCommentFilter(undefined)),
    // "Add Single Comment" is hidden while a review is pending, as on github.com.
    state.onDidChange(() => void vscode.commands.executeCommand('setContext', 'nbreview.pendingReview', state.hasPendingReview())),
    treeView.onDidChangeCheckboxState(e => {
      const byState = new Map<boolean, string[]>();
      for (const [node, checked] of e.items) {
        const viewed = checked === vscode.TreeItemCheckboxState.Checked;
        byState.set(viewed, [...(byState.get(viewed) ?? []), ...nodePaths(node)]);
      }
      for (const [viewed, paths] of byState) {
        state.setViewed(paths, viewed).catch(showError);
      }
    }),
    vscode.commands.registerCommand('nbreview.openPr', (arg?: string) => openPr(typeof arg === 'string' ? arg : undefined).catch(showError)),
    vscode.commands.registerCommand('nbreview.refresh', () => {
      const pr = state.session?.pr;
      return pr && openPr(`${pr.owner}/${pr.repo}#${pr.number}`, false).catch(showError);
    }),
    // Opens any changed file, notebook or not, in the view chosen in the settings.
    vscode.commands.registerCommand('nbreview.back', () => visual.goBack()),
    vscode.commands.registerCommand('nbreview.openNotebook', (path: string) => {
      const view = vscode.workspace.getConfiguration('nbreview').get<string>('defaultView', 'visual');
      if (view === 'text') {
        return state.entry(path) ? text.openDiff(path) : text.openFileDiff(path);
      }
      return visual.open(path);
    }),
    vscode.commands.registerCommand('nbreview.openVisual', (arg?: Node | vscode.Uri | string) => {
      const path = pathFromArg(arg);
      return path && visual.open(path);
    }),
    vscode.commands.registerCommand('nbreview.openNotebookDiff', (arg?: Node | vscode.Uri | string) => {
      const path = pathFromArg(arg);
      return path && text.openDiff(path);
    }),
    vscode.commands.registerCommand('nbreview.openFileDiff', (arg?: Node | string) => {
      const path = typeof arg === 'string' ? arg : arg && nodePath(arg);
      return path && text.openFileDiff(path);
    }),
    vscode.commands.registerCommand('nbreview.openChangesSinceReview', (arg?: Node | vscode.Uri | string) => {
      const path = pathFromArg(arg);
      if (!path || !state.session?.lastReview) {
        return;
      }
      const view = vscode.workspace.getConfiguration('nbreview').get<string>('defaultView', 'visual');
      return state.session.notebooks.has(path) || view === 'visual' ? visual.open(path, undefined, { since: true }) : text.openSinceReviewDiff(path);
    }),
    vscode.commands.registerCommand('nbreview.openOverview', () => overview.open()),
    vscode.commands.registerCommand('nbreview.goToPendingComment', (comment?: PendingComment) => goToPendingComment(comment).catch(showError)),
    vscode.commands.registerCommand('nbreview.openOnGitHub', () => state.session && vscode.env.openExternal(vscode.Uri.parse(state.session.pr.url))),
    vscode.commands.registerCommand('nbreview.submitReview', (request?: SubmitRequest) =>
      request?.event ? submit(request) : submitInteractive().catch(showError)),
    vscode.commands.registerCommand('nbreview.markViewed', (arg?: vscode.Uri | string) => setActiveViewed(arg, true)),
    vscode.commands.registerCommand('nbreview.markNotViewed', (arg?: vscode.Uri | string) => setActiveViewed(arg, false)),
    vscode.commands.registerCommand('nbreview.markFolderViewed', (node?: Node) => setFolderViewed(node, true).catch(showError)),
    vscode.commands.registerCommand('nbreview.markFolderNotViewed', (node?: Node) => setFolderViewed(node, false).catch(showError)),
    // Space in the Review panel. A key press passes no row, so the command finds them itself.
    vscode.commands.registerCommand('nbreview.toggleViewed', async () => {
      const rows = await rowsForSpace();
      const toggle = viewedToggle(rows.flatMap(nodePaths), p => state.isViewed(p));
      return toggle && state.setViewed(toggle.paths, toggle.viewed).catch(showError);
    }),
    vscode.commands.registerCommand('nbreview.copyLocalPath', (node?: Node, nodes?: Node[]) => copyPaths('local', node, nodes).catch(showError)),
    vscode.commands.registerCommand('nbreview.copyRelativePath', (node?: Node, nodes?: Node[]) => copyPaths('relative', node, nodes).catch(showError)),
    vscode.commands.registerCommand('nbreview.copyPrLink', async () => {
      const url = state.session?.pr.url;
      if (url) {
        await vscode.env.clipboard.writeText(url);
        void vscode.window.setStatusBarMessage(`Copied ${url}`, 3000);
      }
    }),
    vscode.commands.registerCommand('nbreview.copyGitHubLink', (node?: Node, nodes?: Node[]) => copyPaths('github', node, nodes).catch(showError)),
    vscode.commands.registerCommand('nbreview.nextFile', (arg?: vscode.Uri | string) => nextFile(arg).catch(showError)),
    vscode.window.onDidChangeActiveTextEditor(updateActiveContext),
    state.onDidChange(updateActiveContext),
    vscode.commands.registerCommand('nbreview.discardReview', async () => {
      const n = state.pendingCount();
      if (!state.hasPendingReview()) {
        void vscode.window.showInformationMessage('You have no pending review on this pull request.');
        return;
      }
      const choice = await vscode.window.showWarningMessage(
        `Discard your pending review${n ? ` and its ${n} comment${n === 1 ? '' : 's'}` : ''}? This can't be undone.`,
        { modal: true },
        'Discard review',
      );
      if (choice) {
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Discarding review…' }, () => state.discardReview()).then(undefined, showError);
      }
    }),
    vscode.commands.registerCommand('nbreview.close', async () => {
      // A pull request still loading is dropped too.
      opens++;
      state.setSession(undefined);
      await ctx.globalState.update('activePr', undefined);
      await vscode.commands.executeCommand('setContext', 'nbreview.active', false);
    }),
  );

  updateLayoutContext();
  updateFilterContext();
  refreshIfStale();
  // A hidden panel fetches when it shows, so a window that isn't used for reviews doesn't call GitHub.
  watchBranch(context, () => (prsView.visible ? void prList.refresh() : prList.markStale()));

  // Pick up where the reviewer left off after a reload, once they look at a review: the extension
  // starts with every window, and a window that isn't used for a review shouldn't call GitHub.
  // The pull request is read when it loads: one opened or closed since then wins.
  state.restoreWith(async () => {
    const active = ctx.globalState.get<string>('activePr');
    if (active && !state.session) {
      await openPr(active, false).catch(e => log.appendLine(`Couldn't reopen ${active}: ${e}`));
    }
  });
  const restoreIfShown = () => (treeView.visible || prsView.visible) && state.restoring;
  context.subscriptions.push(treeView.onDidChangeVisibility(restoreIfShown), prsView.onDidChangeVisibility(restoreIfShown));
  restoreIfShown();
}

export function deactivate(): void {}

function pathFromArg(arg?: Node | vscode.Uri | string): string | undefined {
  if (typeof arg === 'string') {
    return arg;
  }
  if (arg instanceof vscode.Uri) {
    return text.docFor(arg)?.entry.path ?? text.rawFor(arg)?.path;
  }
  if (arg) {
    return nodePath(arg);
  }
  const uri = vscode.window.activeTextEditor?.document.uri;
  return uri && text.docFor(uri)?.entry.path;
}

/** Refreshes the pull request list when the checked-out branch changes ("This branch" follows it). */
function watchBranch(context: vscode.ExtensionContext, onChange: () => void): void {
  const git = vscode.extensions.getExtension('vscode.git');
  const hook = (api: any) => {
    const branches = new Map<unknown, string | undefined>();
    const watch = (repo: any) => {
      branches.set(repo, repo.state?.HEAD?.name);
      context.subscriptions.push(repo.state.onDidChange(() => {
        const name = repo.state?.HEAD?.name;
        if (name !== branches.get(repo)) {
          branches.set(repo, name);
          onChange();
        }
      }));
    };
    api.repositories?.forEach(watch);
    if (api.onDidOpenRepository) {
      context.subscriptions.push(api.onDidOpenRepository(watch));
    }
  };
  if (!git) {
    return;
  }
  const activate = git.isActive ? Promise.resolve(git.exports) : git.activate();
  activate.then(exports => hook(exports.getAPI(1)), () => undefined);
}

/** The changed file shown in an editor (a notebook's text diff or another file's diff), by path. */
function reviewPath(arg?: vscode.Uri | string): string | undefined {
  if (typeof arg === 'string') {
    return arg;
  }
  const uri = arg ?? vscode.window.activeTextEditor?.document.uri;
  return uri && (text.docFor(uri)?.entry.path ?? text.rawFor(uri)?.path);
}

/** Lets the editor title show "Mark as viewed" or "Viewed" for the file in the active diff. */
function updateActiveContext(): void {
  const path = reviewPath();
  void vscode.commands.executeCommand('setContext', 'nbreview.activeViewed', !!path && state.isViewed(path));
}

let filteredPr: string | undefined;

/** Filters the Review panel's files by name as the reviewer types; an empty box shows them all. */
function filterFiles(): void {
  if (!state.session) {
    return;
  }
  const box = vscode.window.createInputBox();
  box.title = 'Filter Files';
  box.placeholder = 'Part of a file name, e.g. train or .ipynb';
  box.prompt = 'Matches the file name and extension, not its folders.';
  box.value = fileFilter();
  box.onDidChangeValue(setFileFilter);
  box.onDidAccept(() => box.hide());
  box.onDidHide(() => box.dispose());
  box.show();
}

/** Says in the Review panel that a filter is on, and shows the title bar's Clear Filter button. */
function updateFileFilterView(): void {
  const text = fileFilter();
  const s = state.session;
  const any = !!s && [...s.notebooks.keys(), ...s.others.map(o => o.file.filename)].some(p => nameMatches(p, text));
  treeView.message = !text ? undefined : any ? `Files named like "${text}"` : `No file names contain "${text}"`;
  void vscode.commands.executeCommand('setContext', 'nbreview.fileFilter', !!text);
}

function updateLayoutContext(): void {
  void vscode.commands.executeCommand('setContext', 'nbreview.fileLayout', fileLayout());
}

/** Picks the title bar's Comments button for the choice in force: its tooltip names it, and its menu offers the other two. */
function updateFilterContext(): void {
  void vscode.commands.executeCommand('setContext', 'nbreview.commentFilter', state.commentFilter());
}

function setActiveViewed(arg: vscode.Uri | string | undefined, viewed: boolean): Promise<void> | undefined {
  const path = reviewPath(arg);
  return path ? state.setViewed([path], viewed).catch(showError) : undefined;
}

/**
 * The rows Space acts on, as in the Explorer: the focused row, or the whole selection when the
 * focused row is part of it. The arrow keys move the focus and leave the selection where it was,
 * and the extension API shows only the selection. So this lets VS Code's own "toggle selection"
 * command flip the focused row in the selection, reads which row changed, and flips it back.
 */
async function rowsForSpace(): Promise<readonly Node[]> {
  const key = (n: Node) => `${n.kind}:${nodePaths(n).join('\n')}`;
  const before = treeView.selection;
  const beforeKeys = new Set(before.map(key));
  const after = await selectionAfter('list.toggleSelection');
  const afterKeys = new Set(after.map(key));
  const added = after.filter(n => !beforeKeys.has(key(n)));
  if (added.length || before.some(n => !afterKeys.has(key(n)))) {
    await selectionAfter('list.toggleSelection');
  }
  return added.length ? added : before;
}

/** Runs a command that changes the tree's selection, and waits (a short while at most) for the extension host to hear of it. */
async function selectionAfter(command: string): Promise<readonly Node[]> {
  const changed = new Promise<void>(done => {
    const sub = treeView.onDidChangeSelection(() => {
      sub.dispose();
      done();
    });
    setTimeout(() => {
      sub.dispose();
      done();
    }, 300);
  });
  await vscode.commands.executeCommand(command);
  await changed;
  return treeView.selection;
}

/**
 * Copies where the files or folders clicked in the Review panel are, as a path in the clone that
 * is open in this window (`local`), a path from the repository's top (`relative`), or a
 * github.com link at the pull request's head, or at its base for a deleted file (`github`).
 * Several selected rows give one line each.
 */
async function copyPaths(kind: 'local' | 'relative' | 'github', node?: Node, nodes?: Node[]): Promise<void> {
  const s = state.session;
  const picked = nodes?.length && node && nodes.includes(node) ? nodes : node ? [node] : [];
  const targets = picked.map(nodeTarget).filter(<T>(t: T | undefined): t is T => !!t);
  if (!s || !targets.length) {
    return;
  }
  let root: string | undefined;
  if (kind === 'local') {
    root = (await visual.localRepo())?.folder.fsPath;
    if (!root) {
      void vscode.window.showInformationMessage(`No folder open in this window is a clone of ${s.pr.owner}/${s.pr.repo}, so there is no local path. Copy the relative path or the GitHub link instead.`);
      return;
    }
  }
  const lines = targets.map(t => {
    if (kind === 'relative') {
      return t.path;
    }
    return kind === 'local' ? vscode.Uri.joinPath(vscode.Uri.file(root!), t.path).fsPath : githubFileUrl(s.pr.url, t.removed ? s.pr.baseSha : s.pr.headSha, t.path, t.folder);
  });
  await vscode.env.clipboard.writeText(lines.join('\n'));
  void vscode.window.setStatusBarMessage(lines.length === 1 ? `Copied ${lines[0]}` : `Copied ${lines.length} paths`, 3000);
}

/**
 * Marks every file in a folder, at any depth. From the Review panel the folder is the node; from
 * the Command Palette it is picked from every folder with changed files, notebooks and others
 * together, which also works in the list layout.
 */
async function setFolderViewed(node: Node | undefined, viewed: boolean): Promise<void> {
  const s = state.session;
  if (!s) {
    return;
  }
  let paths = node ? nodePaths(node) : undefined;
  if (!paths) {
    const count = (files: string[]) => files.filter(p => state.isViewed(p)).length;
    const folders = allFolders(s.files.map(f => f.filename))
      .filter(f => (viewed ? count(f.files) < f.files.length : count(f.files) > 0));
    if (!folders.length) {
      void vscode.window.showInformationMessage(viewed ? 'Every folder is already marked viewed.' : 'No folder has files marked viewed.');
      return;
    }
    const picked = await vscode.window.showQuickPick(
      folders.map(f => ({
        label: `$(folder) ${f.path}`,
        description: `${count(f.files)}/${f.files.length} viewed`,
        files: f.files,
      })),
      { placeHolder: viewed ? 'Mark every file in a folder as viewed' : 'Unmark every file in a folder' },
    );
    paths = picked?.files;
  }
  if (paths?.length) {
    await state.setViewed(paths, viewed);
  }
}

/**
 * Jumps to one of the viewer's pending comments: the one clicked in the Review panel, or one picked
 * from a searchable list of them all (what each says, and where).
 */
async function goToPendingComment(comment?: PendingComment): Promise<void> {
  if (!state.session) {
    return;
  }
  let target = comment;
  if (!target) {
    const all = pendingInOrder(state);
    if (!all.length) {
      void vscode.window.showInformationMessage('You have no pending comments on this pull request.');
      return;
    }
    const picked = await vscode.window.showQuickPick(
      all.map(c => ({ label: `$(${c.reply ? 'comment' : 'edit'}) ${c.preview}`, description: c.where, detail: c.path, comment: c })),
      { placeHolder: `Your ${all.length} pending comment${all.length === 1 ? '' : 's'}: pick one to jump to it`, matchOnDescription: true, matchOnDetail: true },
    );
    target = picked?.comment;
  }
  if (!target) {
    return;
  }
  const view = vscode.workspace.getConfiguration('nbreview').get<string>('defaultView', 'visual');
  if (view === 'text') {
    if (state.entry(target.path)) {
      await text.openDiff(target.path, target.docLine && { side: target.docLine.side, docLine: target.docLine.line });
    } else {
      await text.openFileDiff(target.path);
    }
    return;
  }
  await visual.showThread(target.path, target.threadId);
}

/** Opens the next file not marked viewed, in the panel's order, after the given one. */
async function nextFile(arg?: vscode.Uri | string): Promise<void> {
  const order = reviewOrder(state);
  const current = reviewPath(arg);
  const from = current ? order.indexOf(current) : -1;
  const rest = [...order.slice(from + 1), ...order.slice(0, from + 1)].filter(p => p !== current);
  const next = rest.find(p => !state.isViewed(p));
  if (!next) {
    const choice = await vscode.window.showInformationMessage('Every file is marked viewed.', 'Submit review');
    if (choice) {
      await vscode.commands.executeCommand('nbreview.submitReview');
    }
    return;
  }
  await vscode.commands.executeCommand('nbreview.openNotebook', next);
}

function updateStatus(): void {
  const s = state.session;
  if (!s) {
    status.hide();
    treeView.badge = undefined;
    treeView.description = undefined;
    return;
  }
  const n = state.pendingCount();
  status.text = `$(notebook) #${s.pr.number}${n ? ` · ${n} pending` : ''}`;
  status.tooltip = n ? `Submit your notebook review on #${s.pr.number}` : `Reviewing ${s.pr.title}`;
  status.command = 'nbreview.submitReview';
  status.show();
  treeView.badge = n ? { value: n, tooltip: `${n} pending review comment${n === 1 ? '' : 's'}` } : undefined;
  treeView.description = `${s.pr.owner}/${s.pr.repo}`;
}

// --- Opening a pull request --------------------------------------------------------------------

function run(cmd: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { cwd, timeout: 10_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout.trim()))),
  );
}

/**
 * A GitHub token: the GitHub CLI's login, then VS Code's GitHub sign-in. Without `interactive`
 * nobody is asked to sign in, and undefined means "not signed in".
 */
async function getToken(interactive: true): Promise<string>;
async function getToken(interactive: boolean): Promise<string | undefined>;
async function getToken(interactive: boolean): Promise<string | undefined> {
  if (vscode.workspace.getConfiguration('nbreview').get<boolean>('useGhCli', true)) {
    try {
      const token = await run('gh', ['auth', 'token']);
      if (token) {
        return token;
      }
    } catch {
      // gh not installed or not signed in: fall back to VS Code's GitHub sign-in.
    }
  }
  const auth = await vscode.authentication.getSession('github', ['repo'], interactive ? { createIfNone: true } : { silent: true });
  return auth?.accessToken;
}

async function currentRepo(): Promise<RepoRef | undefined> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!folder) {
    return undefined;
  }
  try {
    const remote = await run('git', ['remote', 'get-url', 'origin'], folder);
    const m = /github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/.exec(remote);
    if (!m) {
      return undefined;
    }
    const branch = await run('git', ['branch', '--show-current'], folder).catch(() => undefined);
    return { owner: m[1], repo: m[2], branch };
  } catch {
    return undefined;
  }
}

function parsePrInput(input: string, fallback?: { owner: string; repo: string }): { owner: string; repo: string; number: number } | undefined {
  const url = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(input);
  if (url) {
    return { owner: url[1], repo: url[2], number: Number(url[3]) };
  }
  const short = /^([^/\s]+)\/([^#\s]+)#(\d+)$/.exec(input.trim());
  if (short) {
    return { owner: short[1], repo: short[2], number: Number(short[3]) };
  }
  const num = /^#?(\d+)$/.exec(input.trim());
  if (num && fallback) {
    return { ...fallback, number: Number(num[1]) };
  }
  return undefined;
}

/**
 * Counts the pull requests asked for (and closes). A load that ends after a newer one was asked
 * for is dropped: the reopen of the last pull request at start-up can take a while, and mustn't
 * replace one the reviewer opened meanwhile.
 */
let opens = 0;

async function openPr(arg?: string, focus = true): Promise<void> {
  let input = arg;
  if (!input) {
    input = await pickPullRequest(prList, text => {
      const stack = parseStackRef(text);
      if (stack) {
        return `${stack.owner}/${stack.repo} stack ${stack.number}`;
      }
      const ref = parsePrInput(text, prList.repo);
      return ref && `${ref.owner}/${ref.repo}#${ref.number}`;
    });
  }
  if (!input) {
    return;
  }
  const stackRef = parseStackRef(input);
  if (stackRef) {
    const stack = await new GitHub(await getToken(true)).getStackByNumber(stackRef.owner, stackRef.repo, stackRef.number);
    const layer = firstLayer(stack.prs);
    if (!layer) {
      void vscode.window.showErrorMessage(`Stack ${stackRef.number} of ${stackRef.owner}/${stackRef.repo} has no pull requests.`);
      return;
    }
    input = `${stackRef.owner}/${stackRef.repo}#${layer.number}`;
  }
  const target = parsePrInput(input, prList.repo ?? (await currentRepo()));
  if (!target) {
    void vscode.window.showErrorMessage(`Couldn't read a pull request from "${input}".`);
    return;
  }
  const ticket = ++opens;
  const gh = new GitHub(await getToken(true));
  let session: ReviewSession | undefined;
  const title = `Loading #${target.number}`;
  await vscode.window.withProgress({ location: { viewId: 'nbreview.prs' }, title }, () =>
    vscode.window.withProgress({ location: { viewId: 'nbreview.files' }, title }, () =>
      vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Notebook review' }, async progress => {
        session = await ReviewSession.load(gh, target.owner, target.repo, target.number, msg => progress.report({ message: msg }));
      }),
    ),
  );
  if (ticket !== opens) {
    return;
  }
  const key = `${target.owner}/${target.repo}#${target.number}`;
  await ctx.globalState.update('lastPr', key);
  await ctx.globalState.update('activePr', key);
  await vscode.commands.executeCommand('setContext', 'nbreview.active', true);
  state.setSession(session);
  if (focus) {
    // Show the Overview, so the editor area isn't empty after the pull request loads. A refresh
    // or the reopen after a reload passes focus = false and leaves the tabs as they are.
    overview.open();
    await vscode.commands.executeCommand('nbreview.files.focus');
  }
}

/**
 * Opens another layer of the open pull request's stack. From a review page it shows the same
 * file if that layer changes it, else the layer's first file not marked viewed, else its
 * Overview; from the Overview it shows the layer's Overview.
 */
async function openStackPr(number: number, fromPath?: string): Promise<void> {
  const s = state.session;
  if (!s) {
    return;
  }
  await openPr(`${s.pr.owner}/${s.pr.repo}#${number}`, !fromPath);
  if (!fromPath || state.session?.pr.number !== number) {
    return;
  }
  const path = landingPath(reviewOrder(state), p => state.isViewed(p), fromPath);
  if (path) {
    await vscode.commands.executeCommand('nbreview.openNotebook', path);
  } else {
    overview.open();
  }
}

// --- Submitting --------------------------------------------------------------------------------

export interface SubmitRequest {
  event: ReviewEvent;
  body: string;
}

/** Why Approve and Request changes are greyed out on the viewer's own pull request (GitHub refuses both). */
const OWN_PR_NOTES: Partial<Record<ReviewEvent, string>> = {
  APPROVE: "You can't approve your own pull request.",
  REQUEST_CHANGES: "You can't request changes on your own pull request.",
};

/** Why a review can't be submitted as asked, or undefined when it can. */
function submitProblem(event: ReviewEvent, body: string): string | undefined {
  const pending = state.pendingCount();
  const ownPrNote = OWN_PR_NOTES[event];
  if (ownPrNote && state.viewerIsAuthor()) {
    return ownPrNote;
  }
  if (event === 'REQUEST_CHANGES' && !pending && !body.trim()) {
    return 'GitHub needs a summary or at least one comment to request changes.';
  }
  if (event === 'COMMENT' && !pending && !body.trim()) {
    return 'There is nothing to send yet: add a comment or write a summary.';
  }
  return undefined;
}

/**
 * One step: the summary is typed into the picker's input, and the item picked says how to submit
 * (Enter submits as a comment).
 */
async function submitInteractive(): Promise<void> {
  const s = state.session;
  if (!s) {
    return;
  }
  const n = state.pendingCount();
  const pendingText = n ? `${n} pending comment${n === 1 ? '' : 's'}` : 'no pending comments';
  type Item = vscode.QuickPickItem & { event: ReviewEvent };
  // A quick pick can't grey out an item, so on the viewer's own pull request the two GitHub
  // refuses say why, and picking one shows the reason instead of submitting.
  const own = (item: Item): Item =>
    state.viewerIsAuthor() && OWN_PR_NOTES[item.event]
      ? { ...item, description: 'Not available on your own pull request', detail: OWN_PR_NOTES[item.event] }
      : item;
  const items: Item[] = [
    { label: '$(comment) Comment', description: 'Send feedback without approving', event: 'COMMENT', alwaysShow: true },
    own({ label: '$(check) Approve', description: 'Approve the pull request', event: 'APPROVE', alwaysShow: true }),
    own({ label: '$(request-changes) Request changes', description: 'Ask for changes before merging', event: 'REQUEST_CHANGES', alwaysShow: true }),
  ];
  const picker = vscode.window.createQuickPick<Item>();
  picker.title = `Submit review on #${s.pr.number} · ${pendingText}`;
  picker.placeholder = 'Optional summary: type it here, then choose how to submit (Enter = Comment)';
  picker.items = items;
  picker.matchOnDescription = false;
  picker.ignoreFocusOut = true;
  const choice = await new Promise<SubmitRequest | undefined>(resolve => {
    picker.onDidAccept(() => {
      const item = picker.selectedItems[0] ?? picker.activeItems[0] ?? items[0];
      const problem = submitProblem(item.event, picker.value);
      if (problem) {
        picker.title = `$(warning) ${problem}`;
        return;
      }
      resolve({ event: item.event, body: picker.value.trim() });
      picker.hide();
    });
    const title = picker.title;
    picker.onDidChangeValue(() => (picker.title = title));
    picker.onDidHide(() => resolve(undefined));
    picker.show();
  });
  picker.dispose();
  if (choice) {
    await submit(choice).catch(() => undefined);
  }
}

/** Posts the pending comments as one review. Returns the review URL; throws if it failed. */
async function submit({ event, body }: SubmitRequest): Promise<string> {
  const s = state.session;
  if (!s) {
    throw new Error('No pull request is open.');
  }
  const problem = submitProblem(event, body);
  if (problem) {
    throw new Error(problem);
  }
  const verb = event === 'APPROVE' ? 'Approval' : event === 'REQUEST_CHANGES' ? 'Change request' : 'Review';
  try {
    const url = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Submitting review on #${s.pr.number}…` },
      () => s.gh.submitReview(s.pr, s.pendingReviewId, event, body),
    );
    void vscode.window.showInformationMessage(`${verb} submitted on #${s.pr.number}.`, 'Open on GitHub').then(open => {
      if (open) {
        void vscode.env.openExternal(vscode.Uri.parse(url));
      }
    });
    return url;
  } catch (e) {
    const message = `Submitting the review failed: ${e instanceof Error ? e.message : e}. Your pending comments are still in your review on GitHub.`;
    showError(e, message);
    throw new Error(message);
  } finally {
    await state.reloadThreads();
    void prList.refresh();
  }
}
