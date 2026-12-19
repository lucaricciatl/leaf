'use strict';
/* Leaf — project assets: importing images and files into a project folder. */
const path = require('node:path');
const fs = require('node:fs/promises');

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'jfif', 'tif', 'tiff', 'svg', 'pdf', 'eps',
  // Phone/camera formats: recognised as images so the import UI treats them
  // like any photo, then inserted as a commented-out block (TeX can't read them).
  'heic', 'heif', 'avif']);
// Formats TeX can read directly; the rest are imported but inserted commented out.
const GRAPHICS_READY = new Set(['png', 'jpg', 'jpeg', 'pdf']);
const SKIP_DIRS = new Set(['.git', 'node_modules', '.leaf-build', '.cache', '__pycache__', '.Trash', 'venv', '.venv']);

const extOf = (p) => path.extname(p).slice(1).toLowerCase();
const isImage = (p) => IMAGE_EXT.has(extOf(p));

function safeJoin(root, rel) {
  const abs = path.resolve(root, rel || '');
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error('path escapes project: ' + rel);
  return abs;
}

const toPosix = (p) => p.split(path.sep).join('/');

async function exists(p) {
  try { await fs.stat(p); return true; } catch { return false; }
}

// "figure.png" -> "figure-1.png" -> "figure-2.png" … so an import never clobbers.
async function uniqueName(dir, name) {
  const clean = path.basename(String(name)).replace(/[/\\]/g, '').trim() || 'file';
  const ext = path.extname(clean);
  const stem = clean.slice(0, clean.length - ext.length) || 'file';
  let candidate = path.join(dir, clean);
  for (let i = 1; await exists(candidate); i++) candidate = path.join(dir, `${stem}-${i}${ext}`);
  return candidate;
}

// Copy a dropped folder wholesale, keeping its structure and skipping junk.
async function copyTree(srcDir, destDir, out, depth = 0) {
  if (depth > 6) return;
  let entries;
  try { entries = await fs.readdir(srcDir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
    const from = path.join(srcDir, e.name);
    if (e.isDirectory()) {
      const sub = await uniqueName(destDir, e.name);
      await fs.mkdir(sub, { recursive: true });
      await copyTree(from, sub, out, depth + 1);
    } else if (e.isFile()) {
      const target = await uniqueName(destDir, e.name);
      await fs.copyFile(from, target);
      const st = await fs.stat(target);
      out.push({ abs: target, bytes: st.size });
    }
  }
}

async function listFiles(dir, depth = 0, acc = []) {
  if (depth > 6) return acc;
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) await listFiles(abs, depth + 1, acc);
    else if (e.isFile()) acc.push(abs);
  }
  return acc;
}

function record(root, abs, bytes, existing) {
  return {
    path: toPosix(path.relative(root, abs)),
    name: path.basename(abs),
    bytes,
    image: isImage(abs),
    graphics: GRAPHICS_READY.has(extOf(abs)),
    ...(existing ? { existing: true } : {}),
  };
}

// Copy `sources` (absolute paths, files or folders) into root/destRel.
// Returns one record per file that ended up in the project.
async function importFiles(root, destRel, sources) {
  root = path.resolve(root);
  const destAbs = safeJoin(root, destRel);
  await fs.mkdir(destAbs, { recursive: true });
  const imported = [];
  const skipped = [];

  for (const source of sources || []) {
    const abs = path.resolve(String(source));
    let st = null;
    try { st = await fs.stat(abs); } catch { st = null; }
    if (!st) { skipped.push({ source: abs, reason: 'not found' }); continue; }

    const inside = abs.startsWith(root + path.sep);

    if (st.isDirectory()) {
      if (inside) {
        // A folder that already lives in the project: reference its files.
        for (const f of await listFiles(abs)) {
          const size = (await fs.stat(f)).size;
          imported.push(record(root, f, size, true));
        }
        continue;
      }
      const dirTarget = await uniqueName(destAbs, path.basename(abs));
      await fs.mkdir(dirTarget, { recursive: true });
      const copied = [];
      await copyTree(abs, dirTarget, copied);
      if (!copied.length) skipped.push({ source: abs, reason: 'empty folder' });
      for (const f of copied) imported.push(record(root, f.abs, f.bytes));
      continue;
    }

    if (!st.isFile()) { skipped.push({ source: abs, reason: 'not a file' }); continue; }

    if (inside) {
      // Already part of the project: point at it instead of duplicating.
      imported.push(record(root, abs, st.size, true));
      continue;
    }
    const target = await uniqueName(destAbs, path.basename(abs));
    await fs.copyFile(abs, target);
    imported.push(record(root, target, st.size));
  }
  return { imported, skipped };
}

// A dropped folder arrives as "figures/plot.png": keep the structure, but drop
// traversal, empty segments and junk directories so an upload can never escape
// the project folder.
function cleanRel(name) {
  const parts = String(name || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..' && !SKIP_DIRS.has(s));
  return parts.join('/');
}

// Write browser uploads (name + Buffer) into root/destRel, with the same
// collision handling as a desktop import. Used by the web host, which cannot
// see the client's filesystem. A name may carry a relative path, so a folder
// dropped on the window keeps its tree.
async function saveUploads(root, destRel, uploads) {
  root = path.resolve(root);
  const destAbs = safeJoin(root, destRel);
  await fs.mkdir(destAbs, { recursive: true });
  const imported = [];
  const skipped = [];
  for (const u of uploads || []) {
    const rel = cleanRel(u && u.name);
    const data = u && u.data;
    if (!rel || !data || !data.length) {
      skipped.push({ name: String((u && u.name) || ''), reason: data && data.length ? 'bad name' : 'empty' });
      continue;
    }
    const dirRel = path.posix.dirname(rel);
    const dir = dirRel === '.' ? destAbs : safeJoin(destAbs, dirRel);
    await fs.mkdir(dir, { recursive: true });
    const target = await uniqueName(dir, path.posix.basename(rel));
    await fs.writeFile(target, data);
    imported.push(record(root, target, data.length));
  }
  return { imported, skipped };
}

// Relative reference from the document that will contain \includegraphics.
// LaTeX resolves image paths against the main file's folder.
function texRef(fromFile, assetRel) {
  const from = (fromFile || '').split('/').slice(0, -1);
  const to = String(assetRel || '').split('/');
  let i = 0;
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
  return [...Array(from.length - i).fill('..'), ...to.slice(i)].join('/');
}

function figureLabel(name) {
  const slug = String(name || 'figure')
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return 'fig:' + (slug || 'figure');
}

module.exports = { IMAGE_EXT, GRAPHICS_READY, isImage, extOf, safeJoin, uniqueName, importFiles, saveUploads, cleanRel, texRef, figureLabel, toPosix };
