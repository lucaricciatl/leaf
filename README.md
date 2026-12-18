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
- `latexmk` in `.leaf-build/`, incremental, cancellable; compile on idle
  (debounced), on `⌘⏎`, or on save.
- Engine per project: `pdflatex`, `xelatex`, `lualatex`, or `auto`
  (honours `% !TEX program = …` and picks xelatex when `fontspec` is loaded).
- Compiler log parsed into Problems with file:line — click a row to jump to it.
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

**Margin notes and comments** (Insert menu, or the Notes sidebar)
- `⌘⌥M` inserts `\marginpar{\raggedright\footnotesize …}` at the cursor line from a
  small dialog — real LaTeX margin notes that print in the PDF.
- `⌘⌥C` leaves a review comment anchored to the current line. Comments live in
  `.leaf-comments.json` beside the project (never compiled), show as an amber gutter
  mark, and are listed in the Notes tab; click one to jump to its line.
- Comments re-anchor themselves by matching the line's text if you edit above them.

**Terminal** (drawer → Terminal)
- Runs any command inside the project folder with your login shell, streaming output.
- Command history with ↑/↓, `⌘.` to stop, quick chips for `latexmk`, build files,
  `tail` of the log, and opening `.leaf-build` in Finder.
- This is the place to poke at a failing build: the raw `latexmk`/`pdflatex` output,
  `aux`/`bbl` state, and exit codes are all visible.

**Project**
- Open button (⌘O), recent projects, Close Project; unsaved edits are flushed before
  switching, so nothing is lost when you hop between papers.
- Per-project root document and engine.
- Files: create, rename, move to Trash, reveal in Finder; set any `.tex` as root.
- Outline follows `\input`/`\include`, with word count for the whole document.

## Keyboard

| Shortcut | Action |
| --- | --- |
| `⌘⏎` | Compile |
| `⌘S` | Save (autosave is on anyway) |
| `⌘⇧J` | Jump to the PDF at the cursor (SyncTeX) |
| `⌘O` | Open project |
| `⌘⇧N` | New project |
| `⌘B` | Toggle sidebar |
| `⌘⇧P` | Toggle PDF pane |
| `⌘,` | Settings |
| `⌘⌥M` | Insert margin note |
| `⌘⌥C` | Add review comment |
| `⌘⌥P` | Add LaTeX package |
| `⌘F` | Find in file |
| `⌘` `+` / `−` / wheel | Zoom the PDF |

## Develop

```bash
npm install
npm start                 # build + launch
npm run dev               # esbuild in watch mode (launch Electron separately)
npm run e2e               # 50 headless assertions against the real window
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
