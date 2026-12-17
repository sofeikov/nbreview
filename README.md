# Notebook Review: Jupyter notebook code review for GitHub pull requests in VS Code

Review the Jupyter notebooks (`.ipynb`) in a GitHub pull request inside VS Code, cell by cell, and leave review comments on code, Markdown and outputs that appear on GitHub as a normal pull request review.

**[Install from the Visual Studio Code Marketplace](https://marketplace.visualstudio.com/items?itemName=KonstantinSofeikov.nbreview)** · [Source on GitHub](https://github.com/sofeikov/nbreview)

Two ways to open a pull request:

- **From the Command Palette, in any window.** Press `Ctrl+Shift+P` (`Cmd+Shift+P` on macOS), run **Notebook Review: Open Pull Request…**, and paste a pull request URL or `owner/repo#123`, or pick one from the list. Paste a stack URL (`github.com/owner/repo/stack/42`) to open the stack's first open pull request.
- **From your clone of the repository.** Open the repository's folder in VS Code, then the **Notebook Review** view in the activity bar: it lists that repository's pull requests only (yours, the ones waiting for your review, the ones that change notebooks, and the one for your branch). Click one to start reviewing. With no repository open, it lists pull requests from any repository: the ones waiting for your review, the ones involving you that change notebooks, and your own.

![Visual review of a Jupyter notebook pull request: rendered Markdown with LaTeX and changed words marked, a code diff, and a GitHub review thread with reactions and Resolve conversation](images/overview.png)

## Why

A Jupyter notebook is a JSON file. On GitHub, and in VS Code's own diff, a notebook pull request shows up as a JSON diff, or as a rendered diff you can't comment on. In practice:

- You can't comment on a Markdown cell, an equation or a plot, only on lines of JSON.
- Teams end up reviewing the generated `.py` files instead of the notebook the change was actually made in.
- Changed outputs (plots, tables, errors) aren't visible at all.
- Hosted review tools need access to your code and their own accounts.

Notebook Review fixes this inside the editor you already use. It reads the pull request from GitHub, shows each notebook as rendered cells, old and new side by side, and posts your comments back to the pull request. Everyone else keeps using GitHub as usual. There's no service in the middle and nothing to install on the repository.

## Features

- **Pull requests to review, at a glance.** The sidebar lists the pull requests waiting for your review, the open pull requests that change notebooks, your own, and the one for the branch you're on, each with the number of notebooks it changes. Click one to start reviewing. No links to copy.
- **Where the pull request stands.** Click the pull request at the top of the Review panel for its **Overview**: whether it is ready to merge and, if not, what is in the way (a review still needed, changes requested, failing checks, conflicts, an out-of-date branch). The checks are listed with their status, *Required* tag, run time and a link to their logs; the reviewers with what each said. Below that are the description (task lists, `#123` links, @mentions and Mermaid diagrams as on github.com) and the whole conversation: comments, reviews with the lines of the cell or file each thread is on, pushes and other events. **Show in notebook** opens a thread's cell in the review page, and a card on the side shows your own progress (files viewed, pending comments, unresolved threads) with **Continue reviewing** and **Submit review**, which comments, approves or requests changes from the Overview. The panel's row shows the verdict too, and the page keeps itself up to date while checks run.
- **Move through a stack of pull requests.** When the pull request is one layer of a stack (each pull request targets the branch of the one below it), the review page and the Overview show `‹ #41 | 3 of 4 | #43 ›` next to the pull request number. The arrows, or `[` and `]`, open the layer below or above, and skip layers that are merged. From a review page you land on the same file when the next layer also changes it, otherwise on its first file you haven't viewed. Click **3 of 4** for the stack map: every layer with what you did on it (approved, files viewed, not started) and which layers also change the file you are on. The Overview also shows the map in its sidebar. In a large stack the map shows the layers next to yours and folds the rest and the merged layers into rows that you click to open. Stacks come from GitHub's stacked pull requests, or, where a repository doesn't use them, from the chain of open pull requests by their branches.
- **Merge from VS Code.** When the pull request is ready, merge it from the Overview: create a merge commit, squash and merge, or rebase and merge, whichever the repository allows, with the commit title and description GitHub would write, ready to edit. Nothing is merged until you confirm, and GitHub refuses the merge if commits were pushed after the page last looked, so you never merge code you haven't seen. A draft gets **Ready for review**, a branch that is behind gets **Update branch**, and a merged branch can be deleted.
- **Rendered notebook diff.** Markdown is rendered with LaTeX maths, with the changed words marked inside each paragraph, heading, list item and table cell, and added or removed paragraphs shown as a whole. Code is syntax-highlighted with the changed lines marked, and changed outputs (plots, pandas tables, text, errors) are shown before and after. Unchanged cells and unchanged lines fold away, so you only read what changed.
- **Formula diff.** In a changed LaTeX formula, only the changed parts are marked: one subscript, one added term, a changed number. This works for inline maths (`$…$`) and display maths (`$$…$$`), in notebooks, Markdown and Quarto files. When the two versions have too little in common, or the marked formula can't be drawn, the whole formula is marked. Setting `nbreview.formulaDiff` marks the whole formula always.
- **Old and new text stay level.** In the Split layout, a heading or paragraph that is in both versions starts at the same height in both columns, also after a long insertion above it. A hatched gap fills the space opposite blocks that only one version has: green for added blocks, red for removed ones.
- **See where the changes are.** A change map down the right edge of the review page marks removed and added lines and words, changed outputs and comment threads, like the marks in VS Code's scrollbar; click one to go there. A one-line change in a long README or a long notebook is easy to find, and a changed code block in Markdown has its changed lines marked, not the whole block.
- **Compare changed plots.** A plot that changed can be compared side by side, with a **Swipe** divider you drag across, as an **Onion skin** fading from old to new, or as the **Difference**: the changed pixels in magenta with a box around them and the share of the plot that changed. Your choice is remembered, and both plots keep their comment buttons.
- **Images in the pull request.** A changed PNG, JPEG, GIF, WebP or other image file opens in the review page as a picture, old and new, with the same Side by side, Swipe, Onion skin and Difference views as a changed plot; an SVG shows its source and its picture. **Text diff** opens images, and any other binary file, in VS Code's own viewer instead of as garbled text.
- **Hide the noise.** Execution counts and notebook metadata never show as changes. **Hide noise** in the review page also folds away cells whose only change is their outputs (a notebook that was run again) or whitespace (code that was reformatted), and says how many it hid. Counts are of source lines, not the JSON lines GitHub counts, and a notebook that was only run again is marked *outputs only*.
- **Checks on what the pull request adds.** The review page finds what a reviewer can miss: keys, tokens and passwords (GitHub, GitLab, AWS, OpenAI, Anthropic, Hugging Face, Slack, Google, Stripe, private keys, JSON web tokens, bearer tokens, passwords in database URLs, in `password = "…"` lines and in YAML, INI, TOML and `.env` files), absolute paths into a home folder (`/home/alice/`, `/Users/bob/`, `C:\Users\carol\`) and, in notebooks, cells that ran out of order, outputs not updated after the code changed, error outputs and outputs over 1 MB. Only what the pull request adds is checked: a key or path that the notebook already had, or that a changed file had on a line the pull request removes, is not reported again. Each finding shows on its cell and line, and **Comment** starts a review comment from it. Keys are masked on the page and never go into the comment. The **checks** button in the toolbar lists them all, and the Review panel marks files with findings (`⚠2`). Setting `nbreview.checks` switches the checks off.
- **Go to definition, with your own language server.** Ctrl+click (⌘+click on macOS) a name in the review page to go to where it is defined. Pylance, or whatever language server you use, finds it in other notebook cells, the same file and installed libraries, and with a clone also in other files of the repository.
  - When the folder open in VS Code is a clone of the pull request's repository, the definition comes from your checkout. The button in a cell's header opens that cell or file in VS Code's own editor. When your checkout isn't at the pull request's latest commit, a short note says the result comes from your checkout. Check out the pull request's branch to go to code that the pull request adds.
  - Without a clone, the extension copies the files it needs from the pull request's latest commit on GitHub to its own storage, one at a time, and the language server reads them there. A Python name imported from another file of the repository is found by reading the import statements, because Pylance doesn't follow imports between files outside your workspace. A note says once that a copy is used.
  - A definition in a file that the pull request changes shows on the review page itself: the page scrolls to it, unfolds its line and marks the name, so you see its diff and comments and can comment on it. Another file's definition opens that file's review page. **Back** in the toolbar (or Alt+Left) returns to where you clicked. Definitions in other files open beside the page in VS Code's editor, and a name with several definitions opens VS Code's peek view.
- **Comment on any cell.** Hover a line of code, a Markdown paragraph or a list item and click `+`, or drag the `+` over several lines. Every cell and output also has a comment button, so you can comment on a whole cell or on a plot.
- **Comments land on GitHub.** A comment becomes a line comment on the notebook in the pull request when GitHub allows it, otherwise a file comment. Every comment quotes the cell it is about, so it reads well on github.com too.
- **Suggested changes.** "Suggest change" proposes new lines that the author can apply with GitHub's *Commit suggestion* button, directly in the notebook.
- **Reviews saved on GitHub.** "Start a review" adds comments to your pending review on GitHub, the same one github.com uses: private to you until you submit it, kept across restarts and machines, and you can add to it or submit it from VS Code or from github.com. Submit all your comments together as one review: comment, approve or request changes.
- **Single comments, like on GitHub.** "Add single comment" posts a comment or reply straight away. As on github.com, it is available while you have no pending review.
- **Existing review threads.** Comments already on the pull request show on the cell they belong to, with replies, resolved and outdated states.
- **Resolve conversations.** Resolve a thread when it's dealt with, or unresolve it, from the review page or the text diff, synced with GitHub. The comment counter shows the unresolved threads.
- **Hide comments when they get in the way.** The **Comments** filter shows all conversations, only the unresolved ones, or none, to read a pull request without the discussion in the way. It applies everywhere at once: the review page, the text diff and the comment counts in the Review panel. Your own pending comments always show.
- **Find your pending comments again.** Click **Submit review** and the box lists every comment in your pending review, on every file, in a foldable **Pending comments** section under the Comment, Approve and Request changes options, as on github.com: the comment as it will read on GitHub (Markdown, with highlighted code), its file and its cell and line. The list has a limited height and scrolls. Click a comment to jump to it: its file opens with the conversation unfolded and flashing. **Notebook Review: Go to Pending Comment…** (also a button in the Review panel's title bar) lists them as a searchable pick.
- **Edit, delete and react.** Edit or delete your own comments after they are posted, not only pending ones, and react to any comment with GitHub's 👍 👎 😄 🎉 😕 ❤️ 🚀 👀.
- **Changes since your last review, or in any commits.** When the author pushes after you reviewed, files changed since your review are marked *new*, and the review page opens them on **Since your review**: only what changed since then, not the whole pull request again. The picker in the toolbar also shows **All changes**, or the changes in one commit (click it) or a run of commits (Shift-click), as on github.com. Commits that don't change the open file are greyed out, and a line marks your last review. The range you pick applies to every file until you pick another. You can comment whenever the range ends at the latest commit. An earlier range is read-only, because GitHub takes comments on the latest version only.
- **The whole pull request, not just notebooks.** Every other changed file (Python modules, configs, tests, the README) opens in the same review page with the same toolbar: highlighted code (Python, YAML, TOML, JSON, SQL, shell, Dockerfile, Makefile, JavaScript, TypeScript, HTML, CSS, R), Markdown rendered with the changed words marked and its Mermaid diagrams drawn, line and file comments, threads, reactions, **Viewed**, **Next file**, the range picker and **Submit review**. **Text diff** opens VS Code's own diff of the file, with the same comments.
- **Quarto documents (`.qmd`) rendered and diffed.** A Quarto file opens rendered, as Quarto would show it, with the changed words marked: numbered sections, cross-references (`@sec-x`, `@tbl-x`, `@eq-x`, `@fig-x`) as "Section 3" or "Table 1", table captions, equation numbers, callouts, `{python}` and `{r}` code cells, raw blocks and shortcodes. Citations show author and year, read from the BibTeX files that the front matter's `bibliography:` names, at the same commit, and the reference list is written out in the `#refs` div or under References at the end, with the entries a pull request adds or changes marked. A cross-reference is compared by its id, so a new section that renumbers the sections after it doesn't mark the references to them as changed. Quarto isn't run and code cells aren't executed, but the page follows what the rendered document shows: code under `echo: false` is folded to one line (opened by itself when it changed), a cell's `#| label: fig-…` and `fig-cap` give a numbered figure with its caption where the plot will be, Mermaid cells are drawn below their source, Graphviz cells show their source as the figure, and inline expressions such as `` `{python} f"{n:,}"` `` show as a small marked value instead of code in the middle of a sentence. The project's `_quarto.yml`, `_metadata.yml` and `_variables.yml` count, `{{< include >}}` shows the included file in place, `{{< meta >}}` and `{{< var >}}` show their values, and tabsets, columns, margin notes and content for one format say what they are. Comment on any paragraph, heading, list item, table row, line of a code block or code cell, or paragraph in a callout, as in Markdown.
- **Quarto build (experimental): the computed values, tables and figures.** A Quarto report is mostly numbers that its code computes, and the source shows a placeholder for each. The flask button in the toolbar of a `.qmd` file's page builds the document with Quarto itself, at the old and the new version, and the page then shows the result in place: every inline value in its sentence, every table and plot under its number and caption. With both versions built, a number that changed is marked even where the text around it didn't, and a changed table has its changed cells marked. An interactive figure, such as a Plotly chart written as HTML, is drawn as well and stays interactive (hover, zoom), in a sandboxed frame of its own. The page is still drawn from the source, so comments go to the same lines as before. A build runs the pull request's code on your computer, so it starts only when you ask, after a confirmation, and not in Restricted Mode. Each commit is fetched from GitHub into the extension's storage and built there (`quarto render`, through `uv run --all-extras` when the project has a `uv.lock`; setting `nbreview.quarto.command` changes it); your own checkout isn't touched. A commit is built once and its result kept.
- **Rendered diff of your own Markdown and Quarto changes.** No pull request is needed. Click a changed `.md` or `.qmd` file in the Source Control view, and the rendered diff opens next to VS Code's source diff, with the same rendering, word marks and Quarto support as the review page. It follows the diff editor you have open, updates while you edit the file, and scrolls together with the source diff. It compares any two versions that the diff editor shows: the working tree, the index, `HEAD` or a commit.
- **Quarto preview.** VS Code previews Markdown files but not Quarto files. The preview button in a `.qmd` editor's title bar, or `Ctrl+K V` (`Cmd+K V` on macOS), opens the rendered file next to its editor, with the same Quarto support as the review page. It updates while you type, scrolls with the editor and follows the active `.qmd` editor.
- **Front matter as a title block.** The YAML front matter of a Markdown or Quarto file shows its title, subtitle, authors, date and abstract as a title block and its other keys as a list, each with its own `+` and its change marked. Before, a Markdown file's front matter rendered as a heading.
- **"Viewed" checkboxes and "Next file".** Mark files as viewed, synced with GitHub's own "Viewed" flags, and step to the next file you haven't viewed. Folders have a checkbox too: tick `tests/` to mark every test as viewed at once, at any depth. In the Review panel, Space toggles the checkbox of the row you are on.
- **Text diff too.** A line-by-line text view of the notebook in VS Code's diff editor, with VS Code's comment widgets, cell headers, outline, sticky scroll and folding. Both views share the same comments.

![The Overview of a pull request: checks failing, with the failing check named, a review still required, the checks with their status and run time, your review progress, the reviewers and the description](images/pr-overview.png)

![Commenting on a line of a notebook code cell; the box shows where the comment will land on GitHub](images/comment.png)

![A changed plot in the Swipe view: the old curve left of the divider and the new one right, with a pending review comment on the new plot](images/outputs.png)

![A Python module of the same pull request in the review page: highlighted split diff, a review thread on a line, and the same toolbar as for notebooks](images/file.png)

![Checks on a notebook: a possible Hugging Face token and a password in a database URL on the lines that add them, an absolute local path, outputs not updated after the code changed, cells run out of order and an error output, each with a Comment button](images/checks.png)

![Finish your review: a summary, Comment, Approve or Request changes](images/submit.png)

## Works with any repository with notebooks

Any GitHub pull request that changes `.ipynb` files works: data science and machine learning projects, research code, course material, documentation notebooks.

The rest of the pull request is reviewed in the same place: every other changed file (Python modules, configs, tests) opens in VS Code's diff editor with its syntax highlighting, its existing review threads, and comment widgets that add to the same review. One pull request, one review.

In [nbdev](https://nbdev.fast.ai) repositories, a comment on a generated `.py` module is also shown on the notebook cell the module was exported from (for example comments from an automated reviewer that only looks at `.py` files).

## Install

Install **[Notebook Review for GitHub Pull Requests](https://marketplace.visualstudio.com/items?itemName=KonstantinSofeikov.nbreview)** from the Visual Studio Code Marketplace (search for "Notebook Review" in the Extensions view), or run:

```bash
code --install-extension KonstantinSofeikov.nbreview
```

To build it from the source:

```bash
npm install
npm run package
code --install-extension nbreview.vsix
```

## Use

1. Open the **Notebook Review** view in the activity bar. **Pull Requests** lists:
   - **This branch**: the pull request of the branch you have checked out;
   - **Waiting for my review**: pull requests where your review is requested;
   - **Changing notebooks**: open pull requests in the repository that change `.ipynb` files;
   - **Created by me**: your own open pull requests.

   The badge on each pull request is the number of notebooks it changes, and its tooltip lists them. Click a pull request to review it. To find one that isn't listed, use the search button (or **Notebook Review: Open Pull Request…**): type to search by title, number, author or branch, or paste a number, `owner/repo#123`, a pull request URL or a stack URL.
2. The pull request opens on its **Overview**. To show it again, click the pull request at the top of the **Review** panel (or **#123** in the review page's toolbar, or **Notebook Review: Show Pull Request Overview**). The Overview shows whether it can be merged and what is in the way, its checks and reviewers, the description and the conversation. **Continue reviewing** opens the next file you haven't viewed. **Submit review** in the same card opens a box where you write an optional summary and pick **Comment**, **Approve** or **Request changes**; your pending comments go with it. The pencil next to the title changes the title on GitHub (`Enter` saves, `Escape` cancels). The refresh button (or `r`) asks GitHub again. When it can be merged, click the green button (its arrow picks merge, squash or rebase), check the commit message and click **Confirm** (`Ctrl+Enter`); when it can't, the button is grey and says why. A draft has **Ready for review**, and after the merge **Delete branch** (click twice) removes the branch.
3. Click any changed file, a notebook or not, to open it in the review page (the diff icon next to it opens VS Code's text diff instead). The page's toolbar has **Viewed**, **Next file** and **Submit review**, so you can go through the whole pull request file by file; in a text diff they are the icons in the title bar. The **Review** panel shows the files grouped into folders; its **View as List** button (next to Collapse All) switches to a flat list, and **View as Tree** switches back. The search button filters the files by name as you type, as on GitHub: `train` keeps `steps/train_model.ipynb`, `.ipynb` keeps the notebooks; folders are not matched. The clear button next to it shows every file again. Tick a folder, or **Notebooks** or **Other files**, to mark every file in it as viewed (right-click for **Mark Folder as Viewed** and **Mark Folder as Not Viewed**); in the list layout, run **Notebook Review: Mark Folder as Viewed** from the Command Palette and pick the folder.
4. Comment with `+` or the comment buttons, then choose **Start a review** (`Ctrl+Enter`) to add it to your pending review on GitHub, or **Add single comment** to post it now. To find a pending comment again on any file, click **Submit review**: the box lists your pending comments, and a click jumps to one. Your comments can be edited and deleted, pending or posted; deleting the last pending one discards the empty review. Replies to existing threads work the same way. **Resolve conversation** under a thread marks it resolved on GitHub, and the smiley button adds a reaction. To read without comments, use the funnel button in the review page's toolbar and pick **All comments**, **Unresolved only** or **No comments**. The funnel in the Review panel's title bar and a text diff's title bar does the same: its tooltip says which comments show, and its menu offers the other two choices.
5. Back on a pull request you have reviewed before, files changed since your review are marked *new* in the Review panel, and the review page opens them on **Since your review**, with only those changes. Use the picker in the toolbar for **All changes**, or for one commit or a run of commits. Comments go on the new side. The old side is an earlier commit, which is not part of the pull request's diff.
6. Click **Submit review** (in the page, the panel title or the status bar), write an optional summary and choose **Comment**, **Approve** or **Request changes**. **Discard review** (in the same box, or **Notebook Review: Discard Pending Review…**) deletes the pending review and its comments.

### Rendered diff and preview of local files

- **Source Control view:** click a changed `.md` or `.qmd` file. The rendered diff opens next to the source diff. Setting `nbreview.autoOpen` turns this off. **Open Changes with Rendered Diff** in the file's context menu always opens it.
- **Diff editor title bar:** the preview button opens the rendered diff of the diff on screen.
- **Explorer or editor tab context menu:** **Rendered Diff with HEAD** opens the source diff and the rendered diff of the file against `HEAD`.
- **Quarto editor title bar:** the preview button, or `Ctrl+K V`, opens the preview of the `.qmd` file next to its editor. **Open Quarto Preview to the Side** in the Explorer and editor tab context menus does the same.

The rendered diff has the review page's Split and Unified layouts, change map and keys. It has no comments, because it is not part of a pull request. **Text diff** goes back to the source diff.

The flask button of a `.qmd` file's rendered diff or preview builds the document with Quarto (experimental), as on the review page, and shows the computed values, tables and figures. It asks before it starts. The working-tree file is built in its own folder, from a copy next to it that is removed afterwards, so your `report.md` or `report_files/` stay as they are. A Git version (`HEAD`, a commit or the index) is built from an export of the repository in the extension's storage, with that version's environment. When you edit the file after a build, the page keeps the build and says that the file changed since.

Sign-in uses the GitHub CLI (`gh auth login`) when it is installed, otherwise VS Code's built-in GitHub sign-in.

### Keys in the visual review

| Key | Action |
|---|---|
| `n` or `j` | Next change |
| `p` or `k` | Previous change |
| `c` / `Shift+C` | Next / previous comment |
| `Ctrl+Enter` | Add the comment to your review, or submit the review |
| `Esc` | Cancel the comment |
| `Alt+Left` | Back to where you went to a definition from |
| `[` / `]` | Previous / next pull request in the stack (also on the Overview) |

## Settings

| Setting | Default | Description |
|---|---|---|
| `nbreview.defaultView` | `visual` | What opens when you click a changed file, and with **Next file**: `visual` (the review page) or `text` (VS Code's line-by-line text diff). |
| `nbreview.checks` | `true` | Check what a pull request adds for keys and passwords, absolute local paths and, in notebooks, cells run out of order, outputs not updated after the code changed, error outputs and outputs over 1 MB. Findings show in the review page and the Review panel. |
| `nbreview.quarto.command` | empty | Experimental. The command that builds a Quarto file for the Quarto build, up to the file name, such as `uv run quarto render` or `conda run -n myenv quarto render`. Empty uses `quarto render`, through `uv run --all-extras` when the project has a `uv.lock` (plain `uv run` when its extras conflict). The build of a pull request runs in a copy of the repository at each commit, and the build of a Git version of a local file in an export of it, so the command must find the project's packages there. |
| `nbreview.hideNoise` | `false` | Fold cells whose only change is their outputs or whitespace in the review page. The page's **Hide noise** switch changes it and remembers the choice. |
| `nbreview.showComments` | `all` | Which comment threads show by default: `all`, `unresolved` (resolved ones are left out) or `none`. With `none` the Review panel shows no comment counts. Your own pending comments always show. The **Comments** filter changes it for the pull request you are on and remembers the choice there; the next pull request starts from this default again. |
| `nbreview.fileLayout` | `tree` | How the Review panel shows the changed files by default: `tree` (grouped into folders) or `list` (flat). The title bar buttons switch it and remember the choice, as in Source Control. **Next file** follows the order shown. |
| `nbreview.autoOpen` | `true` | When a diff editor of a Markdown or Quarto file opens (for example from the Source Control view), open its rendered diff next to it. |
| `nbreview.formulaDiff` | `parts` | How a changed formula is marked: `parts` marks only the changed parts, such as one subscript or one added term; `whole` marks the whole formula. |
| `nbreview.scrollSync` | `true` | Keep the rendered diff of a local Markdown or Quarto file and its source diff editor scrolled to the same place. |
| `nbreview.useGhCli` | `true` | Use the GitHub CLI's login when it is available, before asking for VS Code's GitHub sign-in. |
| `nbreview.markGeneratedFilesViewed` | `false` | In nbdev repositories, mark the generated modules viewed together with their notebook. |

## How comments are placed on GitHub

GitHub anchors review comments to lines of the raw `.ipynb` file. Notebook Review keeps track of which JSON line each line of a cell is on:

- If that line is part of the pull request's diff, the comment is a line comment there, so it also shows next to the change in GitHub's "Files changed" tab.
- Otherwise, for example on an unchanged Markdown paragraph, it becomes a file comment on the notebook.
- Each comment starts with a short quote of the cell and has a hidden marker with the cell id. The extension uses it to put the comment back on the right cell after new commits move lines around.

## Development

| Command | Action |
|---|---|
| `npm run build` | Bundle the extension, the review page and the Overview page into `dist/`. |
| `npm test` | Run the unit tests. |
| `npm run typecheck` | Type-check the sources. |
| `npm run package` | Build `nbreview.vsix`. |
| `npm run bench -- [--before REF] [--runs N] TASK ARGS` | Compare the speed of a git ref (default `HEAD`) with the working tree, in alternating fresh processes, and print the mean difference with a 95% bootstrap confidence interval. Tasks: `viewModel BASE.ipynb HEAD.ipynb PATCH …` (building the review page), `activate` (loading the extension), and `openPr owner/repo#123` with `GH_TOKEN` set (opening a pull request; read-only). |
| `npm run smoke -- [--from REV]` | Check the packaged extension in a real VS Code (downloaded into `.vscode-test/`): **A**, a fresh install; **B**, an update in place from the previous release (or `REV`) with **Restart Extensions** and no window reload. In both, every command must be registered and the ones that work without a pull request are run; it fails on any error from them, any Notebook Review error notification or extension host error, and, in A, on any setting that can't be written. Takes about a minute. On Linux, VS Code runs on a virtual display when Xvfb is installed (`sudo apt install xvfb`), so no window opens; `--visible` shows them. |
| `npm run e2e -- --repo owner/name [--keep]` | Check against real GitHub what can't be faked: posted comments edited and deleted, reactions, resolving, changes since the last review, and merging. It opens a draft pull request on a throwaway branch in that repository, then marks it ready and merges it into a scratch branch (never `main`), and deletes both branches at the end (`--keep` leaves it open and unmerged to look at). The comments stay on the merged pull request, so use a repository where that is fine. |
| `npm run demo` | Write `out/demo/index.html`, the review page for the notebooks in `docs/demo/`, and `out/demo/overview.html`, the Overview of the same made-up pull request (`?light` for the light theme, `?still` without animations), outside VS Code. Serve `out/demo` over HTTP to open them. The README screenshots are taken from them. |

Before publishing a release: `npm run typecheck`, `npm test`, `npm run smoke`, then try the new feature by hand in the packaged extension, both freshly installed and updated in place. New commands go in `RUN` or `SKIP` in `scripts/smoke.mjs`; the smoke test fails until they do. Commands must not write settings: right after an update, VS Code hasn't registered the new ones yet.

The core does not use the VS Code API and is in `src/core/`:

- `notebook.ts`: reads a notebook and records the JSON line of every source line.
- `reviewDoc.ts`: the text form of a notebook used by the text diff.
- `cellDiff.ts`: matches the cells of two versions (by cell id, then by content) and diffs their lines.
- `anchor.ts`: where a comment lands on GitHub, the comment header and marker, suggestions, and the nbdev mapping.
- `patch.ts`: which lines GitHub accepts comments on.
- `prStatus.ts`: where a pull request stands (its checks, reviews and conflicts) and the Overview's one-line verdict.
- `checks.ts`: the checks on what a pull request adds (keys, local paths, run order, stale, error and large outputs).
- `navigate.ts`: finds the clicked name and line of the review page in your checkout, for go to definition.
- `pyImports.ts`: where an imported Python name comes from, and the files its module can be, for go to definition without a clone.
- `stack.ts`: stacked pull requests: the chain by branches, the layers the stepper goes to, the rows of the stack map and the file to open in the next layer.
- `range.ts`: what the review page compares (all changes, since your review, or some commits) and the commit picker's selection.

## Limits

- GitHub only: GitLab and Bitbucket are not supported.
- Notebooks whose cells are stored as one string, not a list of lines, are commented on per cell, not per line.
- Images with relative paths in Markdown cells and files of a pull request do not show. In the local rendered diff and the preview they show from the working tree, also on the old side, when the file is in a workspace folder.
- Quarto: without a Quarto build, code cells aren't run, so their plots, tables and printed Markdown show as numbered places with their captions, and inline expressions show their code, not their values. The Quarto build (experimental) needs Quarto installed and an environment the document runs in, works for documents run by Quarto's Jupyter engine (Python, for one; not knitr), and draws an interactive output (a Plotly figure written as HTML) in a sandboxed frame from the output's own HTML and scripts: the extension downloads the library the output loads by URL, once, so the first time needs the network, and an output that fetches more code or data while it runs (ES module imports, widgets that talk to a kernel) stays empty. It builds the versions of files the pull request changes; a document whose data changed but not its own text isn't in the pull request's files. Graphviz diagrams show their source, not the picture. Mermaid diagrams are drawn with Mermaid's own library, without mindmaps and architecture diagrams, which stay code. All content for every format is shown, with a note on what is conditional. An included file is rendered by itself, so its sections and figures are numbered apart from the document's, and its contents take comments on the include's line. Metadata from an extension's `_extension.yml` and `metadata-files:` isn't read. Citations and the reference list use one author-date style (Chicago, Quarto's default), not the document's `csl:` style, and titles are kept as written, without title case. CSL JSON and YAML bibliographies aren't read, only BibTeX. An image figure (`![…](…){#fig-x}`) shows the image but not its "Figure N" caption.
- Binary files other than images, text files over 2 MB and images over 10 MB are not shown in the review page; **Open text diff** shows them in VS Code's own viewer.
- An image file takes comments on the whole file only: GitHub has no lines to comment on in it.
- Go to definition with a clone works on your checkout, not on the pull request's own files: the language server only reads files on disk. Code that only the pull request has is found when its branch is checked out.
- Go to definition without a clone works on the lines the pull request has at its latest commit, not on the lines it removes. A Python import is followed by its import statement only: to a module at the top of the repository, under `src/`, or beside the file (first for a notebook), and through re-exports such as a package's `__init__.py`. Imports changed at run time (`sys.path`), names made by code, and other languages' imports between files are not followed. A copy not used for 7 days is deleted the next time go to definition uses a copy. On Windows and macOS, of two files whose paths differ only in case (`Geo.py` and `geo.py`), go to definition without a clone can open only the one it copied first.
- The checks find keys by their known prefixes and by names such as `password` or `api_key` with a random-looking value. They can miss a key with no known prefix in a variable with another name, and they can report a value that is not a key. In a file that is not a notebook, a key copied from an unchanged line is reported as new. A file that GitHub gives no patch for (a very large diff) is not checked, and neither are `application/json` outputs.

## Changelog

### 0.47.2
- **Comments on large files stay on their line.** GitHub leaves out the diff of a file whose changes are large, such as a long Quarto report or a big CSV. Every comment on such a file was posted as a comment on the whole file and showed at its top. The extension now reads those lines from the pull request's whole diff, so a comment is posted on the line where you made it.

### 0.47.1
- **Large files diff line by line.** A file with changes more than about 2,000 lines apart fell back to marking the whole middle as deleted and added, shifting the split diff out of alignment and inflating the line counts. Line diffs now use a linear-space Myers diff with hunk compaction, so large files stay aligned and fast.

### 0.47.0
- **Open a stack by its link.** In **Notebook Review: Open Pull Request…**, paste a stack URL (`github.com/owner/repo/stack/42`). The extension opens the stack's bottom pull request that isn't merged or closed.

### 0.46.1
- **Smoother review page and live edits.** Opening toolbar menus, toggling Viewed and loading updates no longer rebuild the whole page; initial loads and live edits draw once instead of two or three times; side-by-side Markdown alignment batches its measurements instead of forcing a layout per paragraph; and scrolling and pointer hover do less work on large files.
- **Faster live updates on formula-heavy and Quarto files.** Part-by-part formula diffs, parsed BibTeX bibliographies and local Quarto project files are cached across edits, and unchanged notebook outputs are no longer sent twice to the review page.
- **Faster pull request opening.** Stack detection runs in the background after the pull request opens, and `.py` files are no longer fetched eagerly when a pull request has no notebooks.

### 0.46.0
- **Images in the local rendered diff and the preview.** An image with a relative path, such as `![](figures/plot.png)`, shows from the working tree, on both sides of the diff.
- **Faster live updates.** The rendered diff and the preview update 100 ms after you stop typing, not 300 ms, and each formula is rendered once and kept. While you type in a long document, the page shows the latest text and doesn't fall behind.

### 0.45.0
- **Quarto build of local files.** The rendered diff and the preview of a `.qmd` file have the flask button of the review page. It builds the working-tree file in its folder, from a copy that is removed afterwards, and a Git version from an export of the repository. The page then shows the computed values, tables and figures, and marks a value that changed.
- **Quarto build: projects that freeze their computations are built.** The build turns `freeze` off, so Quarto runs the code and keeps the notebook the page reads.
- **The rendered diff and the preview come back after a reload or an update.** After Restart Extensions, a panel that was open showed the old page and no longer answered. It is now replaced by a working one for the file on screen.
- **Formula diff: a display formula inside a paragraph** (`text $$x$$ text`) has its changed part marked. It showed no mark.
- **A deleted part of a formula is easier to see on a light theme.**

### 0.44.0
- **Formula diff.** A changed LaTeX formula has only its changed parts marked, such as one subscript, one added term or a changed number, inline and in display maths, on the review page and in the local rendered diff. Setting `nbreview.formulaDiff` marks the whole formula instead.

### 0.43.0
- **Quarto preview.** A `.qmd` editor gets a preview button in its title bar, and `Ctrl+K V` (`Cmd+K V` on macOS), like a Markdown editor. The preview shows the rendered file next to its editor, with numbered sections, cross-references, citations, callouts and code cells. It updates while you type, scrolls with the editor and follows the active `.qmd` editor.
- **Quarto callouts:** a heading that opens a callout is the callout's title, as in Quarto. It is not a section and gets no section number.
- **Scroll sync:** a scroll of the rendered page puts the same line at the top of the editor also when sticky scroll is on.

### 0.42.0
- **The local rendered diff scrolls with the source diff.** Scroll the source diff editor, and the rendered diff shows the same part of the file at its top; scroll the rendered diff, and the editor follows. A file opened in the panel starts where its editor is. Setting `nbreview.scrollSync` turns this off.

### 0.41.0
- **Rendered diff of local Markdown and Quarto changes.** Click a changed `.md` or `.qmd` file in the Source Control view, and its rendered diff opens next to the source diff, drawn by the review page without a pull request. It follows the active diff editor and updates while you edit. **Rendered Diff with HEAD** (Explorer and editor tab context menus) and the button in the diff editor's title bar open it too. Setting `nbreview.autoOpen` turns off the automatic opening. The extension now starts with VS Code for this; it loads the pull request you had open only when you show the Review or Pull Requests panel or a review tab.

### 0.40.0
- **Old and new text stay level in the Split layout.** In a rendered Markdown or Quarto file, or a Markdown cell, the two columns flowed apart: after an added table or paragraph, a heading that both versions have showed far lower on one side than on the other. A heading, paragraph or list item that is in both versions now starts at the same height in both columns. A hatched gap fills the space opposite blocks that only one version has (green opposite added blocks, red opposite removed ones). The columns line up again when a thread opens, an image loads or the page width changes.

### 0.39.1
- **Quarto build: every interactive figure draws.** In a document with more than one Plotly figure, only the first figure showed. The others were empty white boxes, because they use the plotly.js that the first figure loads (`include_plotlyjs=False`). Each figure now gets the scripts that the outputs before it load. An output that is only scripts, such as the set-up output of Plotly's notebook renderer, no longer shows as an empty box.

### 0.39.0
- **Edit the pull request's title.** On the Overview, click the pencil next to the title, change it and press **Save** (`Enter`) or **Cancel** (`Escape`). The new title goes to GitHub and shows in the Review panel and the Pull Requests panel. The pencil shows only when GitHub lets you edit the pull request.

### 0.38.0
- **Move through a stack of pull requests.** On a pull request that is one layer of a stack, the review page and the Overview show the layer below and above with a stack map of every layer. `[` and `]` step through the stack, and the review page stays on the same file when the next layer also changes it. A large stack folds around the layer you are on. See [Features](#features).

### 0.37.1
- **Copy from the review page and the Overview works again.** Text you select stays selected when the page is drawn again, for example when new comments arrive or the Overview refreshes. Holding Ctrl (Cmd on macOS) and moving the mouse over code no longer clears the selection, so Ctrl+C and the context menu's **Copy** copy what you selected.

### 0.37.0
- **Approve from the Overview.** The "Your review" card on the Overview always has **Submit review**. It opens a box with an optional summary and **Comment**, **Approve** (the default) or **Request changes**, and sends your pending comments with the review. You no longer have to open a file to approve a pull request. On your own pull request only **Comment** is available, as GitHub refuses the others.

### 0.36.0
- **Quarto: the reference list is shown.** A Quarto document that cites a BibTeX file now shows its reference list, where the placeholder line "References: the list Quarto makes from the citations" was. The list goes into the `::: {#refs}` div, or under a References heading at the end when there is none, as Quarto puts it. Each cited entry is written in Quarto's default style (Chicago author-date): authors, year, title, journal or book, volume, issue and pages, publisher, and DOI or URL as a link. Entries are sorted by author and year, and two works by the same authors in the same year are told apart as 2020a and 2020b, in the citations too. A click on a citation goes to its entry. `nocite:` (`@*` for every entry), `suppress-bibliography` and `reference-section-title` are followed, and the citations of an included file count. In a diff, an entry the pull request adds is marked, and an entry whose BibTeX changed shows the changed words. Accents and other LaTeX in the BibTeX file (`M{\"u}ller`, `--`) read as text.

### 0.35.2
- **Quarto build: a project's optional packages are installed.** In a project with a `uv.lock`, the build now runs `uv run --all-extras quarto render`, so a document that imports a package kept in one of the project's extras (installed with `uv sync --all-extras`) builds as it does in your own checkout. Before, the build failed with a missing module. A project whose extras conflict is built without them, as before.
- **Quarto build: a failed cell says why.** When a cell fails, the build's message names the cell and its exception, such as `cell 2/6: ModuleNotFoundError: No module named 'lance'`, instead of the last line of the cell's code. A document that imports ZenML no longer hides the traceback from the build's log.

### 0.35.1
- **Quarto build: a document with no code is built.** A Quarto document with no code cells and no inline expressions, such as a design document of prose, formulas and diagrams, was reported as a failed build ("Quarto kept no notebook of the document"), although Quarto had rendered it. Quarto runs no engine for such a document and keeps no notebook, because there is nothing to compute. The build now ends without error and the page shows the document as before. A document that has code, but for which Quarto kept no notebook (knitr, for one), is still reported.

### 0.35.0
- **Filter files by name in the Review panel.** The search button in the panel's title bar filters the changed files as you type, as GitHub's "Filter files" does: a file shows when its name, with its extension, contains the text, whatever folder it is in. Folders and groups with no match are left out, and the panel says which filter is on, or that no file matches. The clear button shows every file again, and opening another pull request starts unfiltered.

### 0.34.0
- **Quarto build: interactive figures are drawn.** A Plotly chart that a document writes as HTML (`fig.show()`, `fig.to_html()`), and other outputs that draw themselves with scripts, showed only a placeholder after a build. Each is now drawn in a sandboxed frame of its own, where its scripts run without reach to the page or VS Code, and stays interactive: hover, zoom and the legend work as in the rendered document. The library such an output loads from the web (plotly.js from its CDN) is downloaded by the extension, once, checked against the hash the output gives, and kept in the extension's storage. With both versions built, the old and the new chart show side by side.
- **Quarto build: an unchanged interactive figure is no longer marked as changed.** Plotly names the element it draws in at random on every run, so two builds of the same figure never had the same HTML. Those ids are now left out of the comparison.

### 0.33.1
- **The Quarto build works on Linux.** It failed at once with "The --output-dir flag can only be used when rendering projects": Quarto leaves a file out of its project when any folder above it starts with a dot, and VS Code keeps the extension's storage, where the build runs, under `~/.config`. The build now gives Quarto the file through a path without hidden folders, so the project's settings apply as they do in your own checkout, and no longer passes `--output-dir`. A failed build now reports Quarto's error line instead of the end of its stack trace.

### 0.33.0
- **Quarto build (experimental).** A `.qmd` file's page has a flask button that builds the document with Quarto at the old and the new version and shows what it computes in place of the placeholders: the values in its sentences, its tables and its figures. With both versions built, values and table cells that changed are marked, also where the source around them is the same. The build runs the pull request's code on your computer: it asks first, and is off in Restricted Mode. Each commit is fetched into the extension's storage and built there with `quarto render` (through `uv run` when the project has a `uv.lock`); new setting `nbreview.quarto.command` gives another command. Needs Quarto and an environment the document runs in; documents run by knitr and interactive outputs aren't covered.

### 0.32.0
- **Mermaid diagrams are drawn.** A ` ```mermaid ` block in a pull request's description or conversation shows as the diagram on the Overview, as on github.com. In Markdown files (` ```mermaid `) and Quarto files (` ```{mermaid} ` cells, with their figure caption) the review page draws the diagram below its code, which still takes line comments and shows what changed; with both versions side by side, each column draws its own. The diagrams follow the light or dark colour theme. A diagram Mermaid can't read stays code, with a note saying why. Mermaid is loaded only for a page that has a diagram.

### 0.31.0
- **Every line of a code block has its own `+`.** In Markdown and Quarto files and in notebook Markdown cells, a code block or a Quarto code cell was one block, so a comment on it landed on its last line. Now each line is commented on by itself, and the comment goes to that line: it is tinted under the pointer, a changed line gets the change bar, and its threads show right below it, inside the block. A comment made on a block before this shows under its last line. Folded code with a thread on it starts open.
- **A click on a reference to a figure or table made by a code cell** tints the whole cell (its code, the figure's place and its caption), not only the figure, and scrolls to the top of the cell.
- The note under a comment box wraps a long file path instead of running into the buttons.

### 0.30.0
- **Quarto code cells as the rendered document has them.** Cell options (`#| …`, also `# | …` as code formatters write them) and the document's and project's `execute:` settings are read. Code under `echo: false` or `include: false`, or folded with `code-fold`, is folded to one line saying so; a cell whose code changed opens by itself. Each cell opened or closed by hand stays so when the page is drawn again.
- **Figures and tables made by code cells are numbered.** A cell's `#| label: fig-…` or `tbl-…` with its caption shows as "Figure 3: …" where the plot will be, and `@fig-…` points to it. A cell with `output: asis` that prints a table counts as that table, by the `{#tbl-…}` it prints or the caption after it. Before, these references showed as "?@fig-…" in red. Mermaid and Graphviz cells show their source as the figure, with its caption.
- **Inline expressions** (`` `{python} expr` ``, `` `{r} expr` ``) show as a small marked value, with the expression in it and the full code on hover, instead of a code span in the middle of the sentence.
- **The project counts:** the nearest `_quarto.yml` above the file, the `_metadata.yml` files between, and `_variables.yml`, read at the same commit. Its `execute:`, `number-sections` and `bibliography` apply under the file's own front matter.
- **Shortcodes:** `{{< include >}}` shows the included file in place (a missing one is said so), `{{< meta >}}` and `{{< var >}}` show their values, `{{< kbd >}}` shows keys, `{{< pagebreak >}}` and `{{< video >}}` say what they are. Other shortcodes show as written, with a note that Quarto fills them in.
- **Layout and conditional divs say what they do:** tabsets ("each heading below is a tab"), `.content-visible` and `.content-hidden` ("Only in html output"), margin notes, wider columns and speaker notes. `.columns` with `.column width=…` and `layout-ncol` are laid out side by side.

### 0.29.0
- **Every row of a rendered table has its own `+`.** In Markdown and Quarto files and in notebook Markdown cells, a table was one block, so a comment on it landed on its last row. Now each row, the header included, is commented on by itself, and the comment goes to that row's line. The row is tinted under the pointer, a row with a changed cell gets the change bar in the margin, and the threads on a row show right below it. A table with threads spans the width of the column.

### 0.28.1
- **Clicking a Quarto cross-reference always shows where it went.** A reference to an equation (`@eq-…`) did nothing, and one to a figure (`@fig-…`) had nowhere to go: both now scroll to their target. A table reference scrolls to the top of the table, not to its caption below it. The target goes to the top of the page even when it was already in view, and is tinted for a moment so the eye finds it.

### 0.28.0
- **Quarto (`.qmd`) files are rendered and diffed on the review page**, with the Quarto support of the Markdown Rendered Diff extension: section numbers, cross-references, table captions, equation numbers, citations (author and year from the BibTeX files the front matter names), callouts and other divs, code cells, raw blocks and shortcodes. A new section that renumbers the others doesn't mark the references to them as changed, and a changed citation is marked as one unit. Each paragraph inside a callout has its own `+`, and a click on a cross-reference goes to its section, table or equation. Before, a `.qmd` file showed as plain text.
- **Front matter as a title block** in Markdown and Quarto files: title, subtitle, authors, date and abstract, then the other keys, each commentable and marked when it changed. Before, a Markdown file's front matter rendered as a heading.

### 0.27.4
- **The Ctrl+hover underline no longer gets stuck.** On the review page, the name under the mouse is underlined while Ctrl (⌘ on macOS) is down. If the keyboard focus was in another editor, releasing Ctrl didn't remove the underline until the mouse moved, because the page gets no key events without the focus. The underline now shows only while the review page has the focus. Ctrl+click works as before.

### 0.27.3
- **Go to definition without a clone always reads the pull request's files.** Without a clone, the files a definition opens from are copied from the pull request to the extension's storage, and VS Code lets you edit them. If you changed one and saved it, later clicks read your edited file instead of the pull request's. A copied file that has changed since it was written is now fetched again from the pull request first.
- **Paths that differ only in case no longer get mixed up in the copy.** On Windows and macOS, `Geo.py` and `geo.py` are one file on disk, so the second could read the first one's content and a definition could go to the wrong file. The copy now records which file it wrote, and go to definition doesn't use the copy for the second path.

### 0.27.2
- **Go to definition no longer takes an example in a docstring for an import.** A line such as `import shapes as sh` inside a `"""…"""` or `'''…'''` string was read as an import statement, so a Ctrl+click on `sh` later in the file could go to `shapes.py` although the file doesn't import it. Lines inside such strings, and names clicked in them, are now skipped.

### 0.27.1
- **Approve and Request changes are greyed out on your own pull request.** GitHub doesn't let the author of a pull request approve it or request changes on it, so submitting either failed with a GraphQL error. In the **Submit review** box both options are now greyed out with a note saying why, and the Submit Review command shows the same note instead of sending the review. Comment works as before.

### 0.27.0
- **Space marks the current row viewed.** Click a file, a folder, **Notebooks** or **Other files** in the Review panel, or move to one with the arrow keys, and press Space to toggle its Viewed checkbox: no need to aim at the checkbox with the mouse. On a folder or group, Space marks every file below it, or unmarks them when all of them are viewed. Space keeps its usual meaning in the panel's search box. The command is **Notebook Review: Toggle Viewed on the Current Row**, and you can rebind the key.

### 0.26.2
- **A pull request opens on its Overview.** When you open a pull request from the Pull Requests panel or the search, its Overview (status, description and conversation) opens in the editor area. Before, the editor area stayed empty until you clicked a file. A refresh, and the reopen after a reload, do not open it again.

### 0.26.1
- **Copy the pull request's link.** The pull request row at the top of the Review panel has a copy button (also in its right-click menu), and the review page and the Overview have a small copy icon in their headers. All three copy the GitHub link of the pull request.

### 0.26.0
- **Copy a file's path from the Review panel.** Right-click a file or folder and choose **Copy Local Path** (the file in the clone that is open in your window), **Copy Relative Path** (from the repository's top) or **Copy GitHub Link** (a permanent link to the file at the pull request's latest commit, or at its base for a deleted file). Select several rows to copy one line each.

### 0.25.2
- **No change to the extension.** Releases are now published from GitHub Actions with Marketplace trusted publishing instead of an upload by hand.

### 0.25.1
- **Pending comments are listed in the Submit review box.** Instead of a section in the Review panel, click **Submit review** and the box shows your pending comments on every file, in a foldable **Pending comments** section under the Comment, Approve and Request changes options, as on github.com, in a scrolling list of limited height: each rendered as it will read on GitHub (Markdown, code blocks highlighted) with its file and cell or line. A click on one closes the box and jumps to it. **Notebook Review: Go to Pending Comment…** still gives a searchable pick.

### 0.25.0
- **Your pending comments, in one list.** The Review panel has a **Your pending comments** section at the top whenever you have a pending review: one row for each comment, with its text, its file and its cell and line. Click a row and the review page of that file opens (or comes forward) at the conversation, unfolded and flashing; with the text diff as the default view, the diff opens at the comment's line. **Notebook Review: Go to Pending Comment…**, the list button in the panel's title bar and the pending count in the Submit review box open the same list as a searchable pick, so a draft no longer has to be looked for file by file. A page showing an earlier commit goes back to the default range first, as it takes no comments.
- **Hiding comments applies to one pull request.** The **Comments** filter was remembered for every pull request, so hiding comments on one hid them on the next. The choice now belongs to the pull request it was made on, and a pull request you open for the first time starts from `nbreview.showComments` (all comments by default).

### 0.24.1
- **Fix: "Since your review" showed nothing after you replied to a thread following a push.** GitHub puts the pull request's latest commit on every review you make, including one that only holds replies, so a reply sent after new commits made your "last review" the latest commit and hid every change since the review you actually did. A review that only replies to existing threads, with no text and no new comment, no longer counts as your last review.
- **Picking a range reads the pull request again.** Choosing All changes, Since your review or a commit in the list now fetches the latest state first, so new commits and a new review show up without a separate Refresh.

### 0.24.0
- **Go to definition stays in the review.** When the definition is in a file that the pull request changes, the review page shows it instead of an editor: in the same notebook the page scrolls to the cell, and for another file its review page opens at the line. The line is unfolded and the name is marked for a moment, with its diff and comments. **Back** in the toolbar, or Alt+Left, returns to where you clicked. Definitions in other files and libraries still open in VS Code's editor, and a name with several definitions still opens VS Code's peek view. A page that shows an older commit (a range picked in the commit list) opens the definition in the editor.

### 0.23.1
- **Fix: a pull request opened right after VS Code started was replaced by the previous one.** At start-up the extension reopens the pull request you were reviewing. When that took a while and you opened another pull request meanwhile, the previous one came back a few seconds later and the new one's tabs closed. The pull request you open last now stays open; **Close** also stops a reopen that is still loading.

### 0.23.0
- **Go to definition without a clone.** Ctrl+click (⌘+click) a name in the review page also works when no clone of the pull request's repository is open in VS Code. The extension copies the files it needs from the pull request's latest commit to its own storage, and your language server reads them there: other notebook cells, the same file and installed libraries. For Python, a name imported from another file of the repository is followed through its import statement, also through a package's `__init__.py`. A note says once that a copy is used. The name is now underlined while Ctrl (⌘) is down also without a clone.
- With a clone, a Python name that the language server doesn't find (as in a `src/` layout it isn't set up for) is also followed through its import statement. Words in comments and strings are not followed.

### 0.22.1
Fixes found by testing 0.20–0.22 by hand in the packaged extension:
- **Fix: a comment on a line with a key quoted the key.** Comments made here quote the lines they are about, so a comment on a line with a password published it again, also one started from a finding's **Comment** button. Keys in the quoted lines are now hidden.
- **Fix: go to definition said "no definition" on the first click** on a file that VS Code hadn't opened yet, or right after VS Code started, before the language server had read it. It now asks again for a few seconds.
- A name with many definitions (pandas' `groupby` has 17 overloads) opens VS Code's peek view at your local copy of the line, as F12 does, instead of a list of full paths. A list of definitions found by name in several files shows each file's name and a short folder.
- Ctrl+click (⌘+click) works as soon as the page is open. Before, it did nothing until the page had found the local clone, which could take a while after VS Code started.

### 0.22.0
- **Go to definition from the review page.** Ctrl+click (⌘+click) a name in a notebook cell or a file to go to its definition. The name is underlined while the key is down. VS Code's own language server (Pylance for Python) finds it in your checkout, so it follows imports, other notebook cells and installed libraries, and it opens beside the page. This needs the folder open in VS Code to be a clone of the pull request's repository. When your checkout isn't at the pull request's latest commit, a note says the definition comes from your checkout.
- **Open in workspace**: a button in each cell's header opens the cell, or the file at its first changed line, in VS Code's own editor.

### 0.21.2
- **Clear errors when GitHub has problems.** When GitHub failed on its side, for example during an outage, the error said only that the answer was not valid JSON, or "Something went wrong". The notification now says that GitHub may be having problems, with a **Check GitHub Status** button that opens githubstatus.com.
- Marking files viewed now sends a failed batch once more before it reports an error.

### 0.21.1
- **Fix: changes shown as unchanged when the base branch has moved on.** The old side of each file was read at the latest commit of the base branch. When that branch had since taken some of the same changes (for example from another merged pull request), those cells and lines showed as unchanged. The old side is now read where the pull request branched off, as on github.com.

### 0.21.0
- **Pick what to compare.** The review page's **Whole PR / Since your review** switch is now a picker, as on github.com: **All changes**, **Since your review**, or the changes in one commit (click) or a run of commits (Shift-click). It lists the pull request's commits with their authors and times, greys out those that don't change the open file, and marks your last review. The commits the page compares are ticked.
- **Since your review by default.** A file that changed after your last review now opens on the changes since then. Any other file opens on all its changes. A range you pick applies to every file until you pick another.
- A range that ends before the latest commit is read-only: GitHub takes comments on the latest version only, so the page says so and hides the threads. The checks' findings show only for what the range changed.

### 0.20.0
- **Checks on what the pull request adds.** The review page now reports possible keys, tokens and passwords, absolute paths into a home folder and, in notebooks, cells that ran out of order or not in one clean run, outputs not updated after the code changed, error outputs and outputs over 1 MB. Findings show at the top of their cell, with a mark on the line or output, and **Comment** starts a review comment from one (keys are masked and never go into the comment). The toolbar's **checks** button lists them, and the Review panel shows `⚠` and a count on files with findings, with the list in the tooltip. Keys and paths that were there before the pull request are not reported. New setting `nbreview.checks` (on by default).

### 0.19.0
- **Merge from the Overview.** A green **Squash and merge** button (or **Create a merge commit**, or **Rebase and merge**: its arrow lists the ways the repository allows, and the one you used last comes first) opens a confirm box with the commit title and description GitHub would write, which you can edit. **Confirm** (`Ctrl+Enter`) merges. The merge is sent with the commit the page last saw, so GitHub refuses it if anything was pushed since; the page also warns when commits arrived after the files were loaded, with **Load them**. When it can't be merged yet, the button is grey and says why.
- **Ready for review** on a draft, **Update branch** when the base branch has moved on and is required, and **Delete branch** after the merge (click twice; github.com can restore it).
- The Overview's **Merge on GitHub** link is gone: the merge happens in VS Code now.
- The timeline shows when a pull request's branch was deleted.
- Fix: after an update with **Restart Extensions**, an Overview tab that was open kept the old version's page, which no longer did anything. It is now replaced by a working one.

### 0.18.0
- **Pull request Overview.** Clicking the pull request at the top of the Review panel now opens its Overview in VS Code, instead of github.com in the browser (the panel's GitHub button still does that). It answers "can this be merged?" first, in one line with the first thing in the way, then shows the reviews, the checks (failing first, with *Required* tags, run times and **Details** links) and whether the branch has conflicts or is out of date. Below are the description and the whole conversation as on github.com, with each review's threads under it, the commented lines of the cell or file, and **Show in notebook** to open the cell in the review page. A side card shows your progress through the files, your pending comments and the unresolved threads, with **Continue reviewing** and **Submit review**. Filter the conversation to comments only, or hide resolved threads. The page refreshes when it is shown again after a minute, after you submit a review, and every 15 seconds while checks run. It only reads: **Merge on GitHub** opens the pull request on github.com when it is ready.
- The pull request's row in the Review panel shows the verdict ("Ready to merge", "Checks failing", "Waiting for review"…) with a coloured icon, and its tooltip the reviews and checks.
- **#123** in the review page's toolbar opens the Overview too.

### 0.17.1
- Images and plots in the review page are shown whole, fitted to the page, instead of at full size in a box that scrolls. An image file's picture sits in the middle of its card.

### 0.17.0
- **Images in the review page.** A changed image file (PNG, JPEG, GIF, WebP, BMP, ICO, AVIF) shows as a picture instead of "This is a binary file". A changed image gets the same Side by side, Swipe, Onion skin and Difference views as a changed plot, with its type, size in pixels and file size; an added or removed one shows as it is. Comment on the image with the file's comment button. An SVG file shows its source diff as before, and its picture below.
- **Images and binary files in the text diff.** **Text diff** opens an image in VS Code's own image preview, old and new side by side, and any other binary file in whatever VS Code shows it with, instead of the file's bytes as garbled text.

### 0.16.0
- **Hide comments, or only the resolved ones.** A new **Comments** filter shows all conversations, only the unresolved ones, or none. Choose it from the funnel button in the review page's toolbar, the Review panel's title bar or a text diff's title bar, or with **Notebook Review: Show All Comments**, **Show Unresolved Comments Only** and **Hide All Comments**. It applies to every file and view at once and is remembered: hidden threads are left out of the review page and the text diff, and with no comments shown the Review panel drops its 💬 counts. The page's button says how many conversations are hidden. Your own pending comments always show, so a comment you have just written never disappears. It replaces the review page's old "Hide resolved threads" button, which only applied to one page. The new setting `nbreview.showComments` gives the default.
- Fix: after an update with **Restart Extensions**, a review page that was open kept the old version's page, which no longer did anything, and opening the file again made a second tab. Such a page is now replaced by a working one for the same file when it is shown.

### 0.15.0
- **Mark a whole folder as viewed.** Folders in the Review panel, and the **Notebooks** and **Other files** groups, have a Viewed checkbox: tick one to mark every file below it as viewed on GitHub, at any depth, for example all the tests at once. It is ticked when every file below is viewed. Right-click a folder for **Mark Folder as Viewed** or **Mark Folder as Not Viewed**; from the Command Palette the same commands let you pick any folder, which also works in the list layout.
- Marking many files viewed takes a few requests to GitHub instead of one per file. The checkboxes change at once; while GitHub saves them, the Review panel shows its progress bar, and the status bar says how many files are being marked.

### 0.14.1
- Fix: a suggestion on several lines, of which only the last is in the pull request's diff, is now posted as a plain code block. Before, committing it on GitHub replaced only the last line with all the selected lines, so the lines above it appeared twice. The same applies to a cell whose source is stored as one string in the notebook.
- Fix: a suggestion keeps its `$` signs. Before, `$$` (as in LaTeX in a Markdown cell) became `$`.

### 0.14.0
- **Comment on each list item.** In rendered Markdown, every list item (nested items too) and every paragraph in a quote has its own `+`. Before, a list or a quote had one `+` for all of it.
- A comment on rendered Markdown no longer lands on the blank line after a list: it goes on the last line of the item's own text.

### 0.13.2
- Fix: outdated comment threads that are not resolved are no longer folded. Only resolved threads start folded, in the review page and in the text diff. Outdated threads still show the *outdated* label.

### 0.13.1
- README: a link to the Marketplace listing, and the two ways to open a pull request (the Command Palette, or a clone of the repository) at the top.

### 0.13.0
- **Change map**: a strip down the right edge of the review page shows where the removed and added lines and words, changed outputs and comment threads are, with the part of the page in view; a click scrolls there.
- A changed code block in Markdown (a file tree in a README, a list of commands) has its changed lines marked instead of the whole block.

### 0.12.0
- **Every file in the review page**: Python modules, configs, tests and Markdown open in the same page as notebooks, with the same toolbar (Viewed, Next file, Since your review, Hide noise, Submit review), line comments and comments on the whole file, threads, reactions and resolving. Code is highlighted in the usual languages of a data-science repository, and Markdown files are rendered with the changed words marked. **Text diff** still opens VS Code's own diff. `nbreview.defaultView` applies to every file.
- ↑ and ↓ in a file's page step from change to change.

### 0.11.0
- **Compare changed plots**: Side by side, Swipe, Onion skin and Difference views for plots that changed, in the review page. Difference marks the changed pixels and says how much of the plot changed, ignoring faint re-rendering differences.
- Fix: the comment box said "a output comment".

### 0.10.0
- **Hide noise**: a switch in the review page folds away cells whose only change is their outputs (the notebook was run again) or whitespace in their source (the code was reformatted; compared like `git diff -w`, blank lines included), and shows how many there are. Setting `nbreview.hideNoise` gives the default.
- Changed lines are counted in source lines, in the review page and the Review panel, instead of GitHub's count of the notebook's JSON lines, which for a run notebook are mostly outputs and metadata. A notebook that was only run again is marked *outputs only*, one with only metadata changes *metadata only*; GitHub's counts are in the tooltip.

### 0.9.0
- **Resolve and unresolve conversations** from the review page (button under each thread) and the text diff (thread title bar). The comment counter shows unresolved threads, a filter hides resolved ones, and the Review panel's 💬 counts unresolved threads.
- **Edit and delete your posted comments**, not only pending ones. A comment's cell header and marker are kept, and a suggestion in it is encoded again for the notebook.
- **Reactions**: add or take back GitHub's eight reactions on any posted comment, in the review page and the text diff.
- **Changes since your last review**: files changed since you last reviewed (or since you marked them viewed) are marked *new*; the review page's **Since your review** switch and the history button next to a file show only those changes.
- Suggestions made here show as code again when read back or edited, instead of as notebook JSON lines.

### 0.8.2
- `npm run smoke`: a check of the packaged extension, freshly installed and updated in place, run before each release.
- Fix: **View as List** / **View as Tree** failed with "nbreview.fileLayout is not a registered configuration" after updating the extension without reloading the window. The buttons now remember the choice themselves instead of writing the setting, which gives the default.

### 0.8.1
- The Review panel groups the changed files into folders, like the Explorer, with single-folder chains merged (`src/pkg/models`). **View as List** in its title bar switches to the flat list (setting `nbreview.fileLayout`). **Next file** follows the order shown.

### 0.8.0
- Comments on every file: the diffs of other changed files (Python, configs, tests…) show their review threads and have comment widgets (line comments, single comments, replies) in the same review.
- **Mark as viewed**, **Next file** and **Submit review** buttons in the title bar of every diff, and **Next file** in the visual review's toolbar.
- Generated nbdev modules are listed with the other files; marking a notebook viewed no longer marks its modules unless `nbreview.markGeneratedFilesViewed` is on.
- Fix: links in the review page (the pull request number, links in comments and Markdown) opened twice, in the browser and in VS Code; they now open once, in the browser.

### 0.7.0
- Word-level diff in Markdown cells: the paragraphs, headings, list items and table cells of the two versions are lined up, and only the changed words are marked (red on the old side, green on the new), with bold, links, code and inline maths kept. Added and removed paragraphs are marked as a whole; changed formulas and code blocks are tinted.

### 0.6.1
- The review page uses the full width of the editor instead of stopping at 1600 px, so long lines don't wrap on wide screens.

### 0.6.0
- Pending comments are saved in your pending review on GitHub instead of on this computer. They survive restarts, reinstalls and other machines, stay private to you until you submit, and work together with github.com: comments started there show up here as pending, and either can submit the review.
- Edit, delete and reply to pending comments on GitHub; deleting the last one discards the empty review. **Discard review** deletes a whole pending review.
- "Add single comment" is unavailable while you have a pending review, as on github.com.
- A comment on a cell output stays attached to that output (it used to come back on the cell header), and a comment on several lines keeps its whole range.
- Fix: review tabs show the right pull request number after switching pull requests.

### 0.5.0
- **Add single comment**: post a comment or a reply to GitHub straight away, outside the review, from the review page and from the text diff. It works on lines, cells, outputs and whole files, and doesn't touch a review you have pending on github.com.
- Fix: a review tab that was open when VS Code restarted showed blank until the sidebar was opened.
- Fix: jumping to a change or comment no longer hides it under the toolbar when the toolbar wraps onto two rows.

### 0.4.1
Measured with `npm run bench` against 0.4.0 (mean saving, 95% confidence interval):
- Opening a pull request is about twice as fast: the pull request, its files, review threads and viewed flags are requested at once, and file contents 16 at a time. A pull request with 109 changed files and 14 notebooks opens in 1.6 s, not 3.4 s (saved 1.80 s, CI 1.72–1.88 s).
- The extension loads in half the time: rendering (KaTeX, markdown-it, highlight.js) is loaded when a notebook is first opened. 16.8 ms, not 34.3 ms (CI 17.3–17.6 ms saved).
- The review page is built 30% faster and its data is 35% smaller: unchanged cells are highlighted and sent once, not twice. 34.9 ms, not 50.2 ms, for three notebooks with 230 cells (CI 15.1–15.6 ms saved).
- The package is 481 KB, not 525 KB: the page's 13 icons are built in instead of the whole icon font.
- Fix: unchanged cells you expand show their code instead of a folded placeholder.

### 0.4.0
- A **Pull Requests** list in the sidebar: this branch, waiting for my review, changing notebooks, created by me, with the number of changed notebooks on each.
- **Open Pull Request…** is a searchable list of those pull requests; a number, `owner/repo#123` or URL still works.
- The list refreshes when you switch branches, after you submit a review, and when you come back to VS Code.

### 0.3.0
- One-step review submission: a "Finish your review" box in the review page, and a single picker in VS Code with the summary and Comment, Approve or Request changes.
- Notebook Review is for any repository with notebooks; nbdev support is an extra.
- Icon, MIT license, smaller package (520 KB).

### 0.2.0
- Visual review page: rendered Markdown with LaTeX, highlighted code diffs, outputs before and after, folded unchanged cells and lines.
- Comments on lines, paragraphs, whole cells and outputs, shared with the text diff.
- Editable pending comments.
- GitHub "Viewed" checkboxes.

### 0.1.0
- First version: notebook text diff with comments that post to GitHub, and existing review threads on their cells.

## License

MIT. See [LICENSE](LICENSE).
