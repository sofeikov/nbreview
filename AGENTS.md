# Notes for coding agents

Notebook Review (`KonstantinSofeikov.nbreview`) is a VS Code extension for reviewing the Jupyter notebooks, and every other file, in a GitHub pull request. Comments made in it are ordinary GitHub review comments. README.md is the user documentation; this file explains how the code is put together, how to test it, and how changes ship.

## Commands

| Command | What it does |
|---|---|
| `npm run build` | esbuild bundles `src/extension.ts` into `dist/extension.js` and `src/webview/main.ts` into `dist/webview.js`, then copies the CSS, the KaTeX woff2 fonts and Mermaid (`dist/mermaid.js`). Minified, with no source maps. |
| `npm run typecheck` | `tsc` over `src`, `test` and `scripts`. Nothing is emitted. |
| `npm test` | esbuild bundles each `test/*.test.ts` into `out/test/` and runs them with `node --test`. Node can't run the `.ts` sources directly. |
| `npm run smoke` | The pre-release check of the packaged extension in a real VS Code. See [Testing](#testing). |
| `npm run e2e -- --repo owner/name [--keep]` | Drives the extension's session and state code (with a stand-in for the `vscode` module) against real GitHub, on a throwaway branch and draft PR it opens, then merges into a scratch branch (never `main`) and deletes. It leaves visible comments on the closed PR: use `sofeikov/nbreview` or another repository where that is fine. Never use a company repository. |
| `npm run package` | Builds `nbreview.vsix`. `.vscodeignore` excludes everything by default and lists only what ships. |
| `npm run bench -- …` | Compares the speed of a git ref with the working tree, with a 95% bootstrap confidence interval. Use it before claiming a speed-up. |
| `npm run demo` | Writes `out/demo/index.html`, the review page for `docs/demo/`, and `out/demo/overview.html`, the Overview of a made-up pull request, outside VS Code. The README screenshots come from them (headless Firefox, which as a snap can't read `/tmp`). |

## How it fits together

- **The core is in `src/core/`.** It is pure TypeScript with no VS Code API, and it is unit-tested in `test/core.test.ts`.
  - `notebook.ts` parses a notebook and records the raw JSON line of every source line. GitHub anchors comments to lines of the raw `.ipynb` file.
  - `reviewDoc.ts` builds the text form of a notebook used by the text diff.
  - `cellDiff.ts` matches cells (by id, then by content with an LCS) and diffs lines.
  - `patch.ts` works out which lines GitHub accepts comments on, from the patch.
  - `anchor.ts` decides where a notebook comment lands. A line comment is used when the line is in the diff; otherwise it becomes a file comment. It also handles the hidden marker `<!-- nbreview:{…} -->` that puts a thread back on its cell, suggestions re-encoded as notebook JSON lines, and the optional nbdev mapping.
  - `fileComments.ts` does the same for ordinary files.
  - `prStatus.ts` works out where a pull request stands from GitHub's checks, reviews and merge state, and the Overview's one-line verdict.
  - `stack.ts` is stacked pull requests: `chainFromPulls` finds the chain by branches where GitHub's Stacks API has no stack, `stackNeighbours` gives the layers the stepper goes to (merged ones skipped), `stackRows` folds a large stack around the current layer, and `landingPath` picks the file to open in the next layer. `GitHub.getStack` reads the Stacks API (`/stacks?pull_request=N`, API version 2026-03-10) and adds titles, the viewer's reviews and viewed files in one GraphQL query. The stepper and the map are `webview/stack.ts` with `media/stack.css`, on both pages; `openStackPr` in `extension.ts` opens a layer.
  - `navigate.ts` finds the review page's clicked name, line and notebook cell in a local file by their text, and recognises a GitHub remote URL.
  - `pyImports.ts` reads Python import statements: where an imported name comes from (`importTargets`, `importedName` for re-exports) and the files its module can be (`moduleFiles`). It is the only code intelligence of our own, for go to definition where the language server can't follow imports.
  - `quarto.ts` is Quarto's syntax as a markdown-it plugin (section numbers, cross-references, citations, callouts, code cells), ported from the author's mdiff extension, and the YAML front matter of Markdown and Quarto files. `quartoMarkdown` in `render.ts` uses it for `.qmd` files only; notebook cells and `.md` files keep plain Markdown.
  - `quartoRun.ts` reads what a Quarto document computed from the executed notebook Quarto keeps of it (`keep-ipynb`): the value of every inline expression (`user_expressions`) and the outputs of every cell. `RunCursor` hands them to the source by their text, in document order. `quarto.ts` puts them in place of its placeholders when a version's `QuartoContext` has a `run`, and `mdDiff.ts` compares them when both versions have one (`diffKey`), so a value that changed is marked where the source didn't.
  - `outputFrame.ts` makes the document of a frame for an output of a Quarto build that draws itself with scripts (a Plotly figure written as HTML): every script gets the page's nonce, and one the output loads by URL goes in as text (`frameScripts` lists them). `withoutRunIds` drops the random element ids of Plotly, Bokeh and Altair, so `outputsKey` says two runs of one figure are the same.
  - `formula.ts` diffs two LaTeX formulas part by part (ported from mdiff): it parses each into a small tree, aligns the trees and wraps each changed part in `\htmlClass{f-del}` or `\htmlClass{f-ins}`. `mdDiff.ts` uses it for a changed display formula (the rendered HTML goes on the token as `formulaHtml`, which `render.ts` puts in place under its other wrappers) and for inline formulas paired in a run of changes. `undefined` means the whole formula is marked.
  - `align.ts` keeps the two columns of a side-by-side Markdown diff level. `renderMarkdownDiff` returns the source lines of the blocks that match (`pairs`, in `CellVM.mdPairs`), `alignAnchors` picks the blocks to put level, and `alignColumns` in `webview/main.ts` puts a gap (`.md-gap`) before each and sets its height, again whenever a column changes height. A gap stops margins from collapsing, so `realign` measures after each change.
  - `range.ts` says what the review page compares: all changes, since the last review, or a run of commits (`resolveRange` gives the two commits, `pickCommits` does click and Shift-click). `VisualReview.range` holds one choice for every page of a pull request; until one is picked, a file that changed after the viewer's last review shows the changes since then. A range that ends before the head is read-only, because GitHub anchors review comments to the head.
  - `checks.ts` runs the hygiene checks on what a pull request adds: keys and passwords, local paths and, in notebooks, run order, stale, error and large outputs. Keys already on the base branch aren't reported, and keys are masked: a finding never carries one. `ReviewSession.findings` caches the result for each file (a notebook from its cells, another file from its patch), and both the review page and the Review panel use it. Tests build fake keys at run time, because GitHub's push protection refuses a file with a real-looking key.
- **`src/github.ts`** is a small GitHub client. GraphQL handles threads, the viewer's pending review, viewed flags, PR search and the Overview (status, people, timeline: `getOverview`). REST handles files, contents and single comments.
- **`src/session.ts`** holds everything known about the open PR. It has no VS Code API.
- **`src/state.ts`** (`ReviewState`) is the review in progress. Both views listen to its change events.
- **The views:**
  - `textReview.ts` is the text diff. VS Code's Comments API doesn't work inside notebook cells, so notebooks are shown as a virtual document (scheme `nbreview:`) in the diff editor. Other files use `nbreview-raw:`.
  - `visualReview.ts` and `src/webview/` are the review page, for every changed file: a webview with a CSP nonce, `retainContextWhenHidden`, and a panel serializer. The page's codicons are built into the page script from `src/webview/icons.json`.
  - `overview.ts`, `overviewModel.ts` and `src/webview/overview.ts` are the pull request Overview, opened from the Review panel's PR row: a second webview (`nbreview.overview`) with its own bundle, stylesheet (`media/overview.css`) and icon list (`src/webview/overviewIcons.json`). `overview.ts` also keeps the status shown on that row. The pencil next to its title changes the title (`GitHub.setPullRequestTitle`). Its merge box merges, marks ready for review, updates the branch and deletes it, always with an explicit confirm, and sends the head SHA it showed so GitHub refuses a merge of commits nobody saw. `src/webview/dom.ts` has the DOM helpers both pages share.
  - `webview/mermaid.ts` draws Mermaid diagrams on both pages: ```mermaid blocks of GitHub Markdown on the Overview, and code blocks that `render.ts` marks with `data-mermaid` (URI-encoded: DOMPurify drops an attribute with `-->`) on the review page. The library (`@mermaid-js/tiny`, copied to `dist/mermaid.js`) is large, so a page loads it only when it has a diagram, into a hidden about:blank frame: Mermaid measures labels in the document, and the pages' own classes (`label`, `node`…) would change them. The page fetches the script and puts it in the frame as text with its nonce (hence `connect-src` in the CSP), because the webview's service worker, which serves its files, doesn't serve that frame: a `src` works in a browser but not in VS Code. The SVG goes into a shadow root for the same reason as the frame.
  - `webview/frames.ts` draws those outputs on the review page, each in an `<iframe sandbox="allow-scripts">` with `srcdoc`: no `allow-same-origin`, so the pull request's scripts can't reach the page, its nonce'd scripts or `acquireVsCodeApi`. Keep it that way, and don't widen the page's `script-src` or `connect-src` for outputs: a `srcdoc` frame gets the page's policy, so the scripts carry the nonce, and `outputScripts.ts` in the extension downloads the ones loaded by URL (https only, checked against the output's `integrity`, kept in `globalStorage/scripts/`). The page's `message` listener ignores messages from these frames (`fromOutputFrame`, by their `null` origin: VS Code deletes `window.parent` in a webview, so the sender can't be compared with it), or a script could feed it a model. The page is built again on every refresh, so `parkFrames` and `placeFrames` move the frames out and back with `moveBefore`, which doesn't reload them.
  - `localDiff.ts` is the rendered diff of a Markdown or Quarto file without a pull request: the same page (`nbreview.localDiff`, HTML from `pageHtml.ts`) fed the two versions of a diff editor (`file:` and the Git extension's `git:` URIs), with `ViewModel.local` set and no `pr`, so the page hides its pull request controls and takes no comments. One panel follows the active diff editor of such a file and opens beside it by itself (`nbreview.autoOpen`). The text diffs of a pull request (`nbreview:` schemes) don't open it. The page and the source editor scroll together (`core/scrollSync.ts`): the new version's top-level blocks are marks with their first source line (`data-src`) and their top, and a line between two marks maps to a height between them (`scrollToLine` and `scrolledToLine` messages, each side ignoring the scroll events the other caused for 200 ms). A second instance in `preview` mode (`nbreview.preview`) is the preview of one `.qmd` file: both sides are the editor's text, `ViewModel.local.preview` is set, and the page shows one column without the diff controls.
  - `viewModel.ts` builds the page's data. A notebook gives one card per cell. Any other file is one cell (`id: 'file'`) in its language, or Markdown; its comments go through `planFileComment` (`kind: 'cell'` means the whole file). `mdDiff.ts` does the word-level diff of Markdown, `mdDoc.ts` adds a Markdown or Quarto file's front matter as a title block, and `webview/imageDiff.ts` the plot comparison.
- **The Quarto build** (`quartoBuild.ts`, experimental) is the only place that runs a pull request's code, so it starts only from the page's flask button, after a modal confirmation, and never in an untrusted workspace. For each version the page shows, it fetches that one commit from GitHub into `globalStorage/builds/owner/repo/sha/` (a real, shallow git checkout: the token goes to git in its environment, `GitHub.gitEnv`), runs `quarto render FILE --to gfm -M keep-ipynb:true -M freeze:false --no-execute-daemon` there, giving Quarto the file through a link in the temporary folder (Quarto leaves every file out of its project when any folder of the absolute path starts with a dot, and VS Code's storage is under `~/.config` on Linux: test a build from such a path, not from a scratch profile elsewhere) (through `uv run` when the project has a `uv.lock`, or the command in `nbreview.quarto.command`; without the daemon, Quarto's kernel would outlive the build and a cancel), reads the kept notebook and deletes the checkout, which with the project's environment can be gigabytes. Results are kept by commit and path in `globalStorage/renders/`: a commit is built once. Each side is built from its own checkout, so the old side never runs the new code. Don't build in the reviewer's clone, and don't start a build without the confirmation.
- **The local Quarto build** (`localBuild.ts`, experimental) is the same build for the local rendered diff and the preview, ported from mdiff, after the same confirmation. The working-tree file is built in its folder from a copy (`report.nbreview-1a2b3c4d.qmd`), with `--output-dir` in the temporary folder, so Quarto doesn't overwrite the user's output files; the copy, the kept notebook, a new `.quarto` and Quarto's change to `.gitignore` are undone when the build ends, and `local-pending.json` lets the next build undo them after a crash. A `git:` version is built in an export (`git archive`, or `checkout-index` for the index) in `globalStorage/local-builds/`. Results are kept by version (the text's hash, or the commit) in `globalStorage/local-runs/`. A cancel also kills Quarto's kernel, which starts a session of its own, by a mark in its environment.
- **Code navigation** (`navigation.ts`) uses VS Code's own language servers: it finds a workspace folder that clones the pull request's repository, matches the clicked line in that checkout, and asks `vscode.executeDefinitionProvider`, then `vscode.executeWorkspaceSymbolProvider` by name. Pylance doesn't analyse documents with our schemes (`nbreview:`) unless the user sets `python.analysis.supportAllPythonDocuments`, and even then only within one file, so the pull request's own versions can't be used.
  - A single definition in a file the pull request changes goes to the review page instead of an editor: `Navigator.toPage` maps its line to the pull request's head (`headLineOf`, `headCellOf`) and calls `onPage`, which `VisualReview.showOnPage` sets. The page gets `goTo` with a `PageSpot`, keeps that line unfolded, scrolls to it and marks the name. `VisualReview` keeps the Back stack, one per pull request and head commit, and sends the Back button's label in `PanelState.back`. Back is the `nbreview.back` command, bound to Alt+Left while a review page is active: VS Code's webview sends every key to the workbench too, so a key handler in the page would also run Go Back on Windows.
  - Without a clone, the files are copied from the pull request's head, one at a time as they are needed, to `globalStorage/copies/owner/repo/sha/`, and Pylance reads them there. A copy is outside the workspace: Pylance then finds other cells, the same file and installed libraries, but not imports between the repository's files (tested: a `pyrightconfig.json` in the copy doesn't help). When the language server finds nothing for a Python name, `pyImports.ts` follows its import to the module's file, also with a clone. Don't add the copy to the workspace: that changes the user's workspace and applies the pull request's `.vscode` settings and tasks.
- **The side panels:**
  - `tree.ts` is the Review panel, with Viewed checkboxes and a tree or list layout.
  - `prList.ts` is the Pull Requests panel, with the PR picker and badges.
- **`src/extension.ts`** wires everything up: commands, context keys and the status bar. The token comes from `gh auth token` first, then from VS Code's GitHub sign-in.

## Decisions to keep

- **Pending comments live on GitHub, in the viewer's pending review,** as on github.com. Nothing is kept locally. "Add single comment" posts at once and is hidden while a review is pending.
- **Comments made here carry a hidden marker** (`<!-- nbreview:{…} -->`) and a cell header. Editing the first comment of such a thread plans it again (`state.editComment`), so the header stays and a suggestion is encoded once. `parseBody` gives the reviewer's text with the suggestion decoded back to code. Replies and comments from github.com have no marker and are only text.
- **Commands must not write settings.** Right after an in-place update with Restart Extensions, VS Code runs the new code before it has registered the new settings, so writing one fails with "not a registered configuration". This shipped in 0.8.1. Keep UI choices in `globalState`, and treat settings as defaults that are only read (see `fileLayout` in `tree.ts`).
- **The extension is generic, not nbdev-first.** The nbdev mapping (`# %% path.ipynb #cellid` in the generated `.py`) is a passive extra. Generated files are listed and commented on like any other file.
- **Only Python notebooks get syntax highlighting.** Don't add other kernels' languages.
- **The extension starts with VS Code (`onStartupFinished`)** so the local rendered diff can open beside a diff editor. Start-up only registers things: the pull request open before a reload loads when `ReviewState.restoring` is first read, which the Review and Pull Requests panels and the review tabs do when they show. Don't read it, or call GitHub, at activation.
- **Keep the package and start-up small.** Bundle, minify, emit no source maps, and ship only the woff2 fonts. Load `viewModel.ts` lazily, and Mermaid only on a page with a diagram. Measure with `npm run bench` before and after any change made for speed.

## Testing

**Unit tests** cover the core and the view model. Add one for every pure function you write.

**The smoke test (`npm run smoke`) must pass before a release.**
- It packages the working tree and the previous release, both built from git.
- It downloads VS Code into `.vscode-test/` and runs two cases. **A** is a fresh install. **B** is an update in place: the old version is running, the new one is installed over it, and the driver clicks the real **Restart Extensions** button through the DevTools protocol. That button has no command id.
- The helper extension `scripts/smoke/runner/` checks that every contributed command is registered, and every command must be listed in `RUN` or `SKIP` in `scripts/smoke.mjs`. It writes every setting (case A only) and runs the commands that work without a PR.
- The driver fails on errors from those commands, on Notebook Review error notifications or dialogs, and on errors in the extension host log.
- On Linux it runs on a virtual display (Xvfb, already installed), so no window opens. `--visible` shows the windows, `--keep` keeps the profiles and a screenshot of any failure, and `--from REV` picks the version to update from.

**Check every feature in the packaged `.vsix`, not only in an `--extensionDevelopmentPath` window.** A development window loads the manifest fresh and hides update-time bugs. Try the feature after a fresh install and after an update in place. When you report, say which of these you actually tried.

**Driving a test VS Code by hand** (for screenshots, or for flows that need a PR):
- Launch it with `--user-data-dir` and `--extensions-dir` in a scratch folder, `--remote-debugging-port`, and `--password-store=basic`.
- Run it on Xvfb (`DISPLAY=:N`, `WAYLAND_DISPLAY` unset, `--ozone-platform=x11`), not on the user's screen: they are working on the same desktop.
- Put a time limit on every DevTools call. A crashed window never answers.
- Close the window from inside it (Command Palette → Close Window), then check that the debug port has gone.
- Never `pkill -f <pattern>`: the pattern is also in your own shell's command line. Kill exact PIDs only.

**`npm run e2e`** covers what must be checked against GitHub: posted comments edited (marker kept, suggestion re-encoded) and deleted, reactions, resolving, changes since the last review, and merging (ready for review, a merge refused at an old head, squash merge, deleting the branch). Run it, and check those flows by hand in the packaged build, when changing `github.ts`, `state.ts` or how comments are written. `--keep` leaves the PR open for that check; close it and delete its branch afterwards.

**End-to-end tests against real pull requests:**
- Pending-review traces (start, comment, discard) are fine.
- Don't post visible comments or reviews on someone else's PR without the maintainer's permission.
- Data from private repositories goes in `test/fixtures/private/`, which is git-ignored. Never commit it, and never put screenshots of private code in this public repo.

**What can't be tested here:** what happens when the author pushes new commits while a pending review is open.

## Conventions

- **Code style:** TypeScript, 2-space indent, single quotes, braces on every `if`.
- **Comments:**
  - Every module opens with a comment saying what it is.
  - Other comments explain why, in plain sentences. Match the comment density of the code around them.
- **README.md** is the Marketplace page. Write it for users, with search-friendly wording: Jupyter notebook, code review, GitHub pull request, VS Code.
  - The changelog is at the end of the README, one `### x.y.z` per version.
  - Every user-visible change bumps `version` in `package.json` (a patch for fixes, a minor for features) and adds a changelog entry.
  - Update the Settings table when a setting is added or changed.
- **Commits:** a one-line summary, then a body saying what changed and why. Only the maintainer publishes to the Marketplace.

## Maintainer workflow

- Agents work in a git worktree on a feature branch, never in the maintainer's own checkout (`~/my/nbreview`).
- Before merging, run `npm run typecheck`, `npm test` and `npm run smoke`, and check the feature by hand in the packaged build.
- **When the maintainer says so**, merge:
  1. Fast-forward: `git push origin <branch>:main`.
  2. Update the checkout: `git -C ~/my/nbreview pull --ff-only`.
  3. Detach the worktree (`git switch --detach origin/main`) and delete the branch.
  4. Rebuild in `~/my/nbreview`: `npm ci`, `npm run typecheck`, `npm test`, `npm run smoke` and `npm run package`. The `.vsix` it leaves is the build.
- **Publishing is by tag, through trusted publishing.** Pushing `vX.Y.Z` (the version in `package.json`, a commit on `main`) runs `.github/workflows/release.yml`. It waits for approval in the `marketplace` GitHub environment, then publishes with `vsce publish --oidc`; no token is stored. The Marketplace policy "nbreview release" accepts only that workflow file and environment name, so renaming either breaks publishing.
  - **Agents release only when the maintainer asks for a release.** `gh` is signed in as the maintainer, an admin, so an agent's token can push the tag (the tag ruleset lets admins bypass it) and approve the run. That is the intended route, and it is also why the rule is "only on request": nothing else stops an agent.
  - **To release:**
    1. Confirm the version with the maintainer. Everything must be merged to `main`, with the version bumped in `package.json` and a changelog entry.
    2. Run `npm run typecheck`, `npm test` and `npm run smoke` in `~/my/nbreview` on an up-to-date `main`. CI runs only the first two.
    3. Tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`. The build job fails on a tag that isn't on `main` or doesn't match `package.json`.
    4. Find the run with `gh run list --workflow release.yml --limit 1`. When it waits for the `marketplace` environment, approve it: `gh api -X POST repos/sofeikov/nbreview/actions/runs/<run id>/pending_deployments -F 'environment_ids[]=26806270688' -f state=approved -f comment='release vX.Y.Z'`.
    5. **Don't wait for the publish to finish.** Once the run is approved, report the run's link and stop: don't `gh run watch` it or poll the Marketplace. If the maintainer later asks whether it went out, `gh run view <run id>` gives the run's result and `npx --yes @vscode/vsce show KonstantinSofeikov.nbreview` should list the new version.
  - **Never** publish with a personal access token or by hand, and never change the Marketplace policy, the `marketplace` environment or the rulesets without asking. If a release fails, report the log and stop; don't retag or retry on your own.
- Don't install the extension into the maintainer's VS Code unless asked: the maintainer installs it from the Marketplace.
- Don't touch global git config, or history outside this repository.
