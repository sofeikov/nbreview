// What the editor tabs show, for the pages that are put back after a reload or an update.
import * as vscode from 'vscode';

/** Whether a group shows a webview tab of this view type (VS Code prefixes it with the extension's id). */
export function shownWebviewTab(viewType: string): boolean {
  return vscode.window.tabGroups.all.some(g => g.activeTab?.input instanceof vscode.TabInputWebview && g.activeTab.input.viewType.endsWith(viewType));
}
