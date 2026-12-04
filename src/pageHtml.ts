// The HTML of the review page, for a pull request's file or a local diff: the page script and its
// stylesheets, under a policy that lets only scripts with the page's nonce run.
import * as vscode from 'vscode';

export function reviewPageHtml(webview: vscode.Webview, dist: vscode.Uri, nbPath: string): string {
  const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
  const uri = (...p: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(dist, ...p)).toString();
  const csp = [
    `default-src 'none'`,
    `img-src ${webview.cspSource} https: data:`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `font-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`,
    // The page fetches Mermaid's script itself (see webview/mermaid.ts).
    `connect-src ${webview.cspSource}`,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri('katex', 'katex.min.css')}">
<link rel="stylesheet" href="${uri('webview.css')}">
<link rel="stylesheet" href="${uri('stack.css')}">
</head>
<body data-path="${escapeAttr(nbPath)}" data-mermaid="${uri('mermaid.js')}">
<div id="app"><div class="loading">Loading…</div></div>
<script nonce="${nonce}" src="${uri('webview.js')}"></script>
</body>
</html>`;
}

function escapeAttr(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}
