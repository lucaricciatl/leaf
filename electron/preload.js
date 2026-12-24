'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('leaf', {
  cliPath: process.env.LEAF_OPEN_PATH || null,
  version: () => ipcRenderer.invoke('app:version'),
  state: {
    get: () => ipcRenderer.invoke('state:get'),
    patch: (patch) => ipcRenderer.invoke('state:patch', patch),
  },
  openDialog: () => ipcRenderer.invoke('dialog:open'),
  newDialog: (opts) => ipcRenderer.invoke('dialog:new', opts),
  openProject: (p) => ipcRenderer.invoke('project:open', p),
  rescan: (root) => ipcRenderer.invoke('project:rescan', { root }),
  setMain: (root, mainFile) => ipcRenderer.invoke('project:set-main', { root, mainFile }),
  setEngine: (root, engine) => ipcRenderer.invoke('project:set-engine', { root, engine }),
  read: (root, rel) => ipcRenderer.invoke('fs:read', { root, rel }),
  write: (root, rel, content) => ipcRenderer.invoke('fs:write', { root, rel, content }),
  create: (root, rel, kind) => ipcRenderer.invoke('fs:create', { root, rel, kind }),
  addFiles: (root, dest, kind) => ipcRenderer.invoke('assets:add', { root, dest, kind }),
  importFiles: (root, dest, paths) => ipcRenderer.invoke('assets:import', { root, dest, paths }),
  // Bytes-only import: a file dropped from another app (browser, mail, photo
  // library) has no filesystem path, so the renderer encodes it and the main
  // process writes it through the same importer the path-based route uses.
  // Entries are { name, data } with data in base64.
  uploadFiles: (root, dest, entries) => ipcRenderer.invoke('assets:upload', {
    root,
    dest,
    files: (Array.isArray(entries) ? entries : []).map((f) => ({
      name: String((f && f.name) || ''),
      data: String((f && f.data) || ''),
    })),
  }),
  pathForFile: (file) => webUtils.getPathForFile(file),
  rename: (root, from, to) => ipcRenderer.invoke('fs:rename', { root, from, to }),
  remove: (root, rel) => ipcRenderer.invoke('fs:delete', { root, rel }),
  compile: (opts) => ipcRenderer.invoke('project:compile', opts),
  pdf: (root, pdfRel) => ipcRenderer.invoke('pdf:load', { root, pdfRel }),
  syncForward: (opts) => ipcRenderer.invoke('synctex:forward', opts),
  syncInverse: (opts) => ipcRenderer.invoke('synctex:inverse', opts),
  reveal: (root, rel) => ipcRenderer.invoke('shell:reveal', { root, rel }),
  openExternal: (p) => ipcRenderer.invoke('shell:open-external', { p }),
  exportProject: (root) => ipcRenderer.invoke('export:project', { root }),
  exportPdf: (root, pdfRel) => ipcRenderer.invoke('export:pdf', { root, pdfRel }),
  renameProject: (root, name) => ipcRenderer.invoke('project:rename', { root, name }),
  image: (root, rel) => ipcRenderer.invoke('read-image', { root, rel }),
  term: {
    run: (root, cmd) => ipcRenderer.invoke('term:run', { root, cmd }),
    kill: (id) => ipcRenderer.invoke('term:kill', { id }),
    onData: (cb) => ipcRenderer.on('term:data', (_e, p) => cb(p)),
    onExit: (cb) => ipcRenderer.on('term:exit', (_e, p) => cb(p)),
  },
  onMenu: (cb) => ipcRenderer.on('menu', (_e, ch) => cb(ch)),
  onOpenPath: (cb) => ipcRenderer.on('open-path', (_e, p) => cb(p)),
});
