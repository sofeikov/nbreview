// The rendered diff of a Markdown or Quarto file in the workspace, outside a pull request: the
// review page, fed the two versions of a diff editor (a Git version, the index or the working
// tree). It opens next to a diff editor of such a file, follows the active one, and updates while
// either version changes. It has no comments. In `preview` mode the same panel is the preview of
// one Quarto file, which VS Code doesn't have: one column, next to the file's editor.
import * as vscode from 'vscode';
import { reviewPageHtml } from './pageHtml.ts';
import { versionName } from './paths.ts';
import { nextReveal, type RevealSearch } from './core/scrollSync.ts';
import { formulaParts } from './visualReview.ts';
import type { HostMessage, WebviewMessage } from './webview/protocol.ts';

/** The files the local diff renders. */
const RENDERED = /\.(md|markdown|qmd)$/i;
/** The files that get a preview. VS Code previews Markdown itself. */
const PREVIEWED = /\.qmd$/i;

/** The two versions of a file that a diff editor shows. */
interface Pair {
  original: vscode.Uri;
  modified: vscode.Uri;
}

/**
 * Whether a tab is a diff editor of a Markdown or Quarto file. The text diff of a pull request's
 * file (`nbreview:` and `nbreview-raw:`) has the review page instead.
 */
function isRenderedDiff(input: unknown): input is vscode.TabInputTextDiff {
  return input instanceof vscode.TabInputTextDiff
    && ![input.original, input.modified].some(u => u.scheme.startsWith('nbreview'))
    && (RENDERED.test(input.modified.path) || RENDERED.test(input.original.path));
}

export class LocalDiff implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private pair?: Pair;
  private ready = false;
  private timer?: ReturnType<typeof setTimeout>;
  /** Until this time, a diff tab opens the panel even when auto-open is off: a command asked for it. */
  private forceUntil = 0;
  /** Until this time, the editor's scroll events come from a scroll that the page asked for. */
  private editorSyncedUntil = 0;
  /** The lines below its target that the last reveal ended on (see `revealAt`). */
  private revealSlack = 0;
  private slackTimer?: ReturnType<typeof setTimeout>;
  /** The page's "Hide noise" switch, for this panel only. */
  private hideNoise = false;
  private viewModel?: Promise<typeof import('./viewModel.ts')>;
  /** The pair the page last got a model of. */
  private shown?: Pair;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly ctx: vscode.ExtensionContext, private readonly mode: 'diff' | 'preview') {
    this.disposables.push(
      vscode.workspace.onDidChangeTextDocument(e => this.onDocumentChanged(e.document.uri)),
      vscode.window.onDidChangeTextEditorVisibleRanges(e => this.onEditorScrolled(e.textEditor)),
      vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration('nbreview.formulaDiff') && void this.render()),
    );
    if (mode === 'preview') {
      this.disposables.push(
        vscode.window.onDidChangeActiveTextEditor(e => this.onActiveEditor(e)),
        vscode.commands.registerCommand('nbreview.showPreviewToSide', (uri?: vscode.Uri) => this.showPreview(uri)),
      );
      return;
    }
    this.disposables.push(
      vscode.window.tabGroups.onDidChangeTabs(e => {
        const tab = [...e.opened, ...e.changed].find(t => t.isActive && isRenderedDiff(t.input));
        if (tab) {
          this.onTab(tab);
        }
      }),
      vscode.commands.registerCommand('nbreview.showRenderedDiff', (uri?: vscode.Uri) => this.showForActiveTab(uri)),
      vscode.commands.registerCommand('nbreview.compareWithHead', (uri?: vscode.Uri) => this.compareWithHead(uri)),
      vscode.commands.registerCommand('nbreview.openChange', (...states: unknown[]) => this.openChange(states)),
    );
    // A diff of a Markdown file can be open already when VS Code starts.
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (tab) {
      this.onTab(tab);
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    clearTimeout(this.slackTimer);
    this.panel?.dispose();
    vscode.Disposable.from(...this.disposables).dispose();
  }

  private autoOpen(): boolean {
    return vscode.workspace.getConfiguration('nbreview').get<boolean>('autoOpen', true);
  }

  /** A diff tab became active: show it, if auto-open is on or the panel is already open. */
  private onTab(tab: vscode.Tab): void {
    if (!isRenderedDiff(tab.input)) {
      return;
    }
    if (!this.panel && !this.autoOpen() && Date.now() > this.forceUntil) {
      return;
    }
    this.show({ original: tab.input.original, modified: tab.input.modified }, tab.group);
  }

  /** Command: the rendered diff of the active diff editor, or of a file against `HEAD`. */
  private async showForActiveTab(uri?: vscode.Uri): Promise<void> {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (tab && isRenderedDiff(tab.input)) {
      this.show({ original: tab.input.original, modified: tab.input.modified }, tab.group);
      return;
    }
    await this.compareWithHead(uri);
  }

  /** Command from the Source Control view: the source diff, and the rendered diff next to it. */
  private async openChange(states: unknown[]): Promise<void> {
    this.forceUntil = Date.now() + 3000;
    await vscode.commands.executeCommand('git.openChange', ...states);
    // When the diff tab was already active, no tab event comes.
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (tab) {
      this.onTab(tab);
    }
  }

  /** Command: the source diff of a workspace file against `HEAD`, and the rendered diff next to it. */
  private async compareWithHead(uri?: vscode.Uri): Promise<void> {
    const target = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
    if (!target || target.scheme !== 'file' || !RENDERED.test(target.path)) {
      void vscode.window.showInformationMessage('Open a Markdown or Quarto file of the workspace first.');
      return;
    }
    // The URI the built-in Git extension uses for a file at a ref.
    const head = target.with({ scheme: 'git', query: JSON.stringify({ path: target.fsPath, ref: 'HEAD' }) });
    this.forceUntil = Date.now() + 3000;
    const name = target.path.slice(target.path.lastIndexOf('/') + 1);
    await vscode.commands.executeCommand('vscode.diff', head, target, `${name} (HEAD ↔ Working Tree)`);
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (tab) {
      this.onTab(tab);
    }
  }

  /** Command: the preview of a Quarto file, next to its editor. */
  private showPreview(uri?: vscode.Uri): void {
    const target = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
    if (!target || !PREVIEWED.test(target.path)) {
      void vscode.window.showInformationMessage('Open a Quarto (.qmd) file first.');
      return;
    }
    this.show({ original: target, modified: target }, vscode.window.tabGroups.activeTabGroup);
  }

  /** An open preview follows the active Quarto editor, as VS Code's Markdown preview does. */
  private onActiveEditor(editor: vscode.TextEditor | undefined): void {
    const uri = editor?.document.uri;
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (!this.panel || !uri || !PREVIEWED.test(uri.path) || tab?.input instanceof vscode.TabInputTextDiff || uri.toString() === this.pair?.modified.toString()) {
      return;
    }
    this.show({ original: uri, modified: uri }, undefined, false);
  }

  /** Shows a pair in the panel, next to the editor in `group`; without `reveal`, a hidden panel stays hidden. */
  private show(pair: Pair, group: vscode.TabGroup | undefined, reveal = true): void {
    const same = !!this.pair && this.pair.original.toString() === pair.original.toString() && this.pair.modified.toString() === pair.modified.toString();
    this.pair = pair;
    if (!this.panel) {
      this.panel = this.createPanel();
    } else if (!reveal) {
      // Leave the panel where it is.
    } else if (group && this.panel.viewColumn === group.viewColumn) {
      // Don't cover the source diff: move next to it.
      this.panel.reveal(vscode.ViewColumn.Beside, true);
    } else if (!this.panel.visible) {
      this.panel.reveal(this.panel.viewColumn, true);
    }
    this.panel.title = `${this.mode === 'preview' ? 'Preview' : 'Rendered'}: ${this.relativePath(pair.modified).split('/').pop()}`;
    if (!same) {
      void this.render();
    }
  }

  private createPanel(): vscode.WebviewPanel {
    const dist = vscode.Uri.joinPath(this.ctx.extensionUri, 'dist');
    const panel = vscode.window.createWebviewPanel(
      this.mode === 'preview' ? 'nbreview.preview' : 'nbreview.localDiff',
      this.mode === 'preview' ? 'Preview' : 'Rendered diff',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [dist], enableFindWidget: true },
    );
    panel.iconPath = vscode.Uri.joinPath(this.ctx.extensionUri, 'media', 'icon.svg');
    this.ready = false;
    panel.webview.html = reviewPageHtml(panel.webview, dist, '');
    panel.webview.onDidReceiveMessage((msg: WebviewMessage) => this.handle(msg).catch(e => this.post({ type: 'error', message: e instanceof Error ? e.message : String(e) })));
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.pair = undefined;
      this.shown = undefined;
      this.ready = false;
    });
    return panel;
  }

  private async handle(msg: WebviewMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
        this.ready = true;
        await this.render();
        return;
      case 'setHideNoise':
        this.hideNoise = msg.on;
        await this.render();
        return;
      case 'openTextDiff':
        if (this.pair && this.mode === 'preview') {
          await this.revealSource(this.pair.modified);
        } else if (this.pair) {
          await this.revealSourceDiff(this.pair);
        }
        return;
      case 'scrolledToLine':
        this.revealInEditor(msg.line);
        return;
      case 'openExternal':
        if (/^https?:\/\//.test(msg.url)) {
          await vscode.env.openExternal(vscode.Uri.parse(msg.url));
        }
        return;
    }
  }

  /** Focuses the editor of a previewed file: the one already open, else one in another group than the page's. */
  private async revealSource(uri: vscode.Uri): Promise<void> {
    const open = vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === uri.toString() && e.viewColumn !== undefined);
    const page = this.panel?.viewColumn;
    const column = open?.viewColumn ?? (page === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One);
    await vscode.window.showTextDocument(uri, { viewColumn: column });
  }

  /** Shows the diff editor of a pair: its tab if one is open, else a new one. */
  private async revealSourceDiff(pair: Pair): Promise<void> {
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (tab.input instanceof vscode.TabInputTextDiff && tab.input.original.toString() === pair.original.toString() && tab.input.modified.toString() === pair.modified.toString()) {
          // The same URIs again bring the open diff tab forward in its group.
          await vscode.commands.executeCommand('vscode.diff', pair.original, pair.modified, tab.label, { viewColumn: group.viewColumn });
          return;
        }
      }
    }
    await vscode.commands.executeCommand('vscode.diff', pair.original, pair.modified, `${this.relativePath(pair.modified).split('/').pop()} (${versionLabel(pair.original)} ↔ ${versionLabel(pair.modified)})`);
  }

  /** Renders the page again when one of its versions changes, after a pause in the typing. */
  private onDocumentChanged(uri: vscode.Uri): void {
    const pair = this.pair;
    if (!pair || !this.panel || (uri.toString() !== pair.original.toString() && uri.toString() !== pair.modified.toString())) {
      return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.render(), 300);
  }

  private scrollSync(): boolean {
    return vscode.workspace.getConfiguration('nbreview').get<boolean>('scrollSync', true);
  }

  /** The source editor scrolled: the page shows the same line at its top. */
  private onEditorScrolled(editor: vscode.TextEditor): void {
    const pair = this.pair;
    if (!pair || !this.panel || !this.ready || !this.scrollSync() || Date.now() < this.editorSyncedUntil || editor.document.uri.toString() !== pair.modified.toString()) {
      return;
    }
    this.post({ type: 'scrollToLine', line: editor.visibleRanges[0]?.start.line ?? 0 });
  }

  /** The reader scrolled the page: the source editor shows the same line at its top. */
  private revealInEditor(line: number): void {
    const pair = this.pair;
    if (!pair || !this.scrollSync() || !Number.isFinite(line)) {
      return;
    }
    const target = Math.max(0, Math.floor(line));
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.uri.toString() === pair.modified.toString()) {
        this.revealAt(editor, target);
      }
    }
  }

  /**
   * Puts a line at the top of an editor. The editor keeps some rows above a revealed line, so the
   * reveal is checked and corrected (`nextReveal`). It starts from the correction the last one
   * ended on, which is usually right.
   */
  private revealAt(editor: vscode.TextEditor, target: number): void {
    clearTimeout(this.slackTimer);
    const search: RevealSearch = { target, line: target + this.revealSlack, steps: 0 };
    const reveal = (line: number, final: boolean) => {
      this.editorSyncedUntil = Date.now() + 200;
      const at = Math.max(0, Math.min(line, editor.document.lineCount - 1));
      editor.revealRange(new vscode.Range(at, 0, at, 0), vscode.TextEditorRevealType.AtTop);
      if (final) {
        this.revealSlack = line - target;
        return;
      }
      this.slackTimer = setTimeout(() => {
        const ranges = editor.visibleRanges;
        const top = ranges[0]?.start.line;
        const bottom = ranges[ranges.length - 1]?.end.line ?? 0;
        // At the start or the end of the file the editor can't scroll further, which says nothing.
        if (top === undefined || top === 0 || bottom >= editor.document.lineCount - 1) {
          return;
        }
        let blank = true;
        for (let l = top + 1; l < target && blank; l++) {
          blank = editor.document.lineAt(l).isEmptyOrWhitespace;
        }
        const next = nextReveal(search, top, blank);
        if (next) {
          reveal(next.line, next.final);
        } else {
          this.revealSlack = (top > target ? search.below ?? target : search.line) - target;
        }
      }, 100);
    };
    reveal(search.line, false);
  }

  /** The path of a version in its workspace folder (a Git version has the working-tree file's path). */
  private relativePath(uri: vscode.Uri): string {
    return vscode.workspace.asRelativePath(vscode.Uri.file(uri.fsPath), false);
  }

  private async render(): Promise<void> {
    const pair = this.pair;
    if (!pair || !this.panel || !this.ready) {
      return;
    }
    const vm = await (this.viewModel ??= import('./viewModel.ts'));
    const preview = this.mode === 'preview';
    const [base, head] = preview ? await readText(pair.modified).then(t => [t, t]) : await Promise.all([readText(pair.original), readText(pair.modified)]);
    // Both versions read the project, bibliography and included files from the working tree,
    // relative to the workspace folder (or, outside one, the file's own folder).
    const file = vscode.Uri.file(pair.modified.fsPath);
    const folder = vscode.workspace.getWorkspaceFolder(file)?.uri ?? vscode.Uri.joinPath(file, '..');
    const path = file.path.slice(folder.path.replace(/\/$/, '').length + 1);
    const read = async (p: string) => new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder, p)));
    const [baseCtx, headCtx] = preview
      ? await vm.loadQuartoContext(path, head, read).then(c => [c, c])
      : await Promise.all([vm.loadQuartoContext(path, base, read), vm.loadQuartoContext(path, head, read)]);
    // A newer pair replaced this one while the files were read.
    if (pair !== this.pair) {
      return;
    }
    const labels = preview ? { base: '', head: '', preview } : { base: versionLabel(pair.original), head: versionLabel(pair.modified) };
    const model = vm.buildLocalViewModel(this.relativePath(pair.modified), base, head, labels, { hideNoise: this.hideNoise, formulaParts: formulaParts(), quarto: { base: baseCtx, head: headCtx } });
    const first = !this.shown || this.shown.original.toString() !== pair.original.toString() || this.shown.modified.toString() !== pair.modified.toString();
    this.shown = pair;
    this.post({ type: 'model', model });
    // A new file starts where its source editor is. A diff editor that has just opened, or come
    // back to the front, gives the cursor's place or its old one at first and sends no event when
    // it settles, so its place is read again a little later.
    if (first) {
      for (const ms of [0, 150, 500]) {
        setTimeout(() => {
          const editor = this.pair === pair && vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === pair.modified.toString());
          if (editor) {
            this.onEditorScrolled(editor);
          }
        }, ms);
      }
    }
  }

  private post(msg: HostMessage): void {
    void this.panel?.webview.postMessage(msg);
  }
}

/** The text of a version, or undefined when there is none (a file added or deleted). */
async function readText(uri: vscode.Uri): Promise<string | undefined> {
  try {
    return (await vscode.workspace.openTextDocument(uri)).getText();
  } catch {
    return undefined;
  }
}

/** A short name of one version: `HEAD`, `Index`, `Working tree` or a short commit. */
function versionLabel(uri: vscode.Uri): string {
  return versionName(uri.scheme, uri.query);
}
