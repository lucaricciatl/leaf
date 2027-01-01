# Leaf

A fast, local LaTeX workspace for macOS. Edit, compile and preview LaTeX with
SyncTeX in both directions — no account, no upload, no browser tab.

Built on Electron, CodeMirror 6 and PDF.js; compiles with the TeX Live you already
have installed (`latexmk` + `synctex`).

```
/Applications/Leaf.app          installed build
~/Dev/leaf                     source
```

## What it does

**Editing**
- CodeMirror 6 with LaTeX syntax colouring, code folding, search, bracket matching.
- Snippets and completions: `\commands`, environments, `\ref{…}` from labels found
  anywhere in the project, `\cite{…}` from `.bib` keys, `\input{…}` and
  `\includegraphics{…}` from real file names, packages after `\usepackage{`.
- Pressing Return after `\begin{env}` inserts the matching `\end{env}`.
- Multi-file projects, tabs, drag-resizable panes, autosave.

**Compiling**
- `latexmk` in a freshly emptied `.leaf-build/`, cancellable; compile on idle
  (debounced), on `⌘⏎`, or on save.
- Engine per project: `pdflatex`, `xelatex`, `lualatex`, or `auto`
  (honours `% !TEX program = …` and picks xelatex when `fontspec` is loaded).
- Sidecar files (`.aux`, `.bcf`, `.bbl`, `.blg`, `.out`, `.fdb_latexmk`, …) left
  beside the document are moved into `.leaf-build/stale/` before the run: TeX
  resolves those names against the project root too, so a stale copy would be read
  instead of the one the build just wrote. The compiled `.pdf` is left alone.
- Source files are checked for bytes TeX cannot read (NUL, DEL, control bytes,
  invalid UTF-8) before the engine runs, so a damaged or re-encoded file is
  reported at its own line — not as "Text line contains an invalid character" in a
  generated `.aux`. A failure that points inside the build folder is retried once
  on a clean folder, then explained in Problems against the document.
- Compiler log parsed into Problems with file:line — click a row to jump to it.
- BibLaTeX works in a single compile: biber runs inside the same latexmk pass, and
  Problems are read from the final engine pass, so a build that resolved its
  citations does not report "Citation undefined" from an earlier pass. biber and
  bibtex failures are quoted from the `.blg`, not just "See file main.blg".
- Full raw log one click away.

**Preview**
- PDF.js, continuous pages, lazy rendering, fit-width or custom zoom.
- SyncTeX forward: `⌘⇧J` (or `⌘`-click in the editor) scrolls the PDF to the
  cursor and flashes the target box.
- SyncTeX inverse: double-click anywhere on the page to jump the editor to the
  source line.

**Settings** (`⌘,` or the gear button)
- Appearance: Dark / Light / System theme, accent colour (violet, teal, blue,
  amber, rose), editor font size, line height, line numbers, soft-wrap.
- Compiling: auto-compile presets (Off / Fast / Balanced / Slow) plus a custom idle
  delay, and "open problems when a compile fails".
- Debug: show or hide the terminal tab.
- Everything is stored per user and applied live — no restart.

**Packages** (Insert → LaTeX Package…, or the project menu)
- A catalog of ~37 common packages with descriptions and categories; search filters
  it, and typing any other name adds that package too.
- Already-loaded packages are detected and marked, so you cannot add one twice.
- `\usepackage{…}` is written into the preamble of the root document, above
  `\begin{document}` and before hyperref/cleveref, then the project recompiles.

**Images and files** (File → Add Files…, Insert → Image…, or drag & drop)
- Add any file or folder: the sidebar's ↑ button, `⇧⌘A`, the folder context menu, or
  drop it on the window. Dropped folders keep their structure (dot-dirs like `.git`
  are skipped); name collisions get `-1`, `-2` suffixes instead of overwriting.
- Where a drop lands decides what happens: on a folder row it goes into that folder,
  on the document images go to `assets/` and are inserted as figures, anywhere else
  (sidebar, PDF pane) they are just filed in the project root.
- Images added through Insert → Image… (`⌥⌘I`) go to `assets/` and a full figure
  environment (`\begin{figure}` with `\centering`, `\includegraphics`,
  `\caption{}`, `\label{fig:…}`) is inserted at the cursor with the caret left in the
  caption. `graphicx` is added to the preamble if it is missing — once.
- Clicking an image in the tree shows it inline (dimensions, copy path, reveal) with
  an Insert Figure button; right-click an image for the same actions.
- `\includegraphics{…}` paths are written relative to the document that receives
  them, so figures work from section files too. `.svg`/`.eps` are imported and
  previewed but inserted commented out: pdfLaTeX cannot read them directly.
- In the browser-hosted build (`leaf-web`) drops are uploaded instead of copied from
  disk, and dropped folders are not supported — see `/root/apps/leaf-web/README.md`.

**Margin notes and comments** (Insert menu, or the Notes sidebar)
- `⌘⌥M` inserts `\marginpar{\raggedright\footnotesize …}` at the cursor line from a
  small dialog — real LaTeX margin notes that print in the PDF.
- `⌘⌥C` leaves a review comment anchored to the current line. Comments live in
  `.leaf-comments.json` beside the project (never compiled), show as an amber gutter
  mark, and are listed in the Notes tab; click one to jump to its line.
- Comments re-anchor themselves by matching the line's text if you edit above them.

**Terminal** (drawer → Terminal)
- Runs any command inside the project folder with your login shell, streaming output.
- Available in the hosted build too, when the deployment sets `LEAF_ALLOW_TERM=1`
  (see `leaf-web/README.md` — there it is a shell for anyone who can reach the port).
- Command history with ↑/↓, `⌘.` to stop, quick chips for `latexmk`, build files,
  `tail` of the log, and opening `.leaf-build` in Finder.
- This is the place to poke at a failing build: the raw `latexmk`/`pdflatex` output,
  `aux`/`bbl` state, and exit codes are all visible.

**Project**
- Open button (⌘O), recent projects, Close Project; unsaved edits are flushed before
  switching, so nothing is lost when you hop between papers.
- Back to the list from anywhere: the house button in the top bar, `⌘⇧O`, or
  All Projects in the project menu. The list shows each project's first page — the
  preview of its last build — with the page count, or "no PDF yet" if it has never
  compiled.
- Rename a project: **Rename Project…** in the project menu, or right-click
  (long-press) its card in the list. That renames the folder it lives in, carries
  the saved settings and recent entry with it, and reopens the project (open tabs
  included) at the new path. Names with `/`, `:` and friends are refused.
- Starting Leaf lands on the project picker (Open / New / recently opened) instead
  of reopening whatever was open last time. An explicit path — `leaf /path/to/project`,
  `LEAF_OPEN_PATH=/path`, or opening a folder with the app — still goes straight in.
- Root document: the file that gets compiled. The chip in the top bar always lists every
  `.tex` in the project, subfolders included, even when there is only one — pick the root
  there or from a file's right-click menu. The choice is remembered per project.
- Renaming keeps the project consistent. If the renamed file was the root, the root
  setting, the PDF name and every `% !TEX root = …` in child files follow it, and it
  recompiles. Renaming a section rewrites the `\input{}`, `\include{}` and `\subfile{}`
  lines that point at it, from whichever folder the reference is written in. Commented
  out references are left alone.
- Per-project engine: `auto`, `pdflatex`, `xelatex` or `lualatex`.
- Files and folders: create either one from the sidebar footer (new folder, new
  file) or from any row's context menu — a folder's own menu creates inside it,
  `⌘N` makes a new file, and the new entry is expanded and shown. Rename, move to
  Trash, reveal in Finder.
- Move things between folders: drag a row onto a folder row (or onto the tree for
  the project root), or use **Move to…** in the row's menu, which lists the
  project's folders — that is the way to do it with a finger. `\input{}`,
  `% !TEX root` and `\includegraphics{}` are rewritten to the new path, in both
  builds, and the open tab follows.
- Export: the two arrows in the top bar. **Export project** writes a ZIP of the
  sources, figures and `.bib` (never `.leaf-build/`); **Export PDF** saves the
  compiled PDF. Desktop opens a save dialog and reveals the file; the hosted build
  hands the file to the browser's downloads. Both also live in the project menu
  (tap the project name on a phone).
- Outline follows `\input`/`\include`, with word count for the whole document.

## On a phone

The hosted build (`leaf-web`) opens on a phone as a one-pane workspace:

- Below 860px the shell collapses to a single pane with a **Code | PDF** switch in
  the top bar. The PDF takes the whole screen while it is selected, and a manual
  compile jumps straight to it.
- The file tree lives behind the ☰ button as an overlay drawer: tap a file to open
  it (the drawer closes), tap the shaded area to dismiss it.
- Long-press a file or folder for the same menu a right-click gives on the desktop.
- Controls grow to finger-sized targets, the editor uses at least 16px text (below
  that iOS zooms the page on focus), and the bars keep clear of the notch, the home
  indicator and the on-screen keyboard.

Desktop widths and the Electron app are untouched: the layout settings (sidebar
width, PDF width, collapsed state) are only ever read and written there, so a phone
session cannot rewrite the desktop window.

## Keyboard

| Shortcut | Action |
| --- | --- |
| `⌘⏎` | Compile |
| `⌘S` | Save (autosave is on anyway) |
| `⌘⇧J` | Jump to the PDF at the cursor (SyncTeX) |
| `⌘O` | Open project |
| `⌘⇧O` | All projects (back to the list) |
| `⌘⇧N` | New project |
| `⌘B` | Toggle sidebar |
| `⌘⇧P` | Toggle PDF pane |
| `⌘,` | Settings |
| `⇧⌘A` | Add files to the project |
| `⌥⌘I` | Add an image and insert it as a figure |
| `⌘⌥M` | Insert margin note |
| `⌘⌥C` | Add review comment |
| `⌘⌥P` | Add LaTeX package |
| `⌘F` | Find in file |
| `⇧⌥E` | Export the project as a ZIP |
| `⇧⌥D` | Export the compiled PDF |
| `⌘` `+` / `−` / wheel | Zoom the PDF |

## Develop

```bash
npm install
npm start                 # build + launch
npm run dev               # esbuild in watch mode (launch Electron separately)
npm run e2e               # 62 headless assertions against the real window
npm run test:assets       # asset import helpers (no Electron needed)
npm run dist              # .dmg + .zip into release/
```

`src/` holds the renderer (CodeMirror editor, PDF pane, app shell, TeX parsing).
`electron/` holds the main process: `main.js` (window + IPC), `texbuild.js`
(compile, log parsing, SyncTeX), `scaffold.js` (templates), `e2e.js` (the harness).

The end-to-end harness drives the actual UI: it opens a throwaway copy of the
article template, types, compiles, injects a broken command, asserts the parsed
error and the click-to-line jump, checks forward/inverse SyncTeX, switches
engines, exercises the settings (theme, font size, auto-compile off), runs shell
commands in the terminal, switches and closes projects, drags the gutter, and
compiles all five project templates. Results land in `$TMPDIR/leaf-e2e/results.json`.

## Notes

- Builds are ad-hoc signed for local use; there is no Developer ID / notarisation,
  so a downloaded copy would need `xattr -dr com.apple.quarantine /Applications/Leaf.app`
  or a right-click → Open on first launch.
- Build output (`.leaf-build/`) sits inside the project and is written to
  `.gitignore` on project creation.
