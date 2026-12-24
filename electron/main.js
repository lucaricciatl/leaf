'use strict';
/* Leaf — main process: window, filesystem, compilation, SyncTeX, dialogs. */
const { app, BrowserWindow, ipcMain, dialog, shell, protocol, net, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const fss = require('node:fs');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const tex = require('./texbuild');
const { scaffold } = require('./scaffold');
const assets = require('./assets');
const texrefs = require('./texrefs');
const exp = require('./export');
const proj = require('./projectdir');

// Keep development/test state isolated from the installed app's real state.
if (!app.isPackaged) {
  try { app.setPath('userData', path.join(app.getPath('appData'), 'Leaf Dev')); } catch (_) {}
}

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

// ------------------------------------------------------------------- state --
const stateFile = () => path.join(app.getPath('userData'), 'leaf-state.json');
let state = { recents: [], projects: {}, settings: { engine: 'auto', autoCompile: true, theme: 'dark', autoSave: true } };

function loadState() {
  try {
    const raw = JSON.parse(fss.readFileSync(stateFile(), 'utf8'));
    state = { ...state, ...raw, settings: { ...state.settings, ...(raw.settings || {}) } };
  } catch (_) { /* first run */ }
}
let saveTimer = null;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fss.mkdirSync(path.dirname(stateFile()), { recursive: true });
      fss.writeFileSync(stateFile(), JSON.stringify(state, null, 2));
    } catch (e) { console.error('state write failed', e); }
  }, 120);
}

// ------------------------------------------------------------------ files --
const IGNORE_DIRS = new Set(['.git', 'node_modules', '.leaf-build', '.cache', '.venv', '__pycache__', '.Trash']);
const IGNORE_EXT = new Set(['aux', 'log', 'out', 'toc', 'synctex', 'gz', 'fls', 'fdb_latexmk', 'bbl', 'blg', 'nav', 'snm', 'vrb', 'bcf', 'DS_Store', 'swp']);
const TEXTUAL = new Set(['tex', 'bib', 'cls', 'sty', 'txt', 'md', 'csv', 'json', 'yaml', 'yml', 'bst', 'toml', 'cfg', 'dat', 'ltx']);

const extOf = (p) => path.extname(p).slice(1).toLowerCase();
const isTextual = (p) => TEXTUAL.has(extOf(p)) || extOf(p) === '';

const safeJoin = assets.safeJoin;

async function scanDir(root, rel, depth = 0) {
  if (depth > 8) return [];
  const abs = rel ? path.join(root, rel) : root;
  let entries;
  try { entries = await fs.readdir(abs, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    if (e.isDirectory() && IGNORE_DIRS.has(e.name)) continue;
    const childRel = rel ? path.join(rel, e.name) : e.name;
    if (e.isDirectory()) {
      out.push({ type: 'dir', name: e.name, path: childRel, children: await scanDir(root, childRel, depth + 1) });
    } else if (e.isFile()) {
      const ext = extOf(e.name);
      if (IGNORE_EXT.has(ext)) continue;
      out.push({ type: 'file', name: e.name, path: childRel, ext, binary: !isTextual(e.name) });
    }
  }
  out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
  return out;
}

function flatten(nodes, acc = []) {
  for (const n of nodes) {
    if (n.type === 'dir') flatten(n.children, acc);
    else acc.push(n);
  }
  return acc;
}

async function findMainFile(root, hint) {
  // A remembered root may live in a subfolder ("sections/main.tex"), so honour
  // the hint whenever that file still exists — the old check only looked at the
  // project top level and silently dropped such a choice.
  if (hint && hint.toLowerCase().endsWith('.tex')) {
    try {
      const st = await fs.stat(path.join(root, hint));
      if (st.isFile()) return hint;
    } catch (_) {}
  }
  let files;
  try { files = await fs.readdir(root, { withFileTypes: true }); } catch { return null; }
  const texFiles = files.filter((f) => f.isFile() && f.name.endsWith('.tex')).map((f) => f.name);
  if (!texFiles.length) return null;
  if (hint && texFiles.includes(hint)) return hint;
  if (texFiles.length === 1) return texFiles[0];
  const folder = path.basename(root).toLowerCase();
  const named = texFiles.find((t) => t.toLowerCase().replace(/\.tex$/, '') === folder);
  if (named) return named;
  const scored = [];
  for (const t of texFiles) {
    let content = '';
    try { content = await fs.readFile(path.join(root, t), 'utf8'); } catch (_) {}
    let score = 0;
    if (/\\documentclass/.test(content)) score += 5;
    if (/\\begin\{document\}/.test(content)) score += 10;
    const magic = content.match(/^%\s*!TEX\s+root\s*=\s*(.+)$/im);
    if (magic && magic[1].trim() === t) score += 20;
    if (content.length > 2000) score += 1;
    scored.push([score, t]);
  }
  scored.sort((a, b) => b[0] - a[0] || a[1].localeCompare(b[1]));
  return scored[0][1];
}

async function openProject(root) {
  root = path.resolve(root);
  const st = await fs.stat(root);
  if (!st.isDirectory()) root = path.dirname(root);
  const settings = state.projects[root] || {};
  const mainFile = await findMainFile(root, settings.mainFile);
  const files = await scanDir(root, '');
  state.recents = [root, ...state.recents.filter((p) => p !== root)].slice(0, 12);
  state.projects[root] = { ...settings, mainFile };
  saveState();
  return {
    root,
    name: path.basename(root),
    mainFile,
    files,
    settings: { mainFile, engine: settings.engine || 'auto' },
    settingsGlobal: state.settings,
  };
}

// ----------------------------------------------------------------- window --
let win = null;

function cliProjectPath() {
  const args = process.argv.slice(app.isPackaged ? 1 : 2).filter((a) => !a.startsWith('-'));
  for (const a of args) {
    try { if (fss.statSync(a).isDirectory()) return path.resolve(a); } catch (_) {}
  }
  return null;
}

function createWindow() {
  const target = cliProjectPath();
  if (target) process.env.LEAF_OPEN_PATH = target;

  win = new BrowserWindow({
    width: 1560, height: 980, minWidth: 920, minHeight: 560,
    backgroundColor: '#0d0f13',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 16 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  win.loadURL('app://leaf/index.html');
  win.once('ready-to-show', () => win.show());

  if (process.env.LEAF_DEBUG || process.env.LEAF_E2E) {
    win.webContents.on('console-message', (...args) => {
      const d = args[1];
      if (d && typeof d === 'object' && 'message' in d) console.log('[renderer]', d.message, d.sourceId + ':' + d.lineNumber);
      else console.log('[renderer]', args[2], (args[4] || '') + ':' + (args[3] || ''));
    });
    win.webContents.on('preload-error', (_e, p, err) => console.error('[preload-error]', p, err));
    win.webContents.on('render-process-gone', (_e, d) => console.error('[renderer-gone]', d));
    win.webContents.on('did-fail-load', (_e, code, desc, url) => console.error('[did-fail-load]', code, desc, url));
  }

  if (process.env.LEAF_SNAPSHOT) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const img = await win.webContents.capturePage();
          fss.writeFileSync(process.env.LEAF_SNAPSHOT, img.toPNG());
          console.log('[snapshot]', process.env.LEAF_SNAPSHOT);
        } catch (e) { console.error('[snapshot-failed]', e); }
      }, +(process.env.LEAF_SNAPSHOT_DELAY || 5000));
    });
  }

  if (process.env.LEAF_EVAL) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, +(process.env.LEAF_EVAL_DELAY || 3500)));
      try {
        const out = await win.webContents.executeJavaScript(process.env.LEAF_EVAL, true);
        console.log('[eval]', JSON.stringify(out));
      } catch (e) { console.error('[eval-error]', e && e.message); }
      if (!process.env.LEAF_EVAL_HOLD) setTimeout(() => app.exit(0), 200);
    });
  }

  if (process.env.LEAF_E2E) {
    win.webContents.once('did-finish-load', () => {
      require('./e2e').run(win, { project: target }).catch((e) => {
        console.error('[e2e-crash]', e);
        setTimeout(() => app.exit(1), 500);
      });
    });
  }

  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('closed', () => { win = null; });
}

function buildMenu() {
  const send = (ch) => () => win && win.webContents.send('menu', ch);
  const template = [
    { role: 'appMenu' },
    {
      label: 'File',
      submenu: [
        { label: 'New Project…', accelerator: 'CmdOrCtrl+Shift+N', click: send('new-project') },
        { label: 'Open Project…', accelerator: 'CmdOrCtrl+O', click: send('open-project') },
        { type: 'separator' },
        { label: 'Add Files…', accelerator: 'CmdOrCtrl+Shift+A', click: send('add-files') },
        { label: 'Add Image…', accelerator: 'CmdOrCtrl+Shift+I', click: send('add-image') },
        { type: 'separator' },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: send('save') },
        { label: 'Compile', accelerator: 'CmdOrCtrl+Return', click: send('compile') },
        { type: 'separator' },
        { label: 'Export Project as ZIP…', accelerator: 'CmdOrCtrl+Alt+E', click: send('export-project') },
        { label: 'Export PDF…', accelerator: 'CmdOrCtrl+Alt+D', click: send('export-pdf') },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: send('settings') },
        { type: 'separator' },
        { label: 'Reveal Build Folder', click: send('reveal-build') },
        { label: 'Close Project', click: send('close-project') },
        { role: 'close' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'Insert',
      submenu: [
        { label: 'Margin Note…', accelerator: 'CmdOrCtrl+Alt+M', click: send('insert-note') },
        { label: 'Comment…', accelerator: 'CmdOrCtrl+Alt+C', click: send('add-comment') },
        { type: 'separator' },
        { label: 'Image…', accelerator: 'CmdOrCtrl+Alt+I', click: send('add-image') },
        { label: 'LaTeX Package…', accelerator: 'CmdOrCtrl+Alt+P', click: send('add-package') },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Toggle Sidebar', accelerator: 'CmdOrCtrl+B', click: send('toggle-sidebar') },
        { label: 'Toggle PDF Pane', accelerator: 'CmdOrCtrl+Shift+P', click: send('toggle-pdf') },
        { type: 'separator' },
        { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' },
        { type: 'separator' },
        { role: 'toggleDevTools' }, { role: 'reload' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  loadState();
  protocol.handle('app', async (req) => {
    const url = new URL(req.url);
    let p = decodeURIComponent(url.pathname);
    if (p === '/' || p === '') p = '/index.html';
    const dist = path.join(__dirname, '..', 'dist');
    const file = path.normalize(path.join(dist, p));
    if (!file.startsWith(dist)) return new Response('forbidden', { status: 403 });
    try { return await net.fetch(pathToFileURL(file).toString()); }
    catch { return new Response('not found', { status: 404 }); }
  });
  createWindow();
  buildMenu();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => {
  tex.killRunning();
  for (const child of terms.values()) { try { process.kill(-child.pid, 'SIGTERM'); } catch (_) {} }
});

// -------------------------------------------------------------------- IPC --
ipcMain.handle('app:version', () => app.getVersion());

ipcMain.handle('state:get', () => ({ ...state, recents: state.recents.filter((p) => fss.existsSync(p)) }));

ipcMain.handle('state:patch', (_e, patch) => {
  if (patch.settings) state.settings = { ...state.settings, ...patch.settings };
  if (patch.project && patch.root) state.projects[patch.root] = { ...(state.projects[patch.root] || {}), ...patch.project };
  saveState();
  return state.settings;
});

ipcMain.handle('dialog:open', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Open LaTeX Project', properties: ['openDirectory', 'createDirectory'], buttonLabel: 'Open Project',
  });
  if (r.canceled || !r.filePaths.length) return null;
  return openProject(r.filePaths[0]);
});

ipcMain.handle('dialog:new', async (_e, { name, template }) => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose where to create “' + name + '”', properties: ['openDirectory', 'createDirectory'], buttonLabel: 'Create Here',
  });
  if (r.canceled || !r.filePaths.length) return null;
  const root = path.join(r.filePaths[0], name);
  await fs.mkdir(root, { recursive: true });
  await scaffold(root, template || 'article', name);
  return openProject(root);
});

ipcMain.handle('project:open', async (_e, p) => {
  if (!fss.existsSync(p)) throw new Error('not found: ' + p);
  return openProject(p);
});

ipcMain.handle('project:rescan', async (_e, { root }) => ({ files: await scanDir(root, '') }));

// Rename the project folder and carry everything that keys off the old path:
// per-project settings, the recent entry, then reopen at the new location.
ipcMain.handle('project:rename', async (_e, { root, name }) => {
  const { root: dest, renamed, from } = await proj.renameProjectDir(root, name);
  if (renamed) {
    if (state.projects[from]) { state.projects[dest] = state.projects[from]; delete state.projects[from]; }
    state.recents = state.recents.map((p) => (p === from ? dest : (p.startsWith(from + path.sep) ? dest + p.slice(from.length) : p)));
    saveState();
  }
  return openProject(dest);
});

ipcMain.handle('project:set-main', async (_e, { root, mainFile }) => {
  state.projects[root] = { ...(state.projects[root] || {}), mainFile };
  saveState();
  return true;
});

ipcMain.handle('project:set-engine', async (_e, { root, engine }) => {
  state.projects[root] = { ...(state.projects[root] || {}), engine };
  saveState();
  return true;
});

ipcMain.handle('fs:read', async (_e, { root, rel }) => {
  const buf = await fs.readFile(safeJoin(root, rel));
  if (buf.length > 8 * 1024 * 1024) throw new Error('file too large');
  return buf.toString('utf8');
});

ipcMain.handle('fs:write', async (_e, { root, rel, content }) => {
  const abs = safeJoin(root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, 'utf8');
  return { bytes: Buffer.byteLength(content, 'utf8') };
});

ipcMain.handle('fs:create', async (_e, { root, rel, kind }) => {
  const abs = safeJoin(root, rel);
  if (kind === 'dir') await fs.mkdir(abs, { recursive: true });
  else { await fs.mkdir(path.dirname(abs), { recursive: true }); await fs.writeFile(abs, '', { flag: 'wx' }); }
  return { files: await scanDir(root, '') };
});

ipcMain.handle('fs:rename', async (_e, { root, from, to }) => {
  const b = safeJoin(root, to);
  await fs.mkdir(path.dirname(b), { recursive: true });
  await fs.rename(safeJoin(root, from), b);
  // Renaming a .tex file must not leave % !TEX root or \input{} pointing at a
  // name that no longer exists; texrefs rewrites those across the project.
  const { updated } = await texrefs.updateAfterRename(root, from, to);
  return { files: await scanDir(root, ''), updated };
});

ipcMain.handle('fs:delete', async (_e, { root, rel }) => {
  await shell.trashItem(safeJoin(root, rel));
  return { files: await scanDir(root, '') };
});

// --------------------------------------------------------------- assets --
const IMAGE_FILTERS = ['png', 'jpg', 'jpeg', 'gif', 'svg', 'pdf', 'eps', 'webp', 'tif', 'tiff', 'heic', 'heif', 'avif'];

async function importInto(root, dest, paths) {
  const { imported, skipped } = await assets.importFiles(root, dest, paths);
  return { imported, skipped, files: await scanDir(root, '') };
}

ipcMain.handle('assets:add', async (_e, { root, dest, kind }) => {
  if (!root) throw new Error('no project open');
  const imageOnly = kind === 'image';
  const r = await dialog.showOpenDialog(win, {
    title: imageOnly ? 'Add images' : 'Add files to project',
    buttonLabel: 'Add',
    properties: ['openFile', 'multiSelections'],
    filters: imageOnly
      ? [{ name: 'Images', extensions: IMAGE_FILTERS }]
      : [
          { name: 'Images', extensions: IMAGE_FILTERS },
          { name: 'Bibliographies', extensions: ['bib'] },
          { name: 'Text', extensions: [...TEXTUAL] },
          { name: 'All Files', extensions: ['*'] },
        ],
  });
  if (r.canceled || !r.filePaths.length) return null;
  return importInto(root, dest || '', r.filePaths);
});

ipcMain.handle('assets:import', async (_e, { root, dest, paths }) => {
  if (!root) throw new Error('no project open');
  if (!Array.isArray(paths) || !paths.length) return null;
  return importInto(root, dest || '', paths);
});

// Drag & drop from another app (browser, mail, photo library) carries bytes but
// no path: the renderer encodes the file and it lands here.
ipcMain.handle('assets:upload', async (_e, { root, dest, files }) => {
  if (!root) throw new Error('no project open');
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return null;
  const uploads = [];
  for (const f of list) {
    const name = String((f && f.name) || '');
    const data = Buffer.from(String((f && f.data) || ''), 'base64');
    if (!name || !data.length) continue;
    uploads.push({ name, data });
  }
  if (!uploads.length) throw new Error('nothing to import — the dropped file could not be read');
  const { imported, skipped } = await assets.saveUploads(root, dest || '', uploads);
  return { imported, skipped, files: await scanDir(root, '') };
});

ipcMain.handle('project:compile', async (_e, opts) => {
  const root = safeJoin(String((opts && opts.root) || ''), '');
  // A stale compile (the folder was renamed or removed under it) must not
  // recreate the project directory through .leaf-build.
  if (!fss.existsSync(root) || !fss.statSync(root).isDirectory()) throw new Error('not found: ' + root);
  tex.killRunning();
  return tex.runCompile({ ...opts, root });
});

ipcMain.handle('pdf:load', async (_e, { root, pdfRel }) => {
  const buf = await fs.readFile(safeJoin(root, pdfRel));
  return { bytes: new Uint8Array(buf), size: buf.length };
});

ipcMain.handle('synctex:forward', (_e, opts) => tex.synctexForward(opts));
ipcMain.handle('synctex:inverse', (_e, opts) => tex.synctexInverse(opts));

ipcMain.handle('shell:reveal', async (_e, { root, rel }) => {
  shell.showItemInFolder(rel ? safeJoin(root, rel) : root);
});
ipcMain.handle('shell:open-external', async (_e, { p }) => { await shell.openPath(p); });

// ----------------------------------------------------------------- export --
// The renderer asks for a download; the desktop app answers with a save dialog.
ipcMain.handle('export:project', async (_e, { root }) => {
  const base = safeJoin(String(root || ''), '');
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'Export project as ZIP',
    defaultPath: path.join(app.getPath('downloads'), exp.zipName(base)),
    filters: [{ name: 'ZIP archive', extensions: ['zip'] }],
  });
  if (canceled || !filePath) return { canceled: true };
  await exp.exportProject(base, filePath);
  shell.showItemInFolder(filePath);
  return { path: filePath, name: path.basename(filePath) };
});

ipcMain.handle('export:pdf', async (_e, { root, pdfRel }) => {
  const base = safeJoin(String(root || ''), '');
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'Export PDF',
    defaultPath: path.join(app.getPath('downloads'), exp.pdfName(base, pdfRel)),
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (canceled || !filePath) return { canceled: true };
  await exp.exportPdf(base, pdfRel, filePath);
  shell.showItemInFolder(filePath);
  return { path: filePath, name: path.basename(filePath) };
});

// ------------------------------------------------------------- terminal --
const terms = new Map();
let termSeq = 0;

// The app ships for macOS, where /bin/zsh is the login shell; fall back to
// whatever exists so the terminal works on other hosts too.
function shellPath() {
  const fromEnv = process.env.SHELL;
  if (fromEnv && fss.existsSync(fromEnv)) return fromEnv;
  for (const p of ['/bin/zsh', '/bin/bash', '/bin/sh']) if (fss.existsSync(p)) return p;
  return '/bin/sh';
}

ipcMain.handle('term:run', (event, { root, cmd }) => {
  if (!cmd || !cmd.trim()) return null;
  const id = 't' + (++termSeq);
  let child;
  try {
    child = spawn(shellPath(), ['-lc', cmd], {
      cwd: root,
      env: { ...process.env, PATH: tex.texPath(), TERM: 'dumb', NO_COLOR: '1', LANG: process.env.LANG || 'en_US.UTF-8' },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return { id, error: String(err) };
  }
  terms.set(id, child);
  const started = Date.now();
  let buf = '';
  let timer = null;
  let bytes = 0;
  const flush = () => {
    if (!buf) return;
    const chunk = buf;
    buf = '';
    try { event.sender.send('term:data', { id, chunk }); } catch (_) {}
  };
  const onData = (d) => {
    bytes += d.length;
    if (bytes > 2_000_000) { try { process.kill(-child.pid, 'SIGTERM'); } catch (_) {} return; }
    buf += d.toString();
    if (!timer) timer = setTimeout(() => { timer = null; flush(); }, 45);
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (err) => {
    try { event.sender.send('term:data', { id, chunk: String(err) + '\n' }); } catch (_) {}
  });
  child.on('close', (code) => {
    clearTimeout(timer);
    flush();
    terms.delete(id);
    try { event.sender.send('term:exit', { id, code, ms: Date.now() - started }); } catch (_) {}
  });
  return { id, cmd, cwd: root };
});

ipcMain.handle('term:kill', (_e, { id }) => {
  const child = terms.get(id);
  if (!child) return false;
  try { process.kill(-child.pid, 'SIGTERM'); } catch (_) {}
  return true;
});

ipcMain.handle('read-image', async (_e, { root, rel }) => {
  const abs = safeJoin(root, rel);
  const buf = await fs.readFile(abs);
  const ext = extOf(abs);
  const mime = ext === 'svg' ? 'image/svg+xml' : ext === 'pdf' ? 'application/pdf' : `image/${ext === 'jpg' ? 'jpeg' : ext}`;
  return `data:${mime};base64,${buf.toString('base64')}`;
});
