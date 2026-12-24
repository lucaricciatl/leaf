'use strict';
/* Renaming a project means renaming its folder next to where it lives.
   Shared by the desktop IPC handler and the hosted server, so both refuse the
   same names and neither can move a project out of its workspace. */

const fs = require('node:fs/promises');
const fss = require('node:fs');
const path = require('node:path');

// Separators and characters that break a path or a shell on some platform.
const BAD_CHARS = /[\\/:*?"<>|]/;

function cleanProjectName(name) {
  const n = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
  if (!n) throw new Error('the name cannot be empty');
  if (n === '.' || n === '..') throw new Error('that is not a name');
  if (n.startsWith('.')) throw new Error('a project name cannot start with a dot');
  if (BAD_CHARS.test(n)) throw new Error('a project name cannot contain / \\ : * ? " < > |');
  if (n.length > 120) throw new Error('that name is too long');
  return n;
}

// Returns { root, renamed, from }: `root` is where the project is now.
async function renameProjectDir(root, name) {
  const abs = path.resolve(root || '');
  if (!abs || !fss.existsSync(abs)) throw new Error('not found: ' + root);
  if (!fss.statSync(abs).isDirectory()) throw new Error('not a project folder: ' + root);
  const next = cleanProjectName(name);
  const dest = path.join(path.dirname(abs), next);
  if (dest === abs) return { root: abs, renamed: false, from: abs };
  if (fss.existsSync(dest)) throw new Error('“' + next + '” already exists next to this project');
  await fs.rename(abs, dest);
  return { root: dest, renamed: true, from: abs };
}

module.exports = { renameProjectDir, cleanProjectName };
