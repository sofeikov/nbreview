// The rendered diff of a Markdown or Quarto file in the workspace, outside a pull request: the
// review page, fed the two versions of a diff editor (a Git version, the index or the working
// tree). It opens next to a diff editor of such a file, follows the active one, and updates while
// either version changes. It has no comments. In `preview` mode the same panel is the preview of
// one Quarto file, which VS Code doesn't have: one column, next to the file's editor. A Quarto file
// can be built with Quarto (localBuild.ts), and the page then shows what it computes.
import * as vscode from 'vscode';
import { canBuild, type BuildSide, type LocalQuartoBuilds } from './localBuild.ts';
import { OutputScripts } from './outputScripts.ts';
import { reviewPageHtml } from './pageHtml.ts';
import { versionName } from './paths.ts';
import { nextReveal, type RevealSearch } from './core/scrollSync.ts';
import { formulaParts } from './visualReview.ts';
import type { QuartoRun } from './core/quartoRun.ts';
import type { HostMessage, PanelState, QuartoState, Side, WebviewMessage } from './webview/protocol.ts';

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
  private staleTimer?: ReturnType<typeof setTimeout>;
  /** A render for an edit is running, and another edit came during it (see `renderLatest`). */
  private rendering = false;
  private again = false;
  /** Models sent to the page that it hasn't drawn yet: each one's wait ends when it says `drawn`. */
  private undrawn: (() => void)[] = [];
  /** The page's "Hide noise" switch, for this panel only. */
  private hideNoise = false;
  private viewModel?: Promise<typeof import('./viewModel.ts')>;
  /** The pair the page last got a model of. */
  private shown?: Pair;
  /** Short-lived cache of Quarto project/bibliography/include reads so live typing doesn't hit disk twice per edit. */
  private readonly supportFiles = new Map<string, { at: number; value: Promise<string | undefined> }>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly scripts: OutputScripts;

  constructor(private readonly ctx: vscode.ExtensionContext, private readonly mode: 'diff' | 'preview', private readonly builds: LocalQuartoBuilds) {
    this.scripts = new OutputScripts(ctx.globalStorageUri.fsPath);
    this.disposables.push(
      vscode.window.registerWebviewPanelSerializer(this.viewType(), { deserializeWebviewPanel: panel => this.revive(panel) }),
      vscode.window.tabGroups.onDidChangeTabs(() => this.checkStaleTabs()),
      vscode.window.tabGroups.onDidChangeTabGroups(() => this.checkStaleTabs()),
      { dispose: () => clearTimeout(this.staleTimer) },
      // A new result redraws the page; a build that moves on only changes its state.
      builds.onDidChange(e => void (e.results ? this.render() : this.refreshState())),
      vscode.workspace.onDidChangeTextDocument(e => this.onDocumentChanged(e.document.uri)),
      vscode.workspace.onDidSaveTextDocument(() => this.supportFiles.clear()),
      vscode.window.onDidChangeTextEditorVisibleRanges(e => this.onEditorScrolled(e.textEditor)),
      vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration('nbreview.formulaDiff') && void this.render()),
    );
    // A panel left by the version before an update in place is replaced (see replaceStaleTabs).
    this.checkStaleTabs();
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
  private show(pair: Pair, group: vscode.TabGroup | undefined, reveal = true, column?: vscode.ViewColumn): void {
    const same = !!this.pair && this.pair.original.toString() === pair.original.toString() && this.pair.modified.toString() === pair.modified.toString();
    this.pair = pair;
    if (!this.panel) {
      // A tab of this kind left by a reload or an update (replaced by this one) gives the place.
      this.panel = this.createPanel(column ?? this.tabColumn());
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

  private viewType(): string {
    return this.mode === 'preview' ? 'nbreview.preview' : 'nbreview.localDiff';
  }

  private createPanel(column = vscode.ViewColumn.Beside): vscode.WebviewPanel {
    const dist = vscode.Uri.joinPath(this.ctx.extensionUri, 'dist');
    const panel = vscode.window.createWebviewPanel(
      this.viewType(),
      this.mode === 'preview' ? 'Preview' : 'Rendered diff',
      { viewColumn: column, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [dist, ...(vscode.workspace.workspaceFolders ?? []).map(f => f.uri)], enableFindWidget: true },
    );
    return this.setUp(panel);
  }

  /**
   * A panel of a window that was reloaded, or of the extension before an update in place: it
   * shows the file of the diff or Quarto editor on screen, and goes when there is none. Without
   * this, the old panel stays on screen and no longer answers.
   */
  private async revive(panel: vscode.WebviewPanel): Promise<void> {
    let gone = false;
    const sub = panel.onDidDispose(() => {
      gone = true;
    });
    // A reloaded window can show its panels before its text editors: wait a little for them.
    let pair = this.panel ? undefined : this.pairOnScreen();
    for (let i = 0; !pair && !this.panel && !gone && i < 6; i++) {
      await new Promise(resolve => setTimeout(resolve, 500));
      pair = this.pairOnScreen();
    }
    sub.dispose();
    if (gone) {
      return;
    }
    if (this.panel || !pair) {
      panel.dispose();
      return;
    }
    this.panel = this.setUp(panel);
    this.pair = pair;
    this.panel.title = `${this.mode === 'preview' ? 'Preview' : 'Rendered'}: ${this.relativePath(pair.modified).split('/').pop()}`;
  }

  /** The file of the diff editor (or, for the preview, the Quarto editor) on screen, if there is one. */
  private pairOnScreen(): Pair | undefined {
    if (this.mode === 'preview') {
      const doc = vscode.window.visibleTextEditors.map(e => e.document).find(d => PREVIEWED.test(d.uri.path) && d.uri.scheme === 'file');
      return doc && { original: doc.uri, modified: doc.uri };
    }
    const groups = [vscode.window.tabGroups.activeTabGroup, ...vscode.window.tabGroups.all];
    const input = groups.map(g => g.activeTab?.input).find(isRenderedDiff);
    return input && { original: input.original, modified: input.modified };
  }

  /** The column of a tab of this panel's kind, if there is one. */
  private tabColumn(): vscode.ViewColumn | undefined {
    return vscode.window.tabGroups.all.find(g => g.tabs.some(t => t.input instanceof vscode.TabInputWebview && t.input.viewType.endsWith(this.viewType())))?.viewColumn;
  }

  private checkStaleTabs(): void {
    clearTimeout(this.staleTimer);
    // A tab restored with the window goes to the serializer as soon as it is shown; this leaves
    // time for that before a tab nobody owns counts as stale.
    this.staleTimer = setTimeout(() => void this.replaceStaleTabs(), 2000);
  }

  /**
   * After an update with Restart Extensions, a panel that was open keeps the old version's page,
   * which nothing answers any more: VS Code hands the serializer only the tabs restored with the
   * window. A tab of this panel's kind that isn't this panel is such a page (there is one panel of
   * each kind), so it is closed, and the panel opened again for the file on screen. A hidden tab
   * counts only when this panel is open: without it, the tab may be one restored with the window,
   * which goes to the serializer when it is shown.
   */
  private async replaceStaleTabs(): Promise<void> {
    const panel = this.panel;
    const stale: vscode.Tab[] = [];
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (!(tab.input instanceof vscode.TabInputWebview) || !tab.input.viewType.endsWith(this.viewType())) {
          continue;
        }
        const here = !!panel && panel.viewColumn === group.viewColumn;
        // This panel is the shown tab of its group when it is visible; a hidden tab of its group may be it.
        const ours = here && (panel!.visible ? tab.isActive : !tab.isActive);
        if (!ours && (tab.isActive || panel)) {
          stale.push(tab);
        }
      }
    }
    if (!stale.length) {
      return;
    }
    // The new panel goes where the shown one was.
    const column = stale.find(t => t.isActive)?.group.viewColumn;
    await vscode.window.tabGroups.close(stale, true);
    const pair = this.panel ? undefined : this.pairOnScreen();
    if (pair) {
      this.show(pair, undefined, true, column);
    }
  }

  private setUp(panel: vscode.WebviewPanel): vscode.WebviewPanel {
    const dist = vscode.Uri.joinPath(this.ctx.extensionUri, 'dist');
    // The workspace folders, for the images of a document; one outside them shows none.
    panel.webview.options = { enableScripts: true, localResourceRoots: [dist, ...(vscode.workspace.workspaceFolders ?? []).map(f => f.uri)] };
    panel.iconPath = vscode.Uri.joinPath(this.ctx.extensionUri, 'media', 'icon.svg');
    this.ready = false;
    // A new page draws none of the models sent to the old one.
    this.undrawn.splice(0).forEach(done => done());
    panel.webview.html = reviewPageHtml(panel.webview, dist, '');
    panel.webview.onDidReceiveMessage((msg: WebviewMessage) => this.handle(msg).catch(e => this.post({ type: 'error', message: e instanceof Error ? e.message : String(e) })));
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.pair = undefined;
      this.shown = undefined;
      this.ready = false;
      this.undrawn.splice(0).forEach(done => done());
    });
    return panel;
  }

  private async handle(msg: WebviewMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
        this.ready = true;
        await this.render();
        return;
      case 'drawn':
        this.undrawn.shift()?.();
        return;
      case 'buildQuarto':
        await this.buildQuarto();
        return;
      case 'clearQuarto':
        await this.builds.remove(this.buildSides().map(s => s.uri));
        return;
      case 'outputScripts':
        // Only a built Quarto document has outputs with scripts.
        if (this.buildSides().length && Array.isArray(msg.scripts)) {
          await Promise.all(msg.scripts.slice(0, 20).map(async script => this.post({ type: 'outputScript', url: script.url, ...await this.scripts.get(script) })));
        }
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

  /** The versions of the page's file that can be built, with their side: none for a file that isn't Quarto. */
  private buildSides(): (BuildSide & { side: Side })[] {
    const pair = this.pair;
    if (!pair || !PREVIEWED.test(pair.modified.path)) {
      return [];
    }
    const sides: (BuildSide & { side: Side })[] = this.mode === 'preview'
      ? [{ uri: pair.modified, label: versionLabel(pair.modified), side: 'RIGHT' }]
      : [{ uri: pair.original, label: versionLabel(pair.original), side: 'LEFT' }, { uri: pair.modified, label: versionLabel(pair.modified), side: 'RIGHT' }];
    return sides.filter(s => canBuild(s.uri));
  }

  /**
   * Builds the page's Quarto file with Quarto at the versions it shows, after the user confirms:
   * a build runs the document's code on this computer.
   */
  private async buildQuarto(): Promise<void> {
    if (!vscode.workspace.isTrusted) {
      throw new Error('A Quarto build runs the document\'s code, which this window doesn\'t allow: it is in Restricted Mode.');
    }
    const all = this.buildSides();
    // The versions not built yet, or changed since; when every one is built, all of them again.
    const states = await Promise.all(all.map(async s => (await this.builds.state(s.uri, (await readText(s.uri)) ?? '')).status));
    const sides = states.every(st => st === 'built') ? all : all.filter((_s, i) => states[i] !== 'built');
    if (!sides.length) {
      return;
    }
    const command = vscode.workspace.getConfiguration('nbreview').get<string>('quarto.command', '').trim()
      || '"quarto render", through "uv run" when the project has a uv.lock';
    const pick = await vscode.window.showWarningMessage(
      `Build ${sides[0].uri.path.split('/').pop()} with Quarto?`,
      {
        modal: true,
        detail: `Quarto will run the document (${sides.map(s => s.label).join(' and ')}) to show what it computes: the values in its sentences, its tables and its figures.\n\n`
          + 'This runs the document\'s code on this computer and can take a while.\n\n'
          + 'The working-tree file is built as it is saved, from a copy next to it that is removed afterwards. A Git version is built from an export of the repository in the extension\'s storage. '
          + `Command: ${command}.`,
      },
      'Build',
    );
    if (pick === 'Build') {
      await this.builds.build(sides);
    }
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
    if (!pair || !this.panel) {
      return;
    }
    if (uri.toString() !== pair.original.toString() && uri.toString() !== pair.modified.toString()) {
      // Editing a supporting file (_quarto.yml, .bib, an include) invalidates its cached text.
      this.supportFiles.delete(uri.fsPath);
      return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.renderLatest(), 100);
  }

  /**
   * Renders for an edit. A render of a long file takes longer than the pause before it, so an
   * edit during a render waits for it and then renders once, with the latest text. A render ends
   * when the page has drawn its model: the page takes longer to draw a long file than the
   * extension takes to make one, and models sent faster than that would queue in the page.
   */
  private async renderLatest(): Promise<void> {
    if (this.rendering) {
      this.again = true;
      return;
    }
    this.rendering = true;
    try {
      await this.render();
    } finally {
      this.rendering = false;
    }
    if (this.again) {
      this.again = false;
      void this.renderLatest();
    }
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
    const first = !this.shown || this.shown.original.toString() !== pair.original.toString() || this.shown.modified.toString() !== pair.modified.toString();
    if (first) {
      this.supportFiles.clear();
    }
    const now = Date.now();
    const read = (p: string): Promise<string | undefined> => {
      const target = vscode.Uri.joinPath(folder, p);
      const cached = this.supportFiles.get(target.fsPath);
      if (cached && now - cached.at < 3000) {
        return cached.value;
      }
      const value = Promise.resolve(vscode.workspace.fs.readFile(target)).then(bytes => new TextDecoder().decode(bytes), () => undefined);
      this.supportFiles.set(target.fsPath, { at: now, value });
      return value;
    };
    const [baseCtx, headCtx] = preview
      ? await vm.loadQuartoContext(path, head, read).then(c => [c, c])
      : await Promise.all([vm.loadQuartoContext(path, base, read), vm.loadQuartoContext(path, head, read)]);
    // And what a Quarto build of each version computed, when the user has made one.
    const { state: quarto, runs } = await this.quartoState(base, head);
    if (baseCtx && runs.LEFT) {
      baseCtx.run = runs.LEFT;
    }
    if (headCtx && runs.RIGHT) {
      headCtx.run = runs.RIGHT;
    }
    // A newer pair replaced this one while the files were read.
    if (pair !== this.pair) {
      return;
    }
    // Images with relative paths come from the working tree, also on the old side of a diff.
    const imageBase = `${this.panel.webview.asWebviewUri(vscode.Uri.joinPath(file, '..')).toString().replace(/\/$/, '')}/`;
    const labels = preview ? { base: '', head: '', preview, imageBase } : { base: versionLabel(pair.original), head: versionLabel(pair.modified), imageBase };
    const model = vm.buildLocalViewModel(this.relativePath(pair.modified), base, head, labels, { hideNoise: this.hideNoise, formulaParts: formulaParts(), quarto: { base: baseCtx, head: headCtx } });
    this.shown = pair;
    this.post({ type: 'model', model, state: this.panelState(quarto) });
    const drawn = new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      // A page that doesn't answer (it is reloading) stops no render for long.
      const timer = setTimeout(() => {
        this.undrawn = this.undrawn.filter(d => d !== done);
        resolve();
      }, 3000);
      this.undrawn.push(done);
    });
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
    await drawn;
  }

  /** The Quarto builds of the page's versions, whose texts are `base` and `head`, and what they computed. */
  private async quartoState(base: string | undefined, head: string | undefined): Promise<{ state?: QuartoState; runs: Partial<Record<Side, QuartoRun>> }> {
    const sides = this.buildSides();
    const runs: Partial<Record<Side, QuartoRun>> = {};
    if (!sides.length) {
      return { runs };
    }
    const state: QuartoState = { sides: [], local: true };
    for (const s of sides) {
      const st = await this.builds.state(s.uri, (s.side === 'LEFT' ? base : head) ?? '');
      if (st.run) {
        runs[s.side] = st.run;
      }
      state.sides.push({ side: s.side, label: s.label, built: !!st.run, ...(st.status === 'stale' ? { stale: true } : {}), ...(st.error ? { error: st.error } : {}) });
      if (this.builds.isBuilding(s.uri) && this.builds.building) {
        state.building = this.builds.building;
      }
    }
    return { state, runs };
  }

  /** The page's toolbar state: only the Quarto build, as a local page has no pull request. */
  private panelState(quarto: QuartoState | undefined): PanelState {
    return { viewed: false, pending: 0, pendingList: [], pendingReview: false, comments: 'all', ...(quarto ? { quarto } : {}) };
  }

  /** Sends the page its toolbar state without a new model. */
  private sendState(quarto: QuartoState | undefined): void {
    this.post({ type: 'state', state: this.panelState(quarto) });
  }

  /** Sends the page the state of its Quarto builds again, without a new model. */
  private async refreshState(): Promise<void> {
    const pair = this.pair;
    if (!pair || !this.panel || !this.ready || !this.buildSides().length) {
      return;
    }
    const head = await readText(pair.modified);
    const base = this.mode === 'preview' ? head : await readText(pair.original);
    if (pair === this.pair) {
      this.sendState((await this.quartoState(base, head)).state);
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
