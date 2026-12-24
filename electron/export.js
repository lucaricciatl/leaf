'use strict';
/* Export a project as a ZIP, or a compiled PDF as a file.
   Shared by the desktop app (save dialog + IPC) and the e2e harness, and mirrored
   by the hosted build's /api/export routes so both behave the same. */

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Build artefacts and VCS metadata are not part of "my project".
const EXCLUDES = ['.leaf-build/*', '.git/*', 'node_modules/*', '.DS_Store'];

// "My Paper" -> "My-Paper.zip": a name that survives every filesystem and browser.
function zipName(root) {
  const base = path.basename(path.resolve(root || '')) || 'project';
  return base.replace(/[^\w.\- ]+/g, '').trim().replace(/\s+/g, '-') + '.zip';
}

function run(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited ${code}${err ? ': ' + err.trim().split('\n').slice(-2).join(' ') : ''}`));
    });
  });
}

// Write everything under `root` (minus EXCLUDES) into `outPath` as a zip whose
// entries are relative to the project root.
async function exportProject(root, outPath) {
  const abs = path.resolve(root || '');
  if (!abs) throw new Error('no project to export');
  await fs.mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
  const args = ['-r', '-X', '-q', path.resolve(outPath), '.', '-x'];
  args.push(...EXCLUDES);
  await run('zip', args, abs);
  return outPath;
}

// Copy the compiled PDF out of the project, keeping its name.
async function exportPdf(root, pdfRel, outPath) {
  const src = path.resolve(root || '', pdfRel || '');
  await fs.mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
  await fs.copyFile(src, path.resolve(outPath));
  return outPath;
}

// Suggested name for the PDF export ("main.pdf" -> "My-Paper.pdf").
function pdfName(root, pdfRel) {
  const base = path.basename(path.resolve(root || '')) || 'document';
  const safe = base.replace(/[^\w.\- ]+/g, '').trim().replace(/\s+/g, '-');
  return safe + '.pdf';
}

module.exports = { exportProject, exportPdf, zipName, pdfName, EXCLUDES };
