# nbreview-native

A prototype of Notebook Review as a standalone desktop app, written in Rust on
[GPUI](https://gpui.rs/) with the [GPUI Kit](https://github.com/longbridge/gpui-kit)
components. It reviews the Jupyter notebooks and other files of a GitHub pull request
without VS Code.

## What it does

The window copies the layout of the extension's review page and Review panel, in VS Code's
Dark Modern colours.

- The left panel shows the pull request and its changed files, with Viewed checkboxes,
  comment counts and git status letters.
- A notebook shows one card per cell. Cells are matched by id, then by content. Each card has
  a coloured edge for its status and pills for moved cells and changed outputs. Runs of
  unchanged cells, and long unchanged stretches inside a cell, fold into one line.
- Source diffs are side by side or unified, with syntax colours and the changed words marked.
- Markdown cells and Markdown files show rendered, BEFORE and AFTER, block by block, with a
  bar beside each changed block and the changed words marked. TeX formulas show as Unicode
  text (`σ(β₀ + β₁d)`). A Rendered | Source switch shows the source diff instead.
- Outputs show BEFORE and AFTER when they changed: text, errors and images. Outputs that need
  a browser (HTML, Plotly, widgets) show their MIME types and plain-text form only.
- Review threads show on the line or cell they belong to. Comments made by the VS Code
  extension carry a hidden marker, which puts them back on their cell. Resolved and outdated
  threads start closed.
- The `+` button beside a line or Markdown block opens a comment box; Shift-click on another
  line makes it a range. The comment icon in a card's header comments on the whole cell or
  file. Comments go to your pending review, with the same marker and cell header as the
  extension writes. Threads take replies and can be resolved.
- Submit review opens a box for the summary and the verdict (Comment, Approve, Request
  changes), and can discard the pending review.

Not in this prototype: editing and deleting comments, reactions, Quarto, the Overview,
stacked pull requests, commit ranges, image compare modes and code navigation.

## Run

```sh
cargo run --release -- OWNER/REPO#123          # or a pull request URL
cargo run --release -- --local base.ipynb head.ipynb
```

The GitHub token comes from `GH_TOKEN` or `GITHUB_TOKEN`, else from `gh auth token`.

On Linux the build needs the X11, Wayland, xkbcommon and Vulkan development packages
(on Ubuntu: `libxkbcommon-dev libxkbcommon-x11-dev libwayland-dev libvulkan-dev
libx11-xcb-dev libasound2-dev`). GPUI Kit 0.12 needs Rust 1.98 or later.

## Layout

| Path | What it is |
|---|---|
| `src/core/` | Pure review logic with unit tests: the notebook parser with raw JSON lines, cell matching and line diff, word diff, Markdown blocks, TeX to Unicode, patch lines, comment markers. Parts are ported from the extension's `src/core`. |
| `src/github.rs` | Blocking GitHub client: REST for files and contents, GraphQL for threads, the pending review and viewed flags. |
| `src/model.rs` | One changed file as cards of source rows, with both versions of Markdown text. |
| `src/layout.rs` | The page as a flat list of items (card heads, rows, threads, Markdown blocks, outputs), so the list draws only what is on screen. |
| `src/syntax.rs`, `src/theme.rs` | Syntax colours and the Dark Modern palette. |
| `src/app.rs` | The window's state and actions. |
| `src/ui/` | Drawing: the panel, toolbar and status bar (`mod.rs`), the page items (`page.rs`), threads and the comment box (`thread.rs`), small controls (`widgets.rs`). |

`cargo test` runs the unit tests.
