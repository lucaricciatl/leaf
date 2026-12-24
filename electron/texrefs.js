'use strict';

// Renaming a .tex file leaves pointers behind that still name the old file:
//
//   % !TEX root = main.tex        a compiler instruction, typically in every child
//   \input{main} \include{main}   structural references from other documents
//
// Both are rewritten here. Each pointer is resolved relative to the file that
// carries it, and a magic root is also accepted when it was written relative to
// the project root (both conventions are common). The rewrite is idempotent: a
// second pass over an already-updated file changes nothing.

const fs = require('node:fs/promises');
const path = require('node:path');

const INCLUDE_RE = /\\(input|include|subfile|subfileinclude)(\*?[ \t]*\{)([^}]*)(\})/g;
const MAGIC_RE = /^([ \t]*%[ \t]*!TEX[ \t]+root[ \t]*=[ \t]*)([^\r\n]*?)[ \t]*$/gim;
// \includegraphics[width=\linewidth]{figures/plot} — no extension is the common
// case, so the comparison drops it. Moving a figure into figures/ used to leave
// the document pointing at the old path.
const GRAPHICS_RE = /\\(includegraphics)(\*?[ \t]*(?:\[[^\]]*\])?[ \t]*\{)([^}]*)(\})/g;

const norm = (p) => path.posix.normalize(String(p).replace(/\\/g, '/')).replace(/^\.\//, '');
const bare = (p) => norm(p).replace(/\.tex$/i, '');
const stripExt = (p) => norm(p).replace(/\.[a-z0-9]+$/i, '');
const hasTex = (p) => /\.tex$/i.test(String(p));
const dirOf = (rel) => {
  const d = path.posix.dirname(norm(rel));
  return d === '.' ? '' : d;
};

function relTo(fromDir, target) {
  const rel = path.posix.relative(fromDir || '.', norm(target));
  return rel === '' ? path.posix.basename(norm(target)) : rel;
}

// Index of the first % that is not escaped, or -1. A commented-out \input is
// not compiled, so it must keep pointing where the author left it.
function commentStart(line) {
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== '%') continue;
    let slashes = 0;
    for (let j = i - 1; j >= 0 && line[j] === '\\'; j--) slashes++;
    if (slashes % 2 === 0) return i;
  }
  return -1;
}

// Rewrite one file's pointers from `fromRel` to `toRel`. Returns the new text
// plus how many references of each kind were touched.
function rewriteTex(content, fileRel, fromRel, toRel) {
  const fileDir = dirOf(fileRel);
  const fromBare = bare(fromRel);
  const fromNoExt = stripExt(fromRel);
  const toTex = hasTex(toRel) ? norm(toRel) : norm(toRel) + '.tex';
  const toBare = bare(toTex);
  let refs = 0;
  let magic = 0;
  let figures = 0;

  const rewriteLine = (line) => {
    const cut = commentStart(line);
    const code = cut < 0 ? line : line.slice(0, cut);
    const rest = cut < 0 ? '' : line.slice(cut);
    if (!code) return line;
    let next = code.replace(INCLUDE_RE, (match, cmd, open, rawRef, close) => {
      const ref = rawRef.trim();
      if (!ref || /[\\{}]/.test(ref)) return match;
      if (bare(path.posix.join(fileDir, ref)) !== fromBare) return match;
      let target = relTo(fileDir, toBare);
      if (ref.startsWith('./') && !target.startsWith('.')) target = './' + target;
      if (hasTex(ref)) target += '.tex';
      refs++;
      return '\\' + cmd + open + target + close;
    });
    next = next.replace(GRAPHICS_RE, (match, cmd, open, rawRef, close) => {
      const ref = rawRef.trim();
      if (!ref || /[\\{}]/.test(ref)) return match;
      // "\includegraphics{plot}" and "{plot.png}" both point at the same file.
      if (stripExt(path.posix.join(fileDir, ref)) !== fromNoExt) return match;
      const target = relTo(fileDir, toRel);
      const keep = /\.[a-z0-9]+$/i.test(ref) ? target : stripExt(target);
      figures++;
      return '\\' + cmd + open + keep + close;
    });
    return next + rest;
  };

  let text = content.split('\n').map(rewriteLine).join('\n');

  text = text.replace(MAGIC_RE, (match, prefix, rawValue) => {
    const value = rawValue.trim().replace(/^["']|["']$/g, '');
    if (!value) return match;
    const rootRelative = bare(value) === fromBare;
    const fileRelative = !rootRelative && bare(path.posix.join(fileDir, value)) === fromBare;
    if (!rootRelative && !fileRelative) return match;
    const target = rootRelative ? toTex : relTo(fileDir, toTex);
    const next = hasTex(value) ? target : bare(target);
    magic++;
    return prefix + next;
  });

  return { text, refs, magic, figures };
}

async function texFilesIn(root, rel = '', depth = 0, acc = []) {
  if (depth > 8) return acc;
  let entries;
  try {
    entries = await fs.readdir(path.posix.join(root, rel), { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const childRel = rel ? path.posix.join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) await texFilesIn(root, childRel, depth + 1, acc);
    else if (entry.isFile() && hasTex(entry.name)) acc.push(childRel);
  }
  return acc;
}

// Rewrite every other .tex file in the project after `fromRel` became `toRel`.
// Returns the files that changed so the renderer can reload the open ones.
async function updateAfterRename(root, fromRel, toRel) {
  const updated = [];
  if (norm(fromRel) === norm(toRel)) return { updated };

  for (const rel of await texFilesIn(root)) {
    if (rel === norm(toRel)) continue;
    let content;
    try {
      content = await fs.readFile(path.posix.join(root, rel), 'utf8');
    } catch {
      continue;
    }
    const result = rewriteTex(content, rel, norm(fromRel), norm(toRel));
    if (!result.refs && !result.magic && !result.figures) continue;
    try {
      await fs.writeFile(path.posix.join(root, rel), result.text, 'utf8');
    } catch {
      continue;
    }
    updated.push({ path: rel, refs: result.refs, magic: result.magic, figures: result.figures });
  }
  return { updated };
}

module.exports = { updateAfterRename, rewriteTex };
