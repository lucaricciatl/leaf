'use strict';
/* Leaf — project assets: importing images and files into a project folder. */
const path = require('node:path');
const fs = require('node:fs/promises');

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'tif', 'tiff', 'svg', 'pdf', 'eps']);
// Formats TeX cannot read directly; useful to warn about but still importable.
const GRAPHICS_READY = new Set(['png', 'jpg', 'jpeg', 'pdf', 'eps', 'svg']);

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

// Copy `sources` (absolute paths) into root/destRel. Returns one record per file
// that ended up in the project, with project-relative paths.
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
    if (!st || !st.isFile()) { skipped.push({ source: abs, reason: 'not a file' }); continue; }
    if (abs.startsWith(root + path.sep)) {
      // Already part of the project: point at it instead of duplicating.
      const rel = toPosix(path.relative(root, abs));
      imported.push({ path: rel, name: path.basename(abs), bytes: st.size, image: isImage(abs), existing: true });
      continue;
    }
    const target = await uniqueName(destAbs, path.basename(abs));
    await fs.copyFile(abs, target);
    const rel = toPosix(path.relative(root, target));
    imported.push({
      path: rel,
      name: path.basename(target),
      bytes: st.size,
      image: isImage(target),
      graphics: GRAPHICS_READY.has(extOf(target)),
    });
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

module.exports = { IMAGE_EXT, GRAPHICS_READY, isImage, extOf, safeJoin, uniqueName, importFiles, texRef, figureLabel, toPosix };
