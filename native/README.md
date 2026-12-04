# nbreview-native

A prototype of Notebook Review as a standalone desktop app, written in Rust on
[GPUI](https://gpui.rs/) with the [GPUI Kit](https://github.com/longbridge/gpui-kit)
components. It reviews the Jupyter notebooks and other files of a GitHub pull request
without VS Code.

## What it does

- Opens a pull request and lists its changed files, with Viewed checkboxes and comment counts.
- Shows a notebook cell by cell: cells are matched by id, then by content. Each cell gets a
  side-by-side or unified diff with syntax and word-level highlights. Unchanged cells start
  folded. Moved, added and removed cells are marked.
- Renders Markdown cells and Markdown files above their source diff.
- Shows text outputs, errors and images. Outputs that need a browser (HTML, Plotly, widgets)
  show their MIME types and plain-text form only.
- Shows review threads on the cell line they belong to. Comments made by the VS Code
  extension carry a hidden marker, which puts them back on their cell.
- Adds a comment to your pending review from the `+` button beside a line, with the same
  marker and cell header as the extension writes. Submits the review as Comment, Approve or
  Request changes, or discards it.

Not in this prototype: replies, edits, reactions, resolving threads, LaTeX math, Quarto,
the Overview, stacked pull requests, commit ranges and code navigation.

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
| `src/core/` | Pure review logic with unit tests: the notebook parser with raw JSON lines, cell matching and line diff, patch lines, comment markers. Ported from the extension's `src/core`. |
| `src/github.rs` | Blocking GitHub client: REST for files and contents, GraphQL for threads, the pending review and viewed flags. |
| `src/model.rs` | One changed file as the window shows it. |
| `src/app.rs` | The window. |

`cargo test` runs the unit tests.
