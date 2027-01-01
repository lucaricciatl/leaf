// Leaf — application shell: projects, tabs, compile loop, outline, sync.
import { createEditor, setCompletionContext } from './editor.js';
import { PdfView, renderThumb } from './pdfview.js';
import { buildOutline, collectLabels, collectCitations, documentWords } from './tex.js';

// The browser build gets its `window.leaf` from a shim (/webapi.js) served next
// to this bundle. A long-lived tab can end up running a newer bundle against an
// older shim, which only shows up the moment a newer call is used ("this build
// cannot upload files"). Pull a fresh shim once instead of failing.
let api = window.leaf;
let shimRepairTried = false;

async function ensureShim(names) {
  const has = (n) => !!api && typeof api[n] === 'function';
  const missing = (names || []).filter((n) => !has(n));
  if (!missing.length) return true;
  if (shimRepairTried) return false;
  // The desktop app has no shim: its bridge is baked into the app.
  if (api && api.pathForFile) return false;
  shimRepairTried = true;
  await new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = '/webapi.js?v=' + Date.now();
    s.onload = resolve;
    s.onerror = resolve;
    document.head.appendChild(s);
  });
  api = window.leaf || api;
  return (names || []).every(has);
}
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));
const fmt = (n) => n.toLocaleString('en-US');

const S = {
  root: null, name: '', mainFile: null, files: [], fileList: [],
  tabs: [], activeTab: null, contents: new Map(),
  pdfRel: null, pdfPages: 0, currentPage: 1,
  previewPath: null,
  compiling: false, compileToken: 0, lastCompile: null, mainAlias: null, aliasHinted: false, sweptHinted: false,
  problems: [], log: '',
  outline: [], labels: [], citations: [], words: 0, comments: [],
  settings: {
    engine: 'auto', autoCompile: true, theme: 'dark', autoSave: true,
    editorFont: 13, wrap: true, compileDelay: 1100, openOnError: true, terminalTab: true,
    accent: 'violet', lineHeight: 1.62, lineNumbers: true,
  },
  engine: 'auto',
  expanded: new Set(),
  recents: [],
  projectMeta: {},
  thumbs: new Map(),
  thumbsBusy: false,
  timers: {},
  swapping: false,
  gen: 0,
  version: '',
  build: '',
  commit: '',
  booted: false,
};
const pendingOpens = new Map();
let pdfLoadPromise = null;

// ------------------------------------------------------------ editor/pdf --
const editor = createEditor($('#editor-host'), {
  onChange: onDocChanged,
  onCursor: ({ line, column }) => {
    $('#sb-cursor').textContent = `Ln ${line}, Col ${column}`;
  },
  onModClick: () => forwardSync(),
});

const pdf = new PdfView({
  scrollEl: $('#pdf-scroll'),
  pagesEl: $('#pdf-pages'),
  onPage: (n) => {
    S.currentPage = n;
    updatePdfMeta();
  },
});

// ------------------------------------------------------------- screen mode --
// Below 860px the shell is a phone: one pane at a time and the file tree slides
// over the editor. The CSS breakpoint does the looks; these helpers do the
// behaviour, and only ever touch the persisted layout settings in wide mode.
const compactQuery = window.matchMedia ? window.matchMedia('(max-width: 860px)') : null;
let screenMode = null;

function isCompact() { return !!(compactQuery && compactQuery.matches); }

function setScrim(on) {
  $('#side-scrim').classList.toggle('shown', !!on && isCompact());
}

function closeSidebar() {
  $('#app').classList.remove('m-side');
  setScrim(false);
}

function pdfPaneShown() { return !$('#app').classList.contains('pdf-hidden'); }

function updatePaneSwitch() {
  const pdfOn = pdfPaneShown();
  $$('#pane-switch .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.pane === (pdfOn ? 'pdf' : 'code')));
  $('#btn-pdf-toggle').classList.toggle('on', pdfOn && !isCompact());
}

function refitPdfSoon(ms = 40) {
  setTimeout(() => { try { pdf.refit(); updatePdfMeta(); } catch (_) {} }, ms);
}

// `persist` is only ever true from a desktop action: on a phone the pane choice
// is per-session, it must not rewrite what the desktop window shows.
function setPane(pane, { persist = false } = {}) {
  const showPdf = pane === 'pdf';
  if (showPdf && isCompact()) closeSidebar();
  $('#app').classList.toggle('pdf-hidden', !showPdf);
  if (persist) {
    S.settings.pdfHidden = !showPdf;
    api.state.patch({ settings: { pdfHidden: S.settings.pdfHidden } });
  }
  updatePaneSwitch();
  if (showPdf) refitPdfSoon(30);
}

function applyLayout() {
  const app = $('#app');
  const compact = isCompact();
  const mode = compact ? 'compact' : 'wide';
  const changed = screenMode !== mode;
  screenMode = mode;
  document.documentElement.dataset.screen = mode;
  if (compact) {
    // Desktop keeps "sidebar collapsed" in settings; the phone drawer is closed
    // by default and never writes back.
    app.classList.remove('side-collapsed');
    if (changed) {
      closeSidebar();
      app.classList.add('pdf-hidden');
    }
  } else {
    closeSidebar();
    app.classList.remove('m-side');
    app.classList.toggle('side-collapsed', !!S.settings.sideCollapsed);
    app.classList.toggle('pdf-hidden', !!S.settings.pdfHidden);
  }
  updatePaneSwitch();
  if (changed) refitPdfSoon(90);
}

// ----------------------------------------------------------------- utils --
function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(S.timers.toast);
  S.timers.toast = setTimeout(() => t.classList.add('hidden'), ms);
}


// ---------------------------------------------------------------- notes --
function commentId() { return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5); }

function textOfFile(file) {
  const t = tabOf(file);
  if (t) return t.text;
  return S.contents.get(file);
}

function reanchorComments() {
  let changed = false;
  for (const c of S.comments) {
    const text = textOfFile(c.file);
    if (typeof text !== 'string' || !c.snippet) continue;
    const lines = text.split('\n');
    if ((lines[c.line - 1] || '').trim().includes(c.snippet)) continue;
    let found = 0;
    for (let d = 1; d <= 80 && !found; d++) {
      for (const n of [c.line + d, c.line - d]) {
        if (n >= 1 && n <= lines.length && lines[n - 1].trim().includes(c.snippet)) { found = n; break; }
      }
    }
    if (found && found !== c.line) { c.line = found; changed = true; }
  }
  return changed;
}

async function loadComments() {
  S.comments = [];
  if (!S.root) { renderNotes(); editor.setComments([]); return; }
  try {
    const raw = await api.read(S.root, '.leaf-comments.json');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed.threads)) S.comments = parsed.threads;
  } catch (_) { /* no comments yet */ }
  reanchorComments();
  renderNotes();
  updateCommentMarks();
}

async function saveComments() {
  if (!S.root) return;
  try {
    await api.write(S.root, '.leaf-comments.json', JSON.stringify({ version: 1, threads: S.comments }, null, 2));
  } catch (e) { toast('Could not save comments'); }
}

async function addCommentAt(text, file, line, snippet) {
  const body = String(text || '').trim();
  if (!body) return false;
  const target = file || S.activeTab;
  if (!target) { toast('Open a file first'); return false; }
  S.comments.push({ id: commentId(), file: target, line: line || 1, snippet: snippet || '', text: body, created: Date.now() });
  await saveComments();
  renderNotes();
  updateCommentMarks();
  showSideView('notes');
  return true;
}

function updateCommentMarks() {
  const lines = S.comments.filter((c) => c.file === S.activeTab).map((c) => c.line);
  editor.setComments(lines);
}

// ---------------------------------------------------------------- problems --
// Compile problems are per file, so the editor only marks the ones that belong
// to the document on screen (the Problems list still shows all of them).
function diagnosticsFor(path) {
  if (!path) return [];
  return S.problems
    .filter((p) => p && p.line > 0 && (p.file || '') === path)
    .map((p) => ({ line: p.line, severity: p.severity, message: p.message }));
}
function applyDiagnostics() {
  editor.setDiagnostics(diagnosticsFor(S.activeTab));
}
function firstError() {
  return S.problems.find((p) => p.severity === 'error' && p.line > 0 && p.file) || null;
}
async function gotoFirstError() {
  const p = firstError();
  if (!p) return;
  try {
    if (p.file !== S.activeTab && textualPath(p.file)) await openFile(p.file);
    if (p.file === S.activeTab) editor.jumpTo(p.line, 1);
  } catch (_) {}
}

function renderNotes() {
  const host = $('#notes-list');
  if (!host) return;
  host.innerHTML = '';
  if (!S.comments.length) {
    host.innerHTML = '<div class="prob-empty">Put the cursor on a line and press <span class="mono">⌘⌥C</span> to leave a comment. Comments never touch the PDF.</div>';
    return;
  }
  const byFile = new Map();
  for (const c of S.comments) {
    if (!byFile.has(c.file)) byFile.set(c.file, []);
    byFile.get(c.file).push(c);
  }
  for (const [file, items] of byFile) {
    const head = document.createElement('div');
    head.className = 'note-meta';
    head.style.cssText = 'padding:8px 8px 3px';
    head.textContent = file;
    host.appendChild(head);
    items.sort((a, b) => a.line - b.line);
    for (const c of items) {
      const el = document.createElement('div');
      el.className = 'note-item';
      el.innerHTML = '<div class="note-body"><div class="note-text"></div><div class="note-meta"></div></div><button class="note-del" title="Delete comment">✕</button>';
      el.querySelector('.note-text').textContent = c.text;
      el.querySelector('.note-meta').textContent = 'line ' + c.line;
      el.querySelector('.note-body').addEventListener('click', async () => {
        await openFile(c.file);
        editor.jumpTo(c.line, 1);
        updateCommentMarks();
      });
      el.querySelector('.note-del').addEventListener('click', async (e) => {
        e.stopPropagation();
        S.comments = S.comments.filter((x) => x.id !== c.id);
        await saveComments();
        renderNotes();
        updateCommentMarks();
      });
      host.appendChild(el);
    }
  }
}

// ---------------------------------------------------------- margin notes --
function insertMarginNote(note) {
  const body = String(note || '').trim();
  if (!body) return false;
  if (!S.activeTab) { toast('Open a file first'); return false; }
  const st = editor.view.state;
  const line = st.doc.lineAt(st.selection.main.head);
  const safe = body.replace(/([{}%$#&_])/g, '\\$1').replace(/\s+/g, ' ');
  const marker = '\\marginpar{\\raggedright\\footnotesize ' + safe + '}';
  editor.view.dispatch({ changes: { from: line.to, insert: (line.length ? ' ' : '') + marker } });
  toast('Margin note added');
  return true;
}

function openCommentDialog() {
  if (!S.activeTab) { toast('Open a file first'); return; }
  const st = editor.view.state;
  const line = st.doc.lineAt(st.selection.main.head);
  CMT.target = { file: S.activeTab, line: line.number, snippet: line.text.trim().slice(0, 120) };
  $('#comment-target').textContent = S.activeTab + ' · line ' + line.number;
  $('#comment-text').value = '';
  showModal('modal-comment');
  setTimeout(() => $('#comment-text').focus(), 60);
}

const CMT = { target: null };

function openNoteDialog() {
  if (!S.activeTab) { toast('Open a file first'); return; }
  $('#note-text').value = '';
  showModal('modal-note');
  setTimeout(() => $('#note-text').focus(), 60);
}

function openPackageDialog() {
  if (!S.root) { toast('Open a project first'); return; }
  $('#pkg-search').value = '';
  renderPackages('');
  showModal('modal-package');
  setTimeout(() => $('#pkg-search').focus(), 60);
}

// -------------------------------------------------------------- terminal --
const T = { history: [], idx: -1, active: null, available: true };

function termWrite(text, cls) {
  const out = $('#term-out');
  if (!out) return;
  const nearBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 90;
  const span = document.createElement('span');
  if (cls) span.className = cls;
  span.textContent = text;
  out.appendChild(span);
  if (out.childNodes.length > 4000) out.textContent = out.textContent.slice(-120000);
  if (nearBottom) out.scrollTop = out.scrollHeight;
}

async function termRun(cmd) {
  if (!cmd || !cmd.trim()) return;
  if (!S.root) { termWrite('Open a project first.\n', 'meta bad'); return; }
  termWrite(S.name + ' $ ' + cmd + '\n', 'echo');
  T.history = [cmd, ...T.history.filter((c) => c !== cmd)].slice(0, 80);
  T.idx = -1;
  let res;
  try {
    res = await api.term.run(S.root, cmd);
  } catch (e) {
    // A deployment without a shell (the hosted build) rejects instead of
    // answering: say so in the terminal, and stop offering a tab that cannot run.
    const msg = String((e && e.message) || e);
    termWrite(msg + '\n', 'meta bad');
    if (/disabled|not supported|not available|forbidden/i.test(msg)) {
      T.available = false;
      const btn = document.querySelector('#drawer-tabs [data-view="terminal"]');
      if (btn) btn.classList.add('hidden');
      if (!$('#terminal').classList.contains('hidden')) setDrawerTab('problems');
      toast('This deployment has no terminal', 3200);
    }
    return;
  }
  if (!res) return;
  if (res.error) { termWrite(res.error + '\n', 'meta bad'); return; }
  T.active = res.id;
  $('#term-stop').classList.remove('hidden');
}

function setStatus(kind, text) {
  const el = $('#sb-status');
  el.className = 'mono ' + kind;
  el.textContent = text;
}

const base = (p) => (p || '').split('/').pop();
const dirOf = (p) => { const i = (p || '').lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); };
const stem = (p) => base(p).replace(/\.[^.]+$/, '');
const isTex = (p) => /\.tex$/i.test(p || '');
const isBib = (p) => /\.bib$/i.test(p || '');
const textualPath = (p) => /\.(tex|bib|cls|sty|md|txt|csv|json|ya?ml|toml|cfg|dat|ltx|bst)$/i.test(p || '');
// HEIC/HEIF/AVIF are what phones and modern cameras produce: they are images to
// the user even though pdfLaTeX cannot read them, so they import and get a
// commented-out figure block instead of an "only images" error.
const IMAGE_RE = /\.(png|jpe?g|gif|bmp|webp|jfif|tiff?|svg|eps|pdf|heic|heif|avif)$/i;
const PREVIEWABLE_RE = /\.(png|jpe?g|gif|bmp|webp|tiff?|svg)$/i;
const isImage = (p) => IMAGE_RE.test(p || '');
const isPreviewable = (p) => PREVIEWABLE_RE.test(p || '');

// Path of `target` as LaTeX should see it from the document in `fromFile`.
function relRef(fromFile, target) {
  const from = dirOf(fromFile).split('/').filter(Boolean);
  const to = String(target).split('/').filter(Boolean);
  let i = 0;
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
  return [...Array(from.length - i).fill('..'), ...to.slice(i)].join('/');
}

function expandPath(p) {
  const parts = (p || '').split('/').filter(Boolean);
  for (let i = 1; i <= parts.length; i++) S.expanded.add(parts.slice(0, i).join('/'));
}

function debounce(key, ms, fn) {
  clearTimeout(S.timers[key]);
  S.timers[key] = setTimeout(fn, ms);
}

// ------------------------------------------------------------------ boot --
(async function boot() {
  const st = await api.state.get();
  S.settings = { ...S.settings, ...(st.settings || {}) };
  S.recents = st.recents || [];
  S.projectMeta = st.projects || {};
  try {
    S.version = api.version ? String((await api.version()) || '') : '';
  } catch (_) { S.version = ''; }
  try {
    S.build = api.build ? String((await api.build()) || '') : '';
  } catch (_) { S.build = ''; }
  try {
    S.commit = api.commit ? String((await api.commit()) || '') : '';
  } catch (_) { S.commit = ''; }
  if (S.version) {
    const v = $('#app-version');
    v.textContent = 'v' + S.version;
    v.title = 'Leaf v' + S.version
      + (S.commit ? ' · ' + S.commit : '')
      + (S.build ? ' · build ' + S.build : '');
  }
  applySettings();
  renderRecents();
  wireUI();
  // Land on the project picker. Starting Leaf is not a request to reopen the
  // last project — that one is a click away under Recent — so only an explicit
  // path (`leaf /path/to/project`, LEAF_OPEN_PATH, a double-clicked folder)
  // opens straight away.
  const launch = api.cliPath;
  if (launch) {
    try { await openProject(await api.openProject(launch)); } catch (e) { toast('Cannot open ' + launch); }
  }
  if (!S.root) showEmpty(true);
  S.booted = true;
  try { await editor.view.requestMeasure(); } catch (_) {}
})();

function resolvedTheme() {
  const t = S.settings.theme || 'dark';
  if (t === 'system') {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return t === 'light' ? 'light' : 'dark';
}

function applySettings() {
  const theme = resolvedTheme();
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.setProperty('--editor-font', (S.settings.editorFont || 13) + 'px');
  document.documentElement.style.setProperty('--editor-lh', String(S.settings.lineHeight || 1.62));
  document.documentElement.dataset.accent = S.settings.accent || 'violet';
  document.documentElement.style.setProperty('--pdf-w', (S.settings.pdfWidth || 46) + '%');
  document.documentElement.style.setProperty('--side-w', (S.settings.sideWidth || 234) + 'px');
  applyLayout();
  editor.setTheme(theme);
  editor.setWrap(S.settings.wrap !== false);
  editor.setLineNumbers(S.settings.lineNumbers !== false);
  const termBtn = document.querySelector('#drawer-tabs [data-view="terminal"]');
  if (termBtn) termBtn.classList.toggle('hidden', S.settings.terminalTab === false || T.available === false);
  syncSettingsUI();
}

function syncSettingsUI() {
  const t = S.settings.theme || 'dark';
  $$('#set-theme .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.v === t));
  $('#set-font-val').textContent = String(S.settings.editorFont || 13);
  setSwitch('#set-wrap', S.settings.wrap !== false);
  setSwitch('#set-linenumbers', S.settings.lineNumbers !== false);
  $$('#set-accent .swatch').forEach((b) => b.classList.toggle('active', b.dataset.v === (S.settings.accent || 'violet')));
  $$('#set-lineheight .seg-btn').forEach((b) => b.classList.toggle('active', Number(b.dataset.v) === Number(S.settings.lineHeight || 1.62)));
  const auto = S.settings.autoCompile === false ? 'off' : String(S.settings.compileDelay || 1100);
  $$('#set-auto .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.v === auto));
  setSwitch('#set-openonerror', S.settings.openOnError !== false);
  setSwitch('#set-terminal', S.settings.terminalTab !== false);
  $('#set-delay').value = String(S.settings.compileDelay || 1100);
}

function setSwitch(sel, on) {
  const el = $(sel);
  if (!el) return;
  el.setAttribute('aria-checked', on ? 'true' : 'false');
}

function patchSettings(patch) {
  S.settings = { ...S.settings, ...patch };
  applySettings();
  api.state.patch({ settings: S.settings });
}

function showEmpty(on) {
  $('#app').classList.toggle('no-project', on);
  $('#empty').classList.toggle('hidden', !on);
  // Nothing to compile or preview while the project picker is up.
  const compileBtn = $('#btn-compile');
  if (compileBtn) compileBtn.disabled = !!on;
  if (on) { try { setPane('code'); } catch (_) {} }
  syncExportButtons();
}

// ------------------------------------------------------------------ export --
// Two ways out of the app: the project as a ZIP (sources, figures, .bib — not the
// build folder) and the compiled PDF. The desktop build opens a save dialog; the
// hosted build downloads through the browser.
function exportError(e) {
  return String((e && e.message) || e).replace(/^Error:\s*/, '');
}

async function exportProject() {
  if (!S.root) { toast('Open a project first'); return null; }
  const btn = $('#btn-export-project');
  if (btn) btn.disabled = true;
  try {
    const res = await api.exportProject(S.root);
    if (!res || res.canceled) return null;
    toast(res.path ? 'Exported to ' + res.path : 'Project ZIP downloaded', 3600);
    return res;
  } catch (e) {
    toast('Export failed: ' + exportError(e), 4200);
    return null;
  } finally {
    syncExportButtons();
  }
}

async function exportPdf() {
  if (!S.root) { toast('Open a project first'); return null; }
  if (!S.pdfRel) { toast('Compile first — there is no PDF yet'); return null; }
  const btn = $('#btn-export-pdf');
  if (btn) btn.disabled = true;
  try {
    const res = await api.exportPdf(S.root, S.pdfRel);
    if (!res || res.canceled) return null;
    toast(res.path ? 'Exported to ' + res.path : 'PDF downloaded', 3600);
    return res;
  } catch (e) {
    toast('Export failed: ' + exportError(e), 4200);
    return null;
  } finally {
    syncExportButtons();
  }
}

// No project → nothing to export; no compiled PDF → the PDF button stays dim.
function syncExportButtons() {
  const project = !!S.root;
  const pdf = project && !!S.pdfRel && S.pdfPages > 0;
  const a = $('#btn-export-project');
  const b = $('#btn-export-pdf');
  if (a) a.disabled = !project;
  if (b) b.disabled = !pdf;
  if (b) b.title = pdf ? 'Export the compiled PDF (⇧⌥D)' : 'Compile first — nothing to export yet';
}

// Anything debounced (autosave, auto-compile, symbols) is aimed at the project
// that is open right now, and so is a compile that is already running. A project
// rename pulls the folder out from under all of them.
function cancelPendingWork() {
  for (const k of Object.keys(S.timers)) { clearTimeout(S.timers[k]); delete S.timers[k]; }
  S.compileToken++;
  S.gen++;
}

// ------------------------------------------------------------ rename -- */
// Rename a project = rename its folder. If it is the project that is on screen,
// the app reopens it at the new path, so the root document, tabs and build keep
// working; from the list, the card is simply relabelled.
async function renameProject(root = S.root, currentName = S.name) {
  const target = root || S.root;
  if (!target) { toast('Open a project first'); return null; }
  const was = currentName || base(target);
  const typed = await askText('Rename project', was);
  const clean = String(typed || '').trim();
  if (!clean || clean === was) return null;
  const isOpen = S.root === target;
  const wasActive = S.activeTab;
  try {
    if (isOpen) { await saveActive(); cancelPendingWork(); }
    const project = await api.renameProject(target, clean);
    if (!project) return null;
    if (isOpen) {
      // The old folder is gone: stop any save aimed at it before reopening.
      S.root = null;
      await openProject(project);
      if (wasActive && wasActive !== project.mainFile) {
        try { await openFile(wasActive); } catch (_) {}
      }
    }
    // The old path must not linger in memory as a card that opens nothing.
    S.recents = [project.root, ...S.recents.filter((p) => p !== target && p !== project.root)].slice(0, 12);
    if (S.projectMeta[target]) { S.projectMeta[project.root] = S.projectMeta[target]; delete S.projectMeta[target]; }
    S.projectMeta[project.root] = { ...(S.projectMeta[project.root] || {}), mainFile: project.mainFile };
    S.thumbs.delete(target);
    renderRecents();
    toast('Renamed to ' + project.name);
    return project;
  } catch (e) {
    toast('Cannot rename: ' + exportError(e), 4200);
    return null;
  }
}

function showProjectCardMenu(root, x, y) {
  showMenu(x, y, [
    { label: 'Open', run: async () => { try { await openProject(await api.openProject(root)); } catch (e) { toast('Cannot open: ' + e.message); } } },
    { sep: true },
    { label: 'Rename Project…', run: () => renameProject(root, base(root)) },
  ]);
}

function renderRecents() {
  const wrap = $('#recent-wrap');
  const list = $('#recent-list');
  list.innerHTML = '';
  if (!S.recents.length) { wrap.classList.add('hidden'); return; }
  wrap.classList.remove('hidden');
  for (const p of S.recents.slice(0, 6)) {
    const b = document.createElement('button');
    b.className = 'recent-item';
    b.innerHTML = '<span class="recent-thumb"><span class="thumb-wait"></span></span>'
      + '<span class="recent-body"><span class="rn"></span><span class="rp"></span></span>'
      + '<span class="recent-meta mono"></span>';
    b.querySelector('.rn').textContent = p.split('/').pop();
    const folder = dirOf(p);
    b.dataset.root = p;
    // The name is on the left; show the folder it lives in plus whatever we know
    // about the build (page count, or that it has none yet).
    b.querySelector('.rp').textContent = folder || '/';
    // The name is clamped to one line, so keep the whole thing reachable.
    b.title = b.querySelector('.rn').textContent + '\n' + p;
    const t = S.thumbs.get(p);
    if (t) paintThumb(b, t);
    b.addEventListener('click', async () => {
      try { await openProject(await api.openProject(p)); } catch (e) { toast('Cannot open: ' + e.message); }
    });
    // Right-click (or long-press on a phone) a card to rename the project.
    b.addEventListener('contextmenu', (e) => { e.preventDefault(); showProjectCardMenu(p, e.clientX, e.clientY); });
    bindLongPress(b, (x, y) => showProjectCardMenu(p, x, y));
    list.appendChild(b);
  }
  loadThumbs();
}

function paintThumb(card, t) {
  const slot = card.querySelector('.recent-thumb');
  const meta = card.querySelector('.recent-meta');
  if (!slot) return;
  if (t.url) {
    const img = document.createElement('img');
    img.className = 'recent-thumb-img';
    img.alt = '';
    img.src = t.url;
    slot.classList.remove('is-empty');
    slot.replaceChildren(img);
    meta.textContent = t.pages ? `${t.pages} page${t.pages === 1 ? '' : 's'}` : '';
  } else if (t.retry) {
    // The build exists but could not be read/rendered this time (a compile is
    // rewriting it). Do not claim there is no PDF, and do not cache the failure.
    slot.classList.add('is-empty');
    slot.replaceChildren();
    meta.textContent = 'preview unavailable';
  } else {
    slot.classList.add('is-empty');
    slot.replaceChildren();
    meta.textContent = 'no PDF yet';
  }
}

// First page of each recent project's last build, filled in one at a time and
// cached for the session: these are previews, not a compile.
async function loadThumbs() {
  // Previews belong to the project list; while a project is open there is nothing
  // to draw them into, and opening one must not read every other build.
  if (S.thumbsBusy || S.root) return;
  S.thumbsBusy = true;
  try {
    for (const root of S.recents.slice(0, 6)) {
      if (S.thumbs.has(root)) continue;
      const thumb = await thumbFor(root);
      // A failure to read or render is not an answer: leave it uncached so the
      // next visit to the list tries again instead of showing "no PDF" forever.
      if (!thumb.retry) S.thumbs.set(root, thumb);
      const card = document.querySelector('.recent-item[data-root="' + CSS.escape(root) + '"]');
      if (card) paintThumb(card, thumb);
      await new Promise((r) => setTimeout(r, 20));
    }
  } finally {
    S.thumbsBusy = false;
  }
}

async function thumbFor(root) {
  const main = (S.projectMeta[root] || {}).mainFile;
  if (!main) return { url: null, pages: 0 };
  const rel = '.leaf-build/' + stem(main) + '.pdf';
  let bytes = null;
  try {
    ({ bytes } = await api.pdf(root, rel));
  } catch (_) {
    return { url: null, pages: 0 };      // never compiled, or the build is gone
  }
  if (!bytes || !bytes.length) return { url: null, pages: 0 };
  // A compile rewrites the PDF in place, so a read can land mid-write and hand
  // PDF.js a truncated file. Re-read once before deciding anything about it.
  for (let attempt = 0; ; attempt++) {
    try {
      const t = await renderThumb(bytes, { width: 96, dpr: 2 });
      return { url: t.url, pages: t.pages };
    } catch (_) {
      if (attempt) return { url: null, pages: 0, retry: true };
      await new Promise((r) => setTimeout(r, 300));
      try { ({ bytes } = await api.pdf(root, rel)); } catch (_) {}
      if (!bytes || !bytes.length) return { url: null, pages: 0, retry: true };
    }
  }
}

// --------------------------------------------------------------- project --
async function openProject(project) {
  if (!project) return;
  if (S.root) { try { await saveActive(); } catch (_) {} }
  closePreview();
  const gen = ++S.gen;
  S.root = project.root;
  S.name = project.name;
  // Opening a project by any route (menu, drag, CLI path) makes it recent — the
  // list on the start page is what you navigate by, so it has to know about it.
  S.recents = [project.root, ...S.recents.filter((p) => p !== project.root)].slice(0, 12);
  S.projectMeta[project.root] = { ...(S.projectMeta[project.root] || {}), mainFile: project.mainFile };
  renderRecents();
  S.mainFile = project.mainFile;
  S.files = project.files;
  S.fileList = flattenFiles(project.files);
  S.engine = project.settings?.engine || 'auto';
  S.settings = { ...S.settings, ...(project.settingsGlobal || {}) };
  S.settings.engine = S.engine;
  S.tabs = [];
  S.activeTab = null;
  S.contents = new Map();
  S.problems = [];
  S.log = '';
  S.outline = [];
  S.pdfRel = null;
  S.pdfPages = 0;
  S.expanded = new Set(S.files.filter((f) => f.type === 'dir').map((f) => f.path));
  pdf.destroy();
  $('#pdf-empty').classList.remove('hidden');
  $('#pdf-pages').innerHTML = '';
  showEmpty(false);
  $('#project-name').textContent = S.name;
  renderMainChip();
  $('#sync-chip').classList.remove('hidden');
  $('#sb-engine').textContent = S.engine;
  $('#sb-engine').classList.remove('hidden');
  applySettings();
  renderTree();
  renderTabs();
  renderOutline();
  renderProblems();
  applyDiagnostics();
  $('#log').textContent = '';
  setStatus('', 'Ready');

  if (gen !== S.gen) return;
  const target = S.mainFile || (S.fileList.find((f) => isTex(f.path)) || {}).path;
  if (target) await openFile(target);
  if (gen !== S.gen) return;
  await refreshSymbols();

  loadComments();
  if (S.mainFile) {
    S.pdfRel = '.leaf-build/' + stem(S.mainFile) + '.pdf';
    const loaded = await tryLoadPdf();
    if (!loaded) compile({ auto: true, first: true });
    else setStatus('good', 'Loaded ' + S.pdfPages + ' page' + (S.pdfPages === 1 ? '' : 's'));
  }
  document.title = S.name + ' — Leaf';
}

function closeProject() {
  if (!S.root) return;
  saveActive();
  closePreview();
  S.gen++;
  S.root = null; S.name = ''; S.mainFile = null; S.files = []; S.fileList = [];
  S.tabs = []; S.activeTab = null; S.contents = new Map();
  S.problems = []; S.log = ''; S.outline = []; S.labels = []; S.citations = []; S.words = 0;
  S.pdfRel = null; S.pdfPages = 0; S.currentPage = 1;
  S.comments = [];
  S.swapping = true; editor.resetDoc(''); S.swapping = false;
  editor.setComments([]);
  editor.setDiagnostics([]);
  renderNotes();
  pdf.destroy();
  $('#pdf-pages').innerHTML = '';
  $('#pdf-empty').classList.remove('hidden');
  $('#pg-label').textContent = '– / –';
  $('#zoom-label').textContent = '100%';
  $('#main-chip').classList.add('hidden');
  $('#sync-chip').classList.add('hidden');
  $('#sb-engine').classList.add('hidden');
  $('#project-name').textContent = 'No project';
  $('#tabs').innerHTML = '';
  $('#tree').innerHTML = '';
  $('#outline').innerHTML = '';
  $('#log').textContent = '';
  $('#term-out').textContent = '';
  renderProblems();
  updateStatusFile();
  setStatus('', 'Ready');
  showEmpty(true);
  document.title = 'Leaf';
  renderRecents();
}

function flattenFiles(nodes, acc = []) {
  for (const n of nodes) {
    if (n.type === 'dir') flattenFiles(n.children, acc);
    else acc.push(n);
  }
  return acc;
}

// Move a file or folder into another folder ('' = project root). Files keep
// their name; the move is a rename underneath, so tabs, the root document and
// \input{} / \includegraphics{} references follow it.
function pathInTree(rel) {
  const norm = String(rel || '').replace(/\/+$/, '');
  const walk = (nodes) => {
    for (const n of nodes || []) {
      if (n.path === norm) return n;
      if (n.type === 'dir' && n.children) { const hit = walk(n.children); if (hit) return hit; }
    }
    return null;
  };
  return walk(S.files);
}

async function moveEntry(from, destDir = '') {
  if (!S.root || !from) return null;
  const dir = String(destDir || '').replace(/\/+$/, '');
  const name = base(from);
  const to = dir ? dir + '/' + name : name;
  const where = dir || 'the project root';
  if (to === from) { toast('Already in ' + where); return null; }
  if (pathInTree(to)) { toast(name + ' already exists in ' + where); return null; }
  const node = pathInTree(from);
  if (node && node.type === 'dir' && (dir === from || dir.startsWith(from + '/'))) {
    toast('Cannot move a folder into itself');
    return null;
  }
  try {
    const res = await renameFile(from, to);
    if (res) toast('Moved ' + name + ' to ' + where);
    return res;
  } catch (e) {
    toast('Move failed: ' + exportError(e), 4200);
    return null;
  }
}

// "Move to…" asks for a destination by listing the project's folders — a menu
// works with a mouse, a finger and a keyboard, where a path prompt needs typing.
function showMoveMenu(node, at) {
  const dirs = [];
  const walk = (nodes, depth) => {
    for (const n of nodes || []) {
      if (n.type !== 'dir') continue;
      dirs.push({ path: n.path, depth });
      walk(n.children, depth + 1);
    }
  };
  walk(S.files, 1);
  const items = [{ label: 'Project root', run: () => moveEntry(node.path, '') }];
  for (const d of dirs) {
    if (node.type === 'dir' && (d.path === node.path || d.path.startsWith(node.path + '/'))) continue;
    items.push({ label: d.path + '/', run: () => moveEntry(node.path, d.path) });
  }
  const pos = at || lastMenuAt || { x: Math.round(window.innerWidth / 2) - 90, y: 140 };
  showMenu(pos.x, pos.y, items);
}
async function newEntry(kind, dir = '') {
  if (!S.root) { toast('Open a project first'); return null; }
  const isDir = kind === 'dir';
  const typed = await askText(isDir ? 'New folder' : 'New file', (dir ? dir + '/' : '') + (isDir ? 'sections' : 'untitled.tex'));
  if (!typed) return null;
  const rel = typed.replace(/^\/+/, '').replace(/\/+$/, '').trim();
  if (!rel) return null;
  if (S.fileList.some((f) => f.path === rel) || S.files.some((f) => f.path === rel)) {
    toast((rel.split('/').pop()) + ' already exists');
    return null;
  }
  try {
    const res = await api.create(S.root, rel, kind);
    if (res && res.files) { S.files = res.files; S.fileList = flattenFiles(res.files); }
  } catch (e) {
    toast('Cannot create ' + rel + ': ' + String((e && e.message) || e).replace(/^Error:\s*/, ''));
    return null;
  }
  // Show what was just made: open every parent folder and the new one itself,
  // and make sure the Files panel is the one on screen.
  const parts = rel.split('/');
  let acc = '';
  for (const part of parts) { acc = acc ? acc + '/' + part : part; S.expanded.add(acc); }
  if (!S.expanded.has(dirOf(rel))) S.expanded.add(dirOf(rel));
  showSideView('files');
  await rescan();
  if (isDir) toast('Created folder ' + rel);
  else await openFile(rel);
  return rel;
}

async function rescan() {
  if (!S.root) return;
  const { files } = await api.rescan(S.root);
  S.files = files;
  S.fileList = flattenFiles(files);
  // The root document may have been deleted or moved outside the app; fall back
  // to the first .tex so the chip never names a file that is gone.
  if (S.mainFile && !S.fileList.some((f) => f.path === S.mainFile)) {
    S.mainFile = (S.fileList.find((f) => isTex(f.path)) || {}).path || null;
    if (S.mainFile) await api.setMain(S.root, S.mainFile);
  }
  renderTree();
  renderMainChip();
  await refreshSymbols();
}

// -------------------------------------------------------- root document --
// The root is what gets compiled. It is always pickable from the chip in the
// top bar, even in a project with a single .tex file, and the choice persists
// per project (electron/main.js remembers it and re-validates on open).
function renderMainChip() {
  const chip = $('#main-chip');
  const tex = S.root ? S.fileList.filter((f) => isTex(f.path)) : [];
  if (!tex.length) { chip.classList.add('hidden'); return; }
  chip.classList.remove('hidden');
  $('#main-name').textContent = S.mainFile || 'Choose root';
  chip.title = S.mainFile
    ? 'Root document: ' + S.mainFile + ' — click to compile a different file'
    : 'Choose the root document to compile';
  chip.classList.toggle('no-root', !S.mainFile);
}

async function setRoot(rel) {
  if (!S.root || !rel || rel === S.mainFile) return;
  S.mainFile = rel;
  await api.setMain(S.root, rel);
  S.pdfRel = '.leaf-build/' + stem(rel) + '.pdf';
  renderMainChip();
  renderTree();
  await refreshSymbols();
  compile({ auto: false });
}

// Files whose references were rewritten on disk must not keep serving the old
// text from the tab cache.
async function reloadRewritten(updated) {
  let touched = false;
  for (const u of updated || []) {
    const tab = tabOf(u.path);
    S.contents.delete(u.path);
    if (!tab || tab.dirty) continue;
    try {
      const text = await readText(u.path);
      tab.text = text;
      if (S.activeTab === u.path) {
        S.swapping = true;
        editor.resetDoc(text);
        S.swapping = false;
      }
      touched = true;
    } catch (_) {}
  }
  if (touched) await refreshSymbols();
}

// Rename (or move) a file, keeping everything that points at it in sync: the
// root-document setting, the compiled PDF path, the tab, and every % !TEX root /
// \input{} reference the main process rewrote on disk.
async function renameFile(from, to) {
  if (!S.root || !from || !to || from === to) return null;
  const res = await api.rename(S.root, from, to);
  const tab = S.tabs.find((t) => t.path === from);
  if (tab) tab.path = to;
  if (S.activeTab === from) S.activeTab = to;
  S.contents.delete(from);
  const wasRoot = S.mainFile === from;
  if (wasRoot) {
    S.mainFile = to;
    await api.setMain(S.root, to);
    S.pdfRel = '.leaf-build/' + stem(to) + '.pdf';
  }
  S.files = res.files;
  S.fileList = flattenFiles(res.files);
  await reloadRewritten(res.updated);
  renderTree(); renderTabs(); renderMainChip();
  const fixed = (res.updated || []).reduce((n, u) => n + u.refs + u.magic, 0);
  if (fixed) toast('Renamed · ' + fixed + ' reference' + (fixed === 1 ? '' : 's') + ' updated');
  if (wasRoot) compile({ auto: false });
  return res;
}

// ------------------------------------------------------------------ tree --
const CHEV = '<svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 3l5 5-5 5"/></svg>';

function renderTree() {
  const root = $('#tree');
  root.innerHTML = '';
  const walk = (nodes, depth) => {
    for (const n of nodes) {
      const row = document.createElement('div');
      row.className = 'tree-row';
      row.style.paddingLeft = 6 + depth * 11 + 'px';
      row.dataset.path = n.path;
      // Rows can be dragged onto a folder row to move them (the menu has
      // "Move to…" for fingers, which cannot drag).
      row.draggable = true;
      row.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/leaf-path', n.path);
        e.dataTransfer.effectAllowed = 'move';
        document.body.classList.add('dragging-row');
      });
      row.addEventListener('dragend', () => document.body.classList.remove('dragging-row'));
      if (n.type === 'dir') {
        row.dataset.dir = '1';
        const open = S.expanded.has(n.path);
        row.innerHTML = `<span class="tw ${open ? 'open' : ''}">${CHEV}</span><span class="tree-name"></span>`;
        row.querySelector('.tree-name').textContent = n.name;
        row.addEventListener('click', () => {
          if (open) S.expanded.delete(n.path); else S.expanded.add(n.path);
          renderTree();
        });
        row.addEventListener('contextmenu', (e) => { e.preventDefault(); showTreeMenu(e, n); });
        bindLongPress(row, (x, y) => showTreeMenu({ clientX: x, clientY: y }, n));
        root.appendChild(row);
        if (open) walk(n.children, depth + 1);
      } else {
        const ext = (n.ext || '').toLowerCase();
        row.innerHTML = `<span class="tw"></span><span class="ext ${ext}"></span><span class="tree-name"></span>`;
        row.querySelector('.ext').textContent = ext.slice(0, 3);
        row.querySelector('.tree-name').textContent = n.name;
        if (n.path === S.activeTab || n.path === S.previewPath) row.classList.add('active');
        if (n.path === S.mainFile) {
          const dot = document.createElement('span');
          dot.className = 'main-dot';
          dot.title = 'Root document';
          row.appendChild(dot);
        }
        row.addEventListener('click', () => (isImage(n.path) ? previewAsset(n.path) : openFile(n.path)));
        row.addEventListener('contextmenu', (e) => { e.preventDefault(); showTreeMenu(e, n); });
        bindLongPress(row, (x, y) => showTreeMenu({ clientX: x, clientY: y }, n));
        root.appendChild(row);
      }
    }
  };
  walk(S.files, 0);
  renderSideStats();
}

function countDirs(nodes) {
  let n = 0;
  for (const x of nodes || []) {
    if (x.type !== 'dir') continue;
    n += 1 + countDirs(x.children);
  }
  return n;
}

// --------------------------------------------------------------- context --
let lastMenuAt = null;
function showMenu(x, y, items) {
  lastMenuAt = { x, y };
  const m = $('#ctxmenu');
  m.innerHTML = '';
  for (const it of items) {
    if (it.sep) { const s = document.createElement('div'); s.className = 'ctx-sep'; m.appendChild(s); continue; }
    const b = document.createElement('button');
    b.className = 'ctx-item' + (it.danger ? ' danger' : '');
    b.innerHTML = '<span></span><span class="k"></span>';
    b.firstChild.textContent = it.label;
    b.lastChild.textContent = it.key || '';
    b.addEventListener('click', () => { hideMenu(); it.run(); });
    m.appendChild(b);
  }
  m.classList.remove('hidden');
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, window.innerWidth - r.width - 8) + 'px';
  m.style.top = Math.min(y, window.innerHeight - r.height - 8) + 'px';
}
function hideMenu() { $('#ctxmenu').classList.add('hidden'); }
window.addEventListener('click', hideMenu);
window.addEventListener('blur', hideMenu);
window.addEventListener('resize', hideMenu);

// A phone has no right button: a long press on a row opens the same menu, and
// the click that follows the press must not also open the file.
function bindLongPress(el, open) {
  let timer = null, x = 0, y = 0, fired = false;
  const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    x = e.clientX; y = e.clientY; fired = false;
    cancel();
    timer = setTimeout(() => { timer = null; fired = true; open(x, y); }, 480);
  });
  el.addEventListener('pointermove', (e) => {
    if (Math.hypot(e.clientX - x, e.clientY - y) > 10) cancel();
  });
  el.addEventListener('pointerup', cancel);
  el.addEventListener('pointercancel', cancel);
  el.addEventListener('click', (e) => {
    if (!fired) return;
    fired = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
}

function showTreeMenu(e, node) {
  const dir = node.type === 'dir' ? node.path : dirOf(node.path);
  const items = [];
  if (node.type === 'file') {
    if (isImage(node.path)) {
      items.push(
        { label: 'Preview', run: () => previewAsset(node.path) },
        { label: 'Insert as Figure', run: () => insertFigures([{ path: node.path, name: node.name, image: true }]) },
        { sep: true },
      );
    } else {
      items.push({ label: 'Open', run: () => openFile(node.path) }, { sep: true });
    }
  }
  items.push({
    label: 'New File…', key: '⌘N',
    run: () => newEntry('file', dir),
  });
  items.push({
    label: 'New Folder…',
    run: () => newEntry('dir', dir),
  });
  items.push({ label: 'Add Files…', run: () => addFiles({ dest: dir }) });
  if (api.addFolder) items.push({ label: 'Add Folder…', run: () => addFiles({ dest: dir, kind: 'folder' }) });
  items.push({ sep: true });
  if (node.type === 'file' && isTex(node.path)) {
    const isRoot = node.path === S.mainFile;
    items.push({
      label: isRoot ? 'Root Document (compiled)' : 'Set as Root Document',
      run: isRoot ? () => {} : () => setRoot(node.path),
    });
  }
  items.push({
    label: 'Move to…',
    run: () => showMoveMenu(node),
  });
  items.push({
    label: 'Rename…', key: '↩',
    run: async () => {
      const next = await askText('Rename', node.path);
      if (!next || next === node.path) return;
      await renameFile(node.path, next);
    },
  });
  items.push({
    label: 'Move to Trash', danger: true,
    run: async () => {
      const res = await api.remove(S.root, node.path);
      S.tabs = S.tabs.filter((t) => t.path !== node.path && !t.path.startsWith(node.path + '/'));
      if (S.activeTab === node.path) {
        S.activeTab = null;
        const first = S.tabs[0];
        if (first) openFile(first.path); else editor.resetDoc('');
      }
      S.files = res.files;
      S.fileList = flattenFiles(res.files);
      renderTree(); renderTabs();
      toast('Moved to Trash');
      await refreshSymbols();
    },
  });
  items.push({ label: 'Reveal in Finder', run: () => api.reveal(S.root, node.path) });
  showMenu(e.clientX, e.clientY, items);
}


// -------------------------------------------------------------- packages --
const PACKAGES = [
  ['amsmath', 'Math typesetting: align, cases, matrices', 'math'],
  ['amssymb', 'AMS symbol fonts (\\mathbb, \\mathfrak, …)', 'math'],
  ['mathtools', 'Fixes and extends amsmath', 'math'],
  ['bm', 'Bold math symbols that keep their shape', 'math'],
  ['siunitx', 'SI units and aligned number columns', 'math'],
  ['physics', 'Shorthand for derivatives and vectors', 'math'],
  ['graphicx', 'Include images with \\includegraphics', 'figures'],
  ['tikz', 'Programmatic vector drawings', 'figures'],
  ['pgfplots', 'Publication-quality plots from data', 'figures'],
  ['subcaption', 'Sub-figures and sub-tables', 'figures'],
  ['wrapfig', 'Text that wraps around a figure', 'figures'],
  ['float', 'The [H] placement specifier', 'layout'],
  ['booktabs', 'Professional table rules', 'tables'],
  ['tabularx', 'Tables that fill the text width', 'tables'],
  ['longtable', 'Tables that break across pages', 'tables'],
  ['multirow', 'Cells spanning several rows', 'tables'],
  ['array', 'Better column types and formatting', 'tables'],
  ['xcolor', 'Colours, mixes and named palettes', 'style'],
  ['geometry', 'Page margins and paper size', 'layout'],
  ['setspace', 'Line spacing (\\onehalfspacing, …)', 'layout'],
  ['enumitem', 'Control lists: spacing, labels, resume', 'layout'],
  ['microtype', 'Subtle typographic polish', 'layout'],
  ['fancyhdr', 'Headers and footers', 'layout'],
  ['titlesec', 'Customise section headings', 'layout'],
  ['caption', 'Customise captions', 'layout'],
  ['tocloft', 'Customise the table of contents', 'layout'],
  ['hyperref', 'Clickable links, PDF metadata', 'refs'],
  ['cleveref', '\\cref that knows the object type', 'refs'],
  ['natbib', 'Author–year citations', 'bib'],
  ['biblatex', 'Modern bibliography engine', 'bib'],
  ['listings', 'Typeset source code', 'code'],
  ['tcolorbox', 'Coloured, titled boxes', 'boxes'],
  ['marginnote', 'Margin notes that do not float', 'notes'],
  ['todonotes', 'To-do notes with a list of outstanding items', 'notes'],
  ['comment', 'Comment out whole blocks safely', 'notes'],
  ['etoolbox', 'Patches and hooks for packages', 'tools'],
  ['lipsum', 'Dummy text for layout tests', 'tools'],
];

function escapeRe(x) { return String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function loadedPackages() {
  const names = new Set();
  for (const [file, text] of S.contents) {
    if (!/\.(tex|sty|cls)$/i.test(file) || typeof text !== 'string') continue;
    const re = /\\usepackage(?:\[[^\]]*\])?\{([^}]+)\}/g;
    let m;
    while ((m = re.exec(text))) for (const n of m[1].split(',')) names.add(n.trim());
  }
  return names;
}

function preambleInsertIndex(text) {
  const docIdx = text.indexOf('\\begin{document}');
  const head = docIdx >= 0 ? text.slice(0, docIdx) : text;
  const lines = head.split('\n');
  let last = -1, lastClass = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*\\documentclass/.test(lines[i])) lastClass = i;
    if (/^\s*\\usepackage/.test(lines[i]) && !/\{(hyperref|cleveref|biblatex)\}/.test(lines[i])) last = i;
  }
  const after = Math.max(last, lastClass);
  if (after < 0) return 0;
  let offset = 0;
  for (let i = 0; i <= after; i++) offset += lines[i].length + 1;
  return Math.min(offset, text.length);
}

async function addPackage(name, opts = '') {
  name = String(name || '').trim();
  if (!/^[A-Za-z][A-Za-z0-9@._-]*$/.test(name)) { toast('Not a valid package name'); return false; }
  if (!S.root || !S.mainFile) { toast('Open a project first'); return false; }
  await openFile(S.mainFile);
  const tab = tabOf(S.mainFile);
  if (!tab) return false;
  const text = tab.text;
  const test = new RegExp('\\\\usepackage(\\[[^\\]]*\\])?\\{[^}]*\\b' + escapeRe(name) + '\\b[^}]*\\}');
  if (test.test(text)) { toast(name + ' is already loaded'); return false; }
  const line = opts ? '\\usepackage[' + opts + ']{' + name + '}' : '\\usepackage{' + name + '}';
  const at = preambleInsertIndex(text);
  const next = text.slice(0, at) + line + '\n' + text.slice(at);
  S.swapping = true;
  editor.resetDoc(next);
  S.swapping = false;
  tab.text = next;
  tab.dirty = true;
  renderTabs();
  await saveActive();
  await refreshSymbols();
  compile({ auto: false });
  toast('Added \\usepackage{' + name + '}');
  return true;
}

function renderPackages(filter = '') {
  const host = $('#pkg-list');
  const loaded = loadedPackages();
  const q = filter.trim().toLowerCase();
  host.innerHTML = '';
  const rows = PACKAGES.filter(([n, d, c]) => !q || n.includes(q) || d.toLowerCase().includes(q) || c.includes(q));
  if (q && !rows.some(([n]) => n === q) && /^[a-z][a-z0-9@._-]*$/i.test(q)) {
    const row = document.createElement('div');
    row.className = 'pkg-item';
    row.innerHTML = '<div class="pkg-main"><div class="pkg-name"></div><div class="pkg-desc">Add this package by name</div></div><span class="pkg-tag">custom</span>';
    row.querySelector('.pkg-name').textContent = '\\usepackage{' + q + '}';
    const btn = document.createElement('button');
    btn.className = 'btn tiny primary';
    btn.textContent = 'Add';
    btn.onclick = () => { addPackage(q).then(() => renderPackages($('#pkg-search').value)); };
    row.appendChild(btn);
    host.appendChild(row);
  }
  for (const [name, desc, cat] of rows) {
    const row = document.createElement('div');
    row.className = 'pkg-item';
    row.innerHTML = '<div class="pkg-main"><div class="pkg-name"></div><div class="pkg-desc"></div></div><span class="pkg-tag"></span>';
    row.querySelector('.pkg-name').textContent = name;
    row.querySelector('.pkg-desc').textContent = desc;
    row.querySelector('.pkg-tag').textContent = cat;
    if (loaded.has(name)) {
      const s2 = document.createElement('span');
      s2.className = 'pkg-added';
      s2.textContent = '✓ added';
      row.appendChild(s2);
    } else {
      const btn = document.createElement('button');
      btn.className = 'btn tiny';
      btn.textContent = 'Add';
      btn.onclick = async () => { await addPackage(name); renderPackages($('#pkg-search').value); };
      row.appendChild(btn);
    }
    host.appendChild(row);
  }
  if (!rows.length && !q) host.innerHTML = '<div class="prob-empty">No packages match.</div>';
}

// ---------------------------------------------------------------- assets --
// Images and other files: import from disk (dialog or drop), preview, insert.
function texIncludable(p) { return /\.(png|jpe?g|pdf)$/i.test(p || ''); }

function figureLabel(name) {
  const slug = String(name || 'figure').replace(/\.[^.]+$/, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return 'fig:' + (slug || 'figure');
}

function figureBlock(asset) {
  const ref = relRef(S.activeTab || S.mainFile, asset.path);
  return [
    '\\begin{figure}[htbp]',
    '  \\centering',
    '  \\includegraphics[width=\\linewidth]{' + ref + '}',
    '  \\caption{}',
    '  \\label{' + figureLabel(asset.name || base(asset.path)) + '}',
    '\\end{figure}',
  ].join('\n');
}

async function addFiles({ dest = '', kind = null, insert = false } = {}) {
  if (!S.root) { toast('Open a project first'); return []; }
  let res;
  try {
    res = kind === 'folder' && api.addFolder
      ? await api.addFolder(S.root, dest)
      : await api.addFiles(S.root, dest, kind);
  }
  catch (e) { toast('Could not add files: ' + e.message); return []; }
  if (!res) return [];
  return afterImport(res, { insert });
}

async function importPaths(paths, { dest = '', insert = false } = {}) {
  if (!S.root) { toast('Open a project first'); return []; }
  const list = (paths || []).filter(Boolean);
  if (!list.length) return [];
  let res;
  try { res = await api.importFiles(S.root, dest, list); }
  catch (e) { toast('Could not add files: ' + e.message); return []; }
  if (!res) return [];
  return afterImport(res, { insert });
}

async function afterImport(res, { insert }) {
  const imported = res.imported || [];
  S.files = res.files || S.files;
  S.fileList = flattenFiles(S.files);
  for (const f of imported) expandPath(dirOf(f.path));
  renderTree();
  updateCounts();
  await refreshSymbols();
  showSideView('files');
  if (imported.length && insert) await insertFigures(imported);
  else if (imported.length) {
    const folder = dirOf(imported[0].path);
    toast(`Added ${imported.length} file${imported.length === 1 ? '' : 's'}${folder ? ' to ' + folder + '/' : ''}`);
  } else toast('Nothing was added');
  return imported;
}

async function insertFigures(list) {
  const figs = (list || []).filter((f) => f && isImage(f.path));
  if (!figs.length) { toast('Only images can be inserted as figures'); return false; }
  if (!S.root || !S.mainFile) { toast('Open a project first'); return false; }
  if (!S.activeTab || !isTex(S.activeTab)) await openFile(S.mainFile);
  if (!S.activeTab) return false;
  await ensurePackage('graphicx');

  const usable = figs.filter((f) => texIncludable(f.path));
  const odd = figs.filter((f) => !texIncludable(f.path));
  const blocks = usable.map(figureBlock);
  for (const f of odd) {
    blocks.push([
      `% ${f.path} — pdfLaTeX cannot include .${base(f.path).split('.').pop()} directly;`,
      `% convert it to PDF or PNG first, then uncomment:`,
      ...figureBlock({ ...f, path: f.path }).split('\n').map((l) => '% ' + l),
    ].join('\n'));
  }

  const v = editor.view;
  const doc = v.state.doc;
  let at = v.state.selection.main.head;
  // Never drop a figure into the preamble: land after \begin{document}.
  const bodyStart = doc.toString().indexOf('\\begin{document}');
  if (bodyStart >= 0 && at < bodyStart) at = doc.lineAt(bodyStart).to;
  const line = doc.lineAt(at);
  const insert = (line.text.trim() ? '\n\n' : '') + blocks.join('\n\n') + '\n';
  const caret = usable.length ? insert.indexOf('\\caption{') + '\\caption{'.length : insert.length;
  v.dispatch({ changes: { from: line.to, insert }, selection: { anchor: line.to + Math.max(0, caret) }, scrollIntoView: true });
  v.focus();
  if (usable.length) toast(`Inserted ${usable.length} figure${usable.length === 1 ? '' : 's'}${odd.length ? ` · ${odd.length} skipped (convert to PDF/PNG)` : ''}`, odd.length ? 4200 : 2200);
  else toast('Imported — convert to PDF or PNG before including', 4200);
  return usable.length > 0;
}

// Write \usepackage into the root document's preamble without stealing focus.
async function ensurePackage(name) {
  if (!S.root || !S.mainFile) return false;
  if (loadedPackages().has(name)) return false;
  let text = S.activeTab === S.mainFile ? editor.getDoc() : S.contents.get(S.mainFile);
  if (typeof text !== 'string') {
    try { text = await api.read(S.root, S.mainFile); } catch (_) { return false; }
  }
  const test = new RegExp('\\\\usepackage(\\[[^\\]]*\\])?\\{[^}]*\\b' + escapeRe(name) + '\\b[^}]*\\}');
  if (test.test(text)) return false;
  const at = preambleInsertIndex(text);
  const line = '\\usepackage{' + name + '}\n';
  if (S.activeTab === S.mainFile) {
    editor.view.dispatch({ changes: { from: at, insert: line } });
    text = editor.getDoc();
    const t = tabOf(S.mainFile);
    if (t) { t.text = text; t.dirty = true; }
    S.contents.set(S.mainFile, text);
    await saveActive();
  } else {
    text = text.slice(0, at) + line + text.slice(at);
    S.contents.set(S.mainFile, text);
    const t = tabOf(S.mainFile);
    if (t) t.text = text;
    try { await api.write(S.root, S.mainFile, text); } catch (_) { toast('Could not update the preamble'); return false; }
  }
  await refreshSymbols();
  toast('Added \\usepackage{' + name + '}');
  return true;
}

// ------------------------------------------------------------- preview --
async function previewAsset(path) {
  if (!S.root || !path) return;
  if (!isImage(path)) { openFile(path); return; }
  const folder = dirOf(path);
  S.previewPath = path;
  $('#asset-preview').classList.remove('hidden');
  $('#ap-name').textContent = base(path);
  $('#ap-name').title = path;
  $('#ap-meta').textContent = folder ? folder + '/' : '';
  const img = $('#ap-img');
  const stage = $('#ap-stage');
  const note = $('#ap-note');
  img.removeAttribute('src');
  stage.classList.remove('hidden');
  note.classList.add('hidden');
  if (isCompact()) closeSidebar();
  renderTree();
  if (!isPreviewable(path)) {
    stage.classList.add('hidden');
    note.classList.remove('hidden');
    note.textContent = /\.pdf$/i.test(path)
      ? 'PDF asset — reference it with \\includegraphics or Insert → Image.'
      : 'No inline preview for .' + base(path).split('.').pop().toLowerCase() + ' — insert it as a figure instead.';
    return;
  }
  try {
    const url = await api.image(S.root, path);
    if (S.previewPath !== path) return;
    img.onload = () => {
      if (S.previewPath !== path) return;
      $('#ap-meta').textContent = [folder ? folder + '/' : '', img.naturalWidth + ' × ' + img.naturalHeight].filter(Boolean).join('  ');
    };
    img.src = url;
  } catch (e) {
    stage.classList.add('hidden');
    note.classList.remove('hidden');
    note.textContent = 'Cannot preview ' + base(path);
  }
}

function closePreview() {
  if (!S.previewPath) return;
  S.previewPath = null;
  $('#asset-preview').classList.add('hidden');
  $('#ap-img').removeAttribute('src');
  renderTree();
}

function insertPreviewed() {
  const path = S.previewPath;
  if (!path) return;
  closePreview();
  insertFigures([{ path, name: base(path), image: true }]);
}

// ---------------------------------------------------------------- modal --
function askText(title, value = '') {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'modal-backdrop';
    back.innerHTML = `<div class="modal" style="width:400px"><h2></h2>
      <label class="field"><span>Path / name</span><input type="text" spellcheck="false"></label>
      <div class="modal-actions"><button class="btn" data-x>Cancel</button><button class="btn primary" data-ok>OK</button></div></div>`;
    back.querySelector('h2').textContent = title;
    const input = back.querySelector('input');
    input.value = value;
    const done = (v) => { back.remove(); resolve(v); };
    back.querySelector('[data-x]').onclick = () => done(null);
    back.querySelector('[data-ok]').onclick = () => done(input.value.trim() || null);
    back.addEventListener('mousedown', (e) => { if (e.target === back) done(null); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') done(input.value.trim() || null);
      if (e.key === 'Escape') done(null);
    });
    document.body.appendChild(back);
    input.focus();
    const dot = input.value.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
  });
}

// ------------------------------------------------------------------ tabs --
function tabOf(path) { return S.tabs.find((t) => t.path === path); }

function renderTabs() {
  const bar = $('#tabs');
  bar.innerHTML = '';
  for (const t of S.tabs) {
    const el = document.createElement('div');
    el.className = 'tab' + (t.path === S.activeTab ? ' active' : '');
    el.innerHTML = `<span class="tab-name"></span><button class="tab-x" title="Close">✕</button>`;
    el.querySelector('.tab-name').textContent = t.name || base(t.path);
    if (t.dirty) {
      const d = document.createElement('span');
      d.className = 'tab-dot';
      el.insertBefore(d, el.querySelector('.tab-x'));
    }
    el.addEventListener('click', (e) => {
      if (e.target.closest('.tab-x')) { e.stopPropagation(); closeTab(t.path); return; }
      openFile(t.path);
    });
    bar.appendChild(el);
  }
}

async function readText(path) {
  if (S.contents.has(path)) return S.contents.get(path);
  const text = await api.read(S.root, path);
  S.contents.set(path, text);
  return text;
}

function openFile(path) {
  if (!S.root) return Promise.resolve();
  // The tree is an overlay on a phone: picking a file means "show me this file".
  if (isCompact()) closeSidebar();
  if (path === S.activeTab) { closePreview(); applyDiagnostics(); return Promise.resolve(); }
  if (pendingOpens.has(path)) return pendingOpens.get(path);
  const p = doOpenFile(path).finally(() => pendingOpens.delete(path));
  pendingOpens.set(path, p);
  return p;
}

async function doOpenFile(path) {
  const gen = S.gen;
  const cur = tabOf(S.activeTab);
  if (cur) cur.text = editor.getDoc();
  if (isImage(path)) { await previewAsset(path); return; }
  if (!textualPath(path)) { toast('Preview not supported for ' + base(path)); return; }
  closePreview();
  let tab = tabOf(path);
  if (!tab) {
    let text;
    try { text = await readText(path); } catch (e) { toast('Cannot read ' + base(path)); return; }
    if (gen !== S.gen) return;
    tab = tabOf(path);
    if (!tab) { tab = { path, text, dirty: false }; S.tabs.push(tab); }
  }
  if (gen !== S.gen) return;
  S.swapping = true;
  S.activeTab = path;
  editor.resetDoc(tab.text);
  S.swapping = false;
  renderTabs();
  renderTree();
  updateStatusFile();
  updateCommentMarks();
  applyDiagnostics();
  editor.focus();
}

function closeTab(path) {
  const i = S.tabs.findIndex((t) => t.path === path);
  if (i < 0) return;
  const t = S.tabs[i];
  S.tabs.splice(i, 1);
  if (S.activeTab === path) {
    const next = S.tabs[Math.max(0, i - 1)];
    S.activeTab = null;
    if (next) openFile(next.path);
    else { editor.resetDoc(''); updateStatusFile(); renderTabs(); }
  } else renderTabs();
  if (t.dirty) {
    // keep unsaved work on disk anyway
    api.write(S.root, t.path, t.text).catch(() => {});
  }
}

// ------------------------------------------------------------ edit events --
function onDocChanged() {
  if (S.swapping) return;
  const tab = tabOf(S.activeTab);
  if (!tab) return;
  tab.text = editor.getDoc();
  if (!tab.dirty) { tab.dirty = true; renderTabs(); }
  S.contents.set(tab.path, tab.text);
  debounce('autosave', 500, saveActive);
  debounce('words', 900, updateCounts);
  if (S.settings.autoCompile) debounce('compile', S.settings.compileDelay || 1100, () => compile({ auto: true }));
}

async function saveActive() {
  const tab = tabOf(S.activeTab);
  if (!tab || !tab.dirty) return;
  try {
    await api.write(S.root, tab.path, tab.text);
    tab.dirty = false;
    S.saveError = null;
    renderTabs();
    if (tab.path === S.mainFile) debounce('symbols', 250, refreshSymbols);
  } catch (e) {
    // Autosave fires after every burst of typing: say it once, not once per pause.
    const msg = 'Save failed: ' + e.message;
    if (S.saveError !== msg || Date.now() - (S.saveErrorAt || 0) > 8000) {
      S.saveError = msg;
      S.saveErrorAt = Date.now();
      toast(msg);
    }
  }
}

function updateStatusFile() {
  $('#sb-file').textContent = S.activeTab || '—';
  updateCounts();
}

function updateCounts() {
  $('#sb-words').textContent = S.words ? fmt(S.words) + ' words' : '';
  renderSideStats();
}

// One place for the sidebar footer, so "4 files · 2 folders" cannot be
// overwritten by the file-count-only version this used to be.
function renderSideStats() {
  const files = S.fileList.length;
  const dirs = countDirs(S.files);
  const text = (files ? `${files} file${files === 1 ? '' : 's'}` : '')
    + (dirs ? (files ? ' · ' : '') + `${dirs} folder${dirs === 1 ? '' : 's'}` : '');
  $('#side-stats').textContent = text;
}

// -------------------------------------------------------------- symbols --
async function refreshSymbols() {
  if (!S.root) return;
  const paths = S.fileList.filter((f) => isTex(f.path) || isBib(f.path)).map((f) => f.path);
  for (const p of paths) {
    if (S.contents.has(p)) continue;
    try { S.contents.set(p, await api.read(S.root, p)); } catch (_) {}
  }
  const get = (p) => (p === S.activeTab ? editor.getDoc() : S.contents.get(p));
  S.outline = S.mainFile ? buildOutline(S.mainFile, get) : [];
  S.labels = collectLabels(paths.filter(isTex), get);
  S.citations = collectCitations(paths, get);
  S.words = S.mainFile ? documentWords(S.mainFile, get) : 0;
  setCompletionContext({ labels: S.labels, citations: S.citations, files: S.fileList.map((f) => f.path) });
  renderOutline();
  updateCounts();
}

function renderOutline() {
  const host = $('#outline');
  host.innerHTML = '';
  if (!S.outline.length) {
    host.innerHTML = '<div class="prob-empty">No sections yet. Start with <span class="mono">\\section{…}</span></div>';
    return;
  }
  const min = Math.min(...S.outline.map((e) => e.level));
  let lastFile = S.mainFile;
  for (const e of S.outline) {
    if (e.file !== lastFile) {
      const sep = document.createElement('div');
      sep.style.cssText = 'font-family:var(--mono);font-size:10px;color:var(--muted);padding:8px 8px 3px;opacity:.8';
      sep.textContent = e.file;
      host.appendChild(sep);
      lastFile = e.file;
    }
    const b = document.createElement('button');
    b.className = 'tree-row';
    b.style.paddingLeft = 8 + Math.min(6, Math.max(0, e.level - min)) * 12 + 'px';
    b.innerHTML = '<span class="tree-name"></span>';
    b.querySelector('.tree-name').textContent = e.title || '(untitled)';
    if (e.kind === 'frame') b.querySelector('.tree-name').style.fontStyle = 'italic';
    b.addEventListener('click', async () => {
      await openFile(e.file);
      editor.jumpTo(e.line, 1);
    });
    host.appendChild(b);
  }
}

// ------------------------------------------------------------- problems --
function renderProblems() {
  const host = $('#problems');
  host.innerHTML = '';
  const errs = S.problems.filter((p) => p.severity === 'error');
  const warns = S.problems.filter((p) => p.severity === 'warning');
  const count = S.problems.length;
  $('#prob-count').textContent = String(count);
  $('#prob-count').className = 'pill' + (errs.length ? ' bad' : '');
  const badge = $('#compile-badge');
  if (errs.length) { badge.textContent = String(errs.length); badge.classList.remove('hidden'); }
  else badge.classList.add('hidden');
  const sb = $('#sb-problems');
  if (count) {
    sb.classList.remove('hidden');
    $('#sb-prob-text').textContent = errs.length ? `${errs.length} error${errs.length > 1 ? 's' : ''}` : `${warns.length} warning${warns.length > 1 ? 's' : ''}`;
    sb.querySelector('.dot').className = 'dot ' + (errs.length ? 'error' : 'warning');
  } else sb.classList.add('hidden');

  if (!count) {
    host.innerHTML = '<div class="prob-empty">No problems. Compile output is clean.</div>';
    return;
  }
  for (const p of S.problems) {
    const row = document.createElement('div');
    row.className = 'prob';
    row.innerHTML = `<span class="dot ${p.severity}"></span><span class="prob-loc"></span><span class="prob-msg"></span>`;
    row.querySelector('.prob-loc').textContent = `${base(p.file)}${p.line ? ':' + p.line : ''}`;
    row.querySelector('.prob-msg').textContent = p.message;
    row.title = p.raw || p.message;
    row.addEventListener('click', async () => {
      if (p.file) await openFile(p.file);
      if (p.line) editor.jumpTo(p.line, 1);
    });
    host.appendChild(row);
  }
}

function openDrawer(view = 'problems') {
  // The drawer sits under the editor column, so on a phone the PDF pane would
  // cover it: bring the editor back first.
  if (isCompact() && pdfPaneShown()) setPane('code');
  $('#drawer').classList.remove('collapsed');
  setDrawerTab(view);
}
function setDrawerTab(view) {
  $$('#drawer-tabs .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $('#problems').classList.toggle('hidden', view !== 'problems');
  $('#log').classList.toggle('hidden', view !== 'log');
  $('#terminal').classList.toggle('hidden', view !== 'terminal');
  if (view === 'terminal') setTimeout(() => $('#term-input').focus(), 40);
}
function toggleDrawer() {
  $('#drawer').classList.toggle('collapsed');
}

// --------------------------------------------------------------- compile --
async function compile({ auto = false, first = false } = {}) {
  if (!S.root || !S.mainFile) {
    if (!auto) toast('No root .tex document — right-click a .tex file to set one');
    return;
  }
  await saveActive();
  const token = ++S.compileToken;
  S.compiling = true;
  if (!auto) setCompilingUI(true);
  setStatus('busy', first ? 'First compile…' : (auto ? 'Compiling…' : 'Compiling…'));
  const t0 = performance.now();
  let res;
  try {
    res = await api.compile({ root: S.root, mainFile: S.mainFile, engine: S.engine });
  } catch (e) {
    res = { ok: false, log: String(e), problems: [{ severity: 'error', file: S.mainFile, line: 0, message: 'Compile failed: ' + e.message }], durationMs: 0 };
  }
  if (token !== S.compileToken) return;
  S.lastCompile = res;
  S.mainAlias = res.alias || null;
  S.problems = res.problems || [];
  S.log = res.log || '';
  $('#sb-engine').classList.remove('hidden');
  $('#sb-engine').textContent = res.engine || S.engine;
  renderProblems();
  $('#log').textContent = S.log;
  applyDiagnostics();

  const errs = S.problems.filter((p) => p.severity === 'error').length;
  if (res.pdfRel) {
    S.pdfRel = res.pdfRel;
    const ok = await tryLoadPdf();
    if (!ok) await tryLoadPdf();
    // The build changed: the project list's preview of this project is stale.
    S.thumbs.delete(S.root);
  }
  if (res.alias && !S.aliasHinted && !auto) {
    // say it once: the compiled file is a copy, the document itself is untouched
    S.aliasHinted = true;
    toast('TeX cannot open names with repeated spaces — compiling a copy of the root document');
  }
  if (res.swept && res.swept.length && !S.sweptHinted) {
    // Sidecars left beside the document are read instead of the ones the build
    // writes, so they are moved out of the way — say where they went, once.
    S.sweptHinted = true;
    const n = res.swept.length;
    toast(`Moved ${n} stale LaTeX file${n === 1 ? '' : 's'} out of the project root (kept in .leaf-build/stale/)`, 3600);
  }
  S.compiling = false;
  setCompilingUI(false);
  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  if (errs) {
    setStatus('bad', `Failed in ${secs}s`);
    if ((!auto || first) && S.settings.openOnError !== false) openDrawer('problems');
    // A failure is a request to go and look at the line: open the file that owns
    // the first error and put the cursor on it (the line is tinted by then).
    if (!auto || first) await gotoFirstError();
  } else if (res.ok) {
    setStatus('good', `Compiled in ${secs}s · ${S.pdfPages} page${S.pdfPages === 1 ? '' : 's'}`);
    // On a phone there is only room for one pane: a manual compile is a request
    // to read the result, so show it.
    if (!auto && isCompact()) setPane('pdf');
  } else {
    setStatus('bad', `Failed · ${secs}s`);
    if (!auto) openDrawer('log');
  }
  if (!auto) refreshSymbols();
}

function setCompilingUI(on) {
  const btn = $('#btn-compile');
  btn.disabled = on;
  btn.querySelector('.compile-icon').innerHTML = on
    ? '<span class="spinner"></span>'
    : '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M4 2.8 12.8 8 4 13.2z"/></svg>';
  $('#compile-label').textContent = on ? 'Compiling' : 'Compile';
}

function tryLoadPdf() {
  if (!S.pdfRel) return Promise.resolve(false);
  const p = (async () => {
    try {
      const { bytes } = await api.pdf(S.root, S.pdfRel);
      S.pdfPages = await pdf.load(bytes, { keepScroll: S.pdfPages > 0 });
      $('#pdf-empty').classList.add('hidden');
      updatePdfMeta();
      return true;
    } catch (_) { return false; }
  })();
  pdfLoadPromise = p;
  p.finally(() => { if (pdfLoadPromise === p) pdfLoadPromise = null; });
  return p;
}

async function pdfReady() {
  if (pdfLoadPromise) { try { await pdfLoadPromise; } catch (_) {} }
}

function updatePdfMeta() {
  $('#pg-label').textContent = S.pdfPages ? `${S.currentPage} / ${S.pdfPages}` : '– / –';
  $('#zoom-label').textContent = Math.round(pdf.scale * 100) + '%';
  $('#pg-prev').disabled = S.currentPage <= 1;
  $('#pg-next').disabled = S.currentPage >= S.pdfPages;
  syncExportButtons();
}

async function setEngine(engine) {
  S.engine = engine;
  S.settings.engine = engine;
  if (S.root) await api.setEngine(S.root, engine);
  $('#sb-engine').textContent = engine;
  toast('Compiler: ' + engine);
  compile({});
}

// ------------------------------------------------------------------ sync --
async function forwardSync() {
  if (!S.root || !S.activeTab || !S.pdfRel) { toast('Compile first to enable SyncTeX'); return; }
  await pdfReady();
  const { line, column } = editor.cursor();
  // a root document TeX could not open by name is compiled from a staged copy;
  // SyncTeX recorded that copy's path, so look it up under the same name
  const fileRel = S.mainAlias && S.activeTab === S.mainFile ? S.mainAlias : S.activeTab;
  const hit = await api.syncForward({ root: S.root, pdfRel: S.pdfRel, fileRel, line, column });
  if (!hit) { toast('No SyncTeX record for this line'); return; }
  pdf.scrollToPage(hit.page, hit.x, hit.y, { w: hit.W, h: hit.H });
  $('#sync-chip').classList.add('ok');
  setTimeout(() => $('#sync-chip').classList.remove('ok'), 900);
}

async function inverseSync(pt) {
  if (!S.root || !S.pdfRel) return;
  await pdfReady();
  const loc = await api.syncInverse({ root: S.root, pdfRel: S.pdfRel, page: pt.page, x: pt.x, y: pt.y });
  if (!loc || !loc.file) { toast('No source for this spot'); return; }
  if (S.mainAlias && loc.file.replace(/^\.\//, '') === S.mainAlias) loc.file = S.mainFile;
  await openFile(loc.file);
  editor.jumpTo(loc.line, (loc.column || 0) + 1);
}

// ------------------------------------------------------------------- ui --
function wireUI() {
  $('#btn-compile').addEventListener('click', () => compile({}));
  $('#btn-compile-empty').addEventListener('click', () => compile({}));
  $('#btn-open-big').addEventListener('click', pickProject);
  $('#btn-new-big').addEventListener('click', () => openNewModal());
  $('#project-chip').addEventListener('click', (e) => {
    const items = [
      { label: 'Open Project…', key: '⌘O', run: pickProject },
      { label: 'New Project…', key: '⇧⌘N', run: () => openNewModal() },
    ];
    if (S.root) {
      items.push({ sep: true });
      items.push({ label: 'Rename Project…', run: () => renameProject() });
      items.push({ label: 'All Projects', key: '⇧⌘O', run: closeProject });
      items.push({ label: 'Export Project as ZIP…', key: '⇧⌥E', run: exportProject });
      items.push({ label: 'Export PDF…', key: '⇧⌥D', run: exportPdf });
      items.push({ sep: true });
      items.push({ label: 'Add Files…', run: () => addFiles({}) });
      items.push({ label: 'Add Image…', run: () => addFiles({ dest: 'assets', kind: 'image', insert: true }) });
      items.push({ sep: true });
      items.push({ label: 'Reveal Project in Finder', run: () => api.reveal(S.root, '') });
      items.push({ label: 'Refresh Files', run: rescan });
      items.push({ label: 'Add LaTeX Package…', run: openPackageDialog });
    }
    const rec = S.recents.filter((p) => p !== S.root).slice(0, 5);
    if (rec.length) {
      items.push({ sep: true });
      for (const rp of rec) {
        items.push({ label: rp.split('/').pop(), run: async () => {
          try { await openProject(await api.openProject(rp)); } catch (err) { toast('Cannot open project'); }
        } });
      }
    }
    showMenu(e.clientX - 40, e.clientY + 6, items);
  });
  $('#btn-sidebar').addEventListener('click', toggleSidebar);
  $('#btn-pdf-toggle').addEventListener('click', togglePdf);
  $$('#pane-switch .seg-btn').forEach((b) => b.addEventListener('click', () => setPane(b.dataset.pane)));
  $('#side-scrim').addEventListener('click', closeSidebar);
  // Rotating the phone or dragging the window across the breakpoint switches
  // the whole shell between one-pane and three-pane layouts.
  if (compactQuery) {
    const onScreenChange = () => applyLayout();
    if (compactQuery.addEventListener) compactQuery.addEventListener('change', onScreenChange);
    else if (compactQuery.addListener) compactQuery.addListener(onScreenChange);
  }
  $('#btn-export-project').addEventListener('click', exportProject);
  $('#btn-export-pdf').addEventListener('click', exportPdf);
  // Back to the project list, from anywhere in a project.
  $('#btn-home').addEventListener('click', () => closeProject());
  $('#btn-tree-refresh').addEventListener('click', rescan);
  $('#btn-new-file').addEventListener('click', () => newEntry('file'));
  $('#btn-new-folder').addEventListener('click', () => newEntry('dir'));
  $('#btn-add-file').addEventListener('click', () => addFiles({}));

  // asset preview
  $('#ap-close').addEventListener('click', closePreview);
  $('#ap-insert').addEventListener('click', insertPreviewed);
  $('#ap-copy').addEventListener('click', async () => {
    if (!S.previewPath) return;
    try { await navigator.clipboard.writeText(S.previewPath); toast('Copied path'); } catch (_) {}
  });
  $('#ap-reveal').addEventListener('click', () => { if (S.previewPath) api.reveal(S.root, S.previewPath); });

  $$('#side-tabs .seg-btn').forEach((b) => b.addEventListener('click', () => showSideView(b.dataset.view)));

  $$('#drawer-tabs .seg-btn').forEach((b) => b.addEventListener('click', () => setDrawerTab(b.dataset.view)));
  $('#btn-drawer-close').addEventListener('click', () => $('#drawer').classList.add('collapsed'));
  $('#sb-problems').addEventListener('click', () => { openDrawer('problems'); });
  $('#btn-copy-log').addEventListener('click', async () => {
    await navigator.clipboard.writeText(S.log);
    toast('Log copied');
  });

  $('#sb-engine').addEventListener('click', (e) => {
    if (!S.root) return;
    showMenu(e.clientX, e.clientY - 132, ['auto', 'pdflatex', 'xelatex', 'lualatex'].map((eng) => ({
      label: (eng === S.engine ? '● ' : '   ') + eng,
      run: () => setEngine(eng),
    })));
  });

  $('#main-chip').addEventListener('click', (e) => {
    if (!S.root) return;
    const tex = S.fileList.filter((f) => isTex(f.path));
    showMenu(e.clientX, e.clientY, tex.map((f) => ({
      label: (f.path === S.mainFile ? '● ' : '   ') + f.path,
      run: () => setRoot(f.path),
    })));
  });

  // pdf toolbar
  $('#pg-prev').addEventListener('click', () => { if (S.currentPage > 1) pdf.scrollToPage(S.currentPage - 1); });
  $('#pg-next').addEventListener('click', () => { if (S.currentPage < S.pdfPages) pdf.scrollToPage(S.currentPage + 1); });
  $('#zoom-in').addEventListener('click', () => { pdf.setScale(pdf.scale * 1.15); updatePdfMeta(); });
  $('#zoom-out').addEventListener('click', () => { pdf.setScale(pdf.scale / 1.15); updatePdfMeta(); });
  $('#zoom-fit').addEventListener('click', () => { pdf.mode = 'fit'; pdf.setScale(pdf.fitScaleFor(pdf.pageW), { keepMode: true }); updatePdfMeta(); });
  $('#btn-sync-src').addEventListener('click', forwardSync);
  $('#btn-open-pdf').addEventListener('click', () => {
    if (S.pdfRel) api.openExternal(S.root + '/' + S.pdfRel);
  });

  // gutters
  dragGutter($('#gutter-left'), (x) => {
    const w = Math.max(168, Math.min(430, x));
    S.settings.sideWidth = w;
    document.documentElement.style.setProperty('--side-w', w + 'px');
  });
  dragGutter($('#gutter-right'), (x) => {
    const w = Math.max(260, Math.min(window.innerWidth - 380, window.innerWidth - x));
    S.settings.pdfWidth = (w / window.innerWidth) * 100;
    document.documentElement.style.setProperty('--pdf-w', S.settings.pdfWidth + '%');
  });

  // new project modal
  $$('#template-grid .tpl').forEach((b) => b.addEventListener('click', () => {
    $$('#template-grid .tpl').forEach((x) => x.classList.toggle('active', x === b));
  }));
  $('#modal-cancel').addEventListener('click', hideModals);
  $('#modal-backdrop').addEventListener('mousedown', (e) => {
    if (e.target === $('#modal-backdrop')) hideModals();
  });
  $('#modal-create').addEventListener('click', async () => {
    const name = ($('#new-name').value || 'Untitled').trim();
    const tpl = ($('#template-grid .tpl.active') || {}).dataset?.tpl || 'article';
    hideModals();
    const project = await api.newDialog({ name, template: tpl });
    if (project) { S.recents = [project.root, ...S.recents.filter((p) => p !== project.root)]; renderRecents(); openProject(project); }
  });
  $('#new-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#modal-create').click(); });

  api.onOpenPath(async (p) => {
    try {
      const project = await api.openProject(p);
      S.recents = [project.root, ...S.recents.filter((x) => x !== project.root)];
      renderRecents();
      await openProject(project);
    } catch (e) { toast('Cannot open: ' + e.message); }
  });

  $('#btn-open').addEventListener('click', pickProject);
  $('#btn-settings').addEventListener('click', () => showModal('modal-settings'));
  $('#settings-close').addEventListener('click', hideModals);
  $('#settings-done').addEventListener('click', hideModals);
  $('#settings-reset').addEventListener('click', () => patchSettings({
    theme: 'dark', editorFont: 13, wrap: true, autoCompile: true, lineHeight: 1.62,
    lineNumbers: true, accent: 'violet', compileDelay: 1100, openOnError: true, terminalTab: true,
  }));
  $$('#set-theme .seg-btn').forEach((b) => b.addEventListener('click', () => patchSettings({ theme: b.dataset.v })));
  $$('.stepper [data-step]').forEach((b) => b.addEventListener('click', () => {
    const next = Math.max(10, Math.min(20, (S.settings.editorFont || 13) + Number(b.dataset.step)));
    patchSettings({ editorFont: next });
  }));
  $('#set-wrap').addEventListener('click', () => patchSettings({ wrap: S.settings.wrap === false }));
  $$('#set-accent .swatch').forEach((b) => b.addEventListener('click', () => patchSettings({ accent: b.dataset.v })));
  $$('#set-lineheight .seg-btn').forEach((b) => b.addEventListener('click', () => patchSettings({ lineHeight: Number(b.dataset.v) })));
  $('#set-linenumbers').addEventListener('click', () => patchSettings({ lineNumbers: S.settings.lineNumbers === false }));
  $$('#set-auto .seg-btn').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.v === 'off') patchSettings({ autoCompile: false });
    else patchSettings({ autoCompile: true, compileDelay: Number(b.dataset.v) });
  }));
  $('#set-openonerror').addEventListener('click', () => patchSettings({ openOnError: S.settings.openOnError === false }));
  $('#set-terminal').addEventListener('click', () => patchSettings({ terminalTab: S.settings.terminalTab === false }));
  $('#set-delay').addEventListener('change', (e) => {
    const v = Math.max(300, Math.min(5000, Number(e.target.value) || 1100));
    patchSettings({ compileDelay: v });
  });
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (S.settings.theme === 'system') applySettings();
    });
  }

  api.term.onData(({ chunk }) => termWrite(chunk));
  api.term.onExit(({ code, ms }) => {
    T.active = null;
    $('#term-stop').classList.add('hidden');
    const secs = (ms / 1000).toFixed(1);
    // A stopped command exits with no code; say "stopped", not "exit null".
    if (code === null || code === undefined) termWrite(`[stopped · ${secs}s]\n`, 'meta');
    else termWrite(`[exit ${code} · ${secs}s]\n`, code === 0 ? 'meta' : 'meta bad');
  });
  $('#term-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#term-input');
    const cmd = input.value;
    input.value = '';
    termRun(cmd);
  });
  $('#term-input').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!T.history.length) return;
      T.idx = Math.min(T.history.length - 1, T.idx + 1);
      e.target.value = T.history[T.idx];
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      T.idx = Math.max(-1, T.idx - 1);
      e.target.value = T.idx < 0 ? '' : T.history[T.idx];
    } else if (e.key === 'Escape') {
      e.target.blur();
    }
  });
  $('#term-stop').addEventListener('click', () => { if (T.active) api.term.kill(T.active); });
  $('#term-quick').addEventListener('click', (e) => {
    const b = e.target.closest('[data-cmd]');
    if (b) termRun(b.dataset.cmd);
  });

  // packages
  $$('#modal-package [data-close]').forEach((b) => b.addEventListener('click', hideModals));
  $$('#modal-note [data-close]').forEach((b) => b.addEventListener('click', hideModals));
  $$('#modal-comment [data-close]').forEach((b) => b.addEventListener('click', hideModals));
  $('#pkg-search').addEventListener('input', (e) => renderPackages(e.target.value));
  $('#pkg-search').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const v = e.target.value.trim();
    if (!v) return;
    addPackage(v).then(() => { e.target.value = ''; renderPackages(''); });
  });

  // comments
  $('#btn-add-comment').addEventListener('click', openCommentDialog);
  $('#comment-add').addEventListener('click', async () => {
    const t = CMT.target || {};
    if (await addCommentAt($('#comment-text').value, t.file, t.line, t.snippet)) hideModals();
  });
  $('#comment-text').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); $('#comment-add').click(); }
  });

  // margin notes
  $('#note-insert').addEventListener('click', () => {
    if (insertMarginNote($('#note-text').value)) hideModals();
  });
  $('#note-text').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); $('#note-insert').click(); }
  });

  api.onMenu((ch) => {
    if (ch === 'insert-note') openNoteDialog();
    if (ch === 'add-comment') openCommentDialog();
    if (ch === 'add-package') openPackageDialog();
    if (ch === 'add-files') addFiles({});
    if (ch === 'add-image') addFiles({ dest: 'assets', kind: 'image', insert: true });
    if (ch === 'settings') showModal('modal-settings');
    if (ch === 'close-project') closeProject();
    if (ch === 'open-project') pickProject();
    if (ch === 'new-project') openNewModal();
    if (ch === 'save') saveActive().then(() => toast('Saved'));
    if (ch === 'compile') compile({});
    if (ch === 'toggle-sidebar') toggleSidebar();
    if (ch === 'toggle-pdf') togglePdf();
    if (ch === 'reveal-build') S.root && api.reveal(S.root, '.leaf-build');
    if (ch === 'export-project') exportProject();
    if (ch === 'export-pdf') exportPdf();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideMenu();
      hideModals();
      if (S.previewPath) closePreview();
      if (isCompact() && $('#app').classList.contains('m-side')) closeSidebar();
    }
    const mod = e.metaKey || e.ctrlKey;
    const k = (e.key || '').toLowerCase();
    if (mod && e.key.toLowerCase() === 'j' && e.shiftKey) { e.preventDefault(); forwardSync(); }
    if (mod && k === 's') { e.preventDefault(); saveActive().then(() => toast('Saved')); }
    // New file has no menu item of its own, so it is bound here for both builds.
    if (mod && !e.altKey && !e.shiftKey && (k === 'n' || e.key === 'n')) { e.preventDefault(); newEntry('file'); return; }
    // Export has a menu item only in the desktop app; bind it here for both.
    if (mod && e.shiftKey && e.altKey && k === 'e') { e.preventDefault(); exportProject(); return; }
    if (mod && e.shiftKey && e.altKey && k === 'd') { e.preventDefault(); exportPdf(); return; }
    // Everything else below comes from the native menu in the desktop app. A
    // browser tab has no menu, so the shortcuts the UI advertises (⌘O, ⌘⏎, ⌘B,
    // ⌘⇧P, ⌘,) have to be handled here instead — but only where there is no menu.
    if (!mod || e.altKey || typeof api.pathForFile === 'function') return;
    if (!e.shiftKey) {
      if (k === 'o') { e.preventDefault(); pickProject(); }
      else if (k === 'b') { e.preventDefault(); toggleSidebar(); }
      else if (k === ',' || e.key === ',') { e.preventDefault(); showModal('modal-settings'); }
      else if (e.key === 'Enter') { e.preventDefault(); compile({}); }
    } else if (k === 'p') { e.preventDefault(); togglePdf(); }
  });
  // ⌘⇧O (all projects) has no menu item either: bind it for both builds.
  window.addEventListener('keydown', (e) => {
    if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
    if ((e.key || '').toLowerCase() !== 'o') return;
    if (!S.root) return;
    e.preventDefault();
    closeProject();
  });
  // ⌥⌘M / ⌥⌘C / ⌥⌘P (margin note, comment, package) in the browser build.
  if (typeof api.pathForFile !== 'function') {
    window.addEventListener('keydown', (e) => {
      if (!(e.metaKey || e.ctrlKey) || !e.altKey) return;
      const k = (e.key || '').toLowerCase();
      if (k === 'm') { e.preventDefault(); openNoteDialog(); }
      else if (k === 'c') { e.preventDefault(); openCommentDialog(); }
      else if (k === 'p') { e.preventDefault(); openPackageDialog(); }
    });
  }

  const ro = new ResizeObserver(() => debounce('refit', 90, () => { pdf.refit(); updatePdfMeta(); }));
  ro.observe($('#pdf-scroll'));

  wireDrop();

  // window-level scroll for zoom shortcuts
  window.addEventListener('wheel', (e) => {
    if (!(e.metaKey || e.ctrlKey) || !S.pdfRel) return;
    if (!e.target.closest('#pdf-scroll')) return;
    e.preventDefault();
    pdf.setScale(pdf.scale * (e.deltaY > 0 ? 0.92 : 1.08));
    updatePdfMeta();
  }, { passive: false });
}

// Drag & drop: files land next to the folder you drop them on; images dropped
// on the document are imported into assets/ and inserted as figures.
// Desktop drops carry real paths; a browser drop only carries File objects, so
// the same payload can be uploaded through the web host instead.
async function pushAssets(dest, items) {
  if (!items.length) return { imported: [], files: null };
  const isPath = (x) => typeof x === 'string';
  if (items.every(isPath)) return api.importFiles(S.root, dest, items);

  // A drop can mix real paths (copied by the main process) with files that only
  // exist as bytes — dragged out of a browser, a mail client or a photo library.
  const paths = [];
  const blobs = [];
  if (api.pathForFile) {
    for (const f of items) {
      let p = '';
      if (!isPath(f)) {
        try { p = api.pathForFile(f) || ''; } catch (_) { p = ''; }
      }
      if (isPath(f) || p) paths.push(isPath(f) ? f : p);
      else blobs.push(f);
    }
  } else {
    blobs.push(...items);
  }

  let imported = [];
  let skipped = [];
  let files = null;
  if (paths.length) {
    const r = (await api.importFiles(S.root, dest, paths)) || {};
    imported = imported.concat(r.imported || []);
    skipped = skipped.concat(r.skipped || []);
    files = r.files || files;
  }
  if (blobs.length) {
    // A tab that has been open across a deploy can hold an older shim than this
    // bundle; repair it once rather than refusing the drop.
    if (typeof api.uploadFiles !== 'function') await ensureShim(['uploadFiles']);
    if (typeof api.uploadFiles !== 'function') {
      throw new Error('this build cannot upload files — reload the page (Ctrl+Shift+R) to finish loading the app');
    }
    const bytes = blobs.reduce((a, f) => a + (f && f.size ? f.size : 0), 0);
    if (bytes > 4 * 1024 * 1024) {
      // Encoding and posting tens of megabytes takes a moment: say so instead of
      // looking frozen.
      toast(`Uploading ${blobs.length} file${blobs.length === 1 ? '' : 's'} (${Math.round(bytes / 1048576)} MB)…`, 120000);
    }
    // The web host takes File objects and encodes them itself; the desktop
    // bridge wants the bytes already encoded.
    const payload = api.pathForFile ? await encodeUploads(blobs) : blobs;
    const r = (await api.uploadFiles(S.root, dest, payload)) || {};
    imported = imported.concat(r.imported || []);
    skipped = skipped.concat(r.skipped || []);
    files = r.files || files;
  }
  return { imported, skipped, files };
}

function encodeOne(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => {
      const s = String(fr.result || '');
      resolve(s.slice(s.indexOf(',') + 1));
    };
    fr.onerror = () => reject(fr.error || new Error('could not read ' + (file && file.name)));
    fr.readAsDataURL(file);
  });
}

async function encodeUploads(list) {
  const out = [];
  for (const f of list) {
    // Only for the desktop bridge: the browser upload keeps File objects so the
    // web host can show per-file progress.
    out.push({ name: f.leafRel || f.webkitRelativePath || f.name, data: await encodeOne(f) });
  }
  return out;
}

// A dropped folder reaches the browser only as a webkitGetAsEntry() tree, so
// walk it here: every file keeps its path inside the folder, and the server
// re-creates that structure under the drop target.
const SKIP_DIR_NAMES = new Set(['.git', 'node_modules', '.leaf-build', '.cache', '__pycache__', '.Trash', 'venv', '.venv']);

function readEntries(reader) {
  return new Promise((resolve, reject) => {
    const all = [];
    const step = () => reader.readEntries((batch) => {
      if (!batch.length) return resolve(all);
      all.push(...batch);
      step();
    }, reject);
    step();
  });
}

async function walkEntry(entry, prefix, out, depth = 0) {
  if (!entry || depth > 8) return;
  if (entry.isFile) {
    try {
      const f = await new Promise((res, rej) => entry.file(res, rej));
      f.leafRel = prefix + f.name;
      if (f.size) out.push(f);
    } catch (_) {}
    return;
  }
  if (!entry.isDirectory || SKIP_DIR_NAMES.has(entry.name)) return;
  let kids = [];
  try { kids = await readEntries(entry.createReader()); } catch (_) { kids = []; }
  for (const k of kids) await walkEntry(k, prefix + entry.name + '/', out, depth + 1);
}

async function readDropped(dt) {
  const paths = [];
  const blobs = [];
  const files = Array.from((dt && dt.files) || []);
  // Desktop drops carry real filesystem paths: the main process copies them.
  if (api.pathForFile) {
    for (const f of files) {
      let p = '';
      try { p = api.pathForFile(f) || ''; } catch (_) { p = ''; }
      if (p) paths.push(p); else blobs.push(f);
    }
    return { paths, blobs };
  }
  // Browser: items expose folders; fall back to the flat list when they don't.
  const entries = [];
  for (const it of Array.from((dt && dt.items) || [])) {
    if (it.kind !== 'file' || !it.webkitGetAsEntry) continue;
    try { const e = it.webkitGetAsEntry(); if (e) entries.push(e); } catch (_) {}
  }
  for (const e of entries) await walkEntry(e, '', blobs);
  if (!blobs.length) blobs.push(...files);
  return { paths, blobs };
}

async function dropFiles({ paths = [], files = [] }, el) {
  const all = [...paths, ...files];
  if (!all.length) return [];
  if (!S.root) { toast('Open a project first, then drop files on the window'); return []; }
  const nameOf = (x) => (typeof x === 'string' ? x : x.name);
  const dirRow = el && el.closest('#tree .tree-row[data-dir]');
  // A folder drop keeps its own structure, so it always lands where it was dropped.
  const folderDrop = all.some((x) => typeof x !== 'string' && typeof x.leafRel === 'string' && x.leafRel.includes('/'));
  if (folderDrop) {
    const dest = dirRow ? dirRow.dataset.path : '';
    return afterImport(await pushAssets(dest, all), { insert: false });
  }
  if (dirRow) return afterImport(await pushAssets(dirRow.dataset.path, all), { insert: false });
  const images = all.filter((x) => isImage(nameOf(x)));
  const others = all.filter((x) => !isImage(nameOf(x)));
  const insert = images.length > 0 && !(el && el.closest('#sidebar'));
  let imported = [];
  let tree = null;
  if (others.length) {
    const r = (await pushAssets('', others)) || {};
    imported = imported.concat(r.imported || []);
    tree = r.files || tree;
  }
  if (images.length) {
    const r = (await pushAssets(insert ? 'assets' : '', images)) || {};
    imported = imported.concat(r.imported || []);
    tree = r.files || tree;
  }
  return afterImport({ imported, files: tree || S.files }, { insert });
}

function wireDrop() {
  let marked = null;
  const hintEl = () => document.getElementById('workspace');
  const setHint = (text) => { const el = hintEl(); if (el) el.dataset.dropHint = text; };
  const clearMark = () => {
    if (marked) { marked.classList.remove('drop-target'); marked = null; }
    document.body.classList.remove('dragging-files');
    document.body.classList.remove('dragging-row');
    const el = hintEl();
    if (el) delete el.dataset.dropHint;
  };
  const hasFiles = (e) => {
    const types = e.dataTransfer && e.dataTransfer.types;
    return !!types && Array.from(types).includes('Files');
  };
  // A row dragged from the tree carries our own type, so an internal move never
  // looks like a file import.
  const isRowDrag = (e) => {
    const types = e.dataTransfer && e.dataTransfer.types;
    return !!types && Array.from(types).includes('text/leaf-path');
  };
  const targetOf = (e) => (e.target instanceof Element ? e.target : null);

  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e) && !isRowDrag(e)) return;
    e.preventDefault();
    setHint(S.root ? 'Drop to add files or a folder to this project' : 'Open a project first, then drop files here');
    if (hasFiles(e)) document.body.classList.add('dragging-files');
  }, true);

  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e) && !isRowDrag(e)) return;
    e.preventDefault();
    const internal = isRowDrag(e);
    if (e.dataTransfer) e.dataTransfer.dropEffect = internal ? 'move' : 'copy';
    if (!internal) document.body.classList.add('dragging-files');
    const el = targetOf(e);
    const dirRow = el && el.closest('#tree .tree-row[data-dir]');
    const inTree = !!(el && el.closest('#tree'));
    if (dirRow !== marked) {
      if (marked) marked.classList.remove('drop-target');
      marked = dirRow;
      if (marked) marked.classList.add('drop-target');
    }
    setHint(!S.root
      ? 'Open a project first, then drop files here'
      : internal
        ? (dirRow ? 'Move into ' + dirRow.dataset.path + '/'
          : inTree ? 'Move to the project root' : 'Drop on the file tree to move')
        : dirRow ? 'Drop into ' + dirRow.dataset.path + '/'
        : 'Drop to add files or a folder to this project');
  }, true);

  window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) clearMark(); }, true);
  window.addEventListener('dragend', clearMark, true);

  window.addEventListener('drop', (e) => {
    const internal = isRowDrag(e);
    if (!hasFiles(e) && !internal) return;
    e.preventDefault();
    e.stopPropagation();
    clearMark();
    if (internal) {
      const from = e.dataTransfer.getData('text/leaf-path');
      const el = targetOf(e);
      const dirRow = el && el.closest('#tree .tree-row[data-dir]');
      const inTree = !!(el && el.closest('#tree'));
      if (!from) return;
      if (!inTree) { toast('Drop on a folder row to move ' + base(from)); return; }
      moveEntry(from, dirRow ? dirRow.dataset.path : '');
      return;
    }
    readDropped(e.dataTransfer).then(({ paths, blobs }) => {
      if (!paths.length && !blobs.length) {
        toast('Could not read the dropped files — try the ↑ button instead', 3600);
        return;
      }
      return dropFiles({ paths, files: blobs }, targetOf(e));
    }).catch((err) => toast('Could not add files: ' + err.message));
  }, true);
}

function dragGutter(el, onMove) {
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    try { el.setPointerCapture(e.pointerId); } catch (_) {}
    el.classList.add('dragging');
    const move = (ev) => onMove(ev.clientX);
    const up = () => {
      el.classList.remove('dragging');
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      api.state.patch({ settings: { sideWidth: S.settings.sideWidth, pdfWidth: S.settings.pdfWidth } });
      pdf.refit(); updatePdfMeta();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  });
}

function toggleSidebar() {
  const app = $('#app');
  if (isCompact()) {
    const open = !app.classList.contains('m-side');
    app.classList.toggle('m-side', open);
    setScrim(open);
    return;
  }
  app.classList.toggle('side-collapsed');
  S.settings.sideCollapsed = app.classList.contains('side-collapsed');
  api.state.patch({ settings: { sideCollapsed: S.settings.sideCollapsed } });
}
function togglePdf() {
  if (isCompact()) { setPane(pdfPaneShown() ? 'code' : 'pdf'); return; }
  const app = $('#app');
  app.classList.toggle('pdf-hidden');
  S.settings.pdfHidden = app.classList.contains('pdf-hidden');
  api.state.patch({ settings: { pdfHidden: S.settings.pdfHidden } });
  updatePaneSwitch();
  if (!S.settings.pdfHidden) refitPdfSoon(30);
}

function showSideView(view) {
  $$('#side-tabs .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $('#tree').classList.toggle('hidden', view !== 'files');
  $('#outline').classList.toggle('hidden', view !== 'outline');
  $('#notes').classList.toggle('hidden', view !== 'notes');
}

function showModal(id) {
  $('#modal-backdrop').classList.remove('hidden');
  $$('#modal-backdrop .modal').forEach((m) => m.classList.toggle('hidden', m.id !== id));
  if (id === 'modal-new') {
    const inp = $('#new-name');
    inp.value = 'Untitled';
    inp.focus();
    inp.select();
  }
}
function hideModals() { $('#modal-backdrop').classList.add('hidden'); }
function openNewModal() { showModal('modal-new'); }

async function pickProject() {
  try {
    const project = await api.openDialog();
    if (project) {
      S.recents = [project.root, ...S.recents.filter((p) => p !== project.root)];
      renderRecents();
      await openProject(project);
    }
  } catch (e) { toast('Cannot open: ' + e.message); }
}

// Debug/automation surface (used by the E2E harness and DevTools).
// Repair a stale browser shim at boot, so the pickers work before the first
// drop has to discover the mismatch.
if (api && typeof api.uploadFiles !== 'function') {
  if (window.leaf && !window.leaf.pathForFile) ensureShim(['uploadFiles']).catch(() => {});
}

window.__leafDebug = {
  S, editor, pdf, get api() { return api; }, compile, openFile, forwardSync, inverseSync, setEngine,
  saveActive, refreshSymbols, openDrawer, setDrawerTab, showTreeMenu,
  rescan, openNewModal, toast, openProject, closeProject, applySettings,
  patchSettings, termRun, showModal, hideModals,
  addPackage, insertMarginNote, addCommentAt, loadComments, renderNotes,
  openPackageDialog, openNoteDialog, openCommentDialog, showSideView,
  addFiles, importPaths, insertFigures, ensurePackage, previewAsset, closePreview, insertPreviewed, relRef,
  setRoot, renderMainChip, renameFile,
  setPane, applyLayout, isCompact, toggleSidebar, togglePdf, closeSidebar,
  exportProject, exportPdf, syncExportButtons, newEntry,
  moveEntry, showMoveMenu, renameProject, showProjectCardMenu,
  applyDiagnostics, diagnosticsFor, gotoFirstError,
};
