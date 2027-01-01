'use strict';
/* TeX toolchain: latexmk compilation, log parsing, SyncTeX lookups. */
const path = require('node:path');
const fs = require('node:fs/promises');
const fss = require('node:fs');
const { spawn } = require('node:child_process');

function texPath() {
  const candidates = ['/Library/TeX/texbin', '/usr/local/bin', '/opt/homebrew/bin'];
  const extra = candidates.filter((p) => fss.existsSync(p));
  return [...extra, process.env.PATH || '/usr/bin:/bin'].join(':');
}
const ENV = () => ({ ...process.env, PATH: texPath() });

function detectEngine(engine, mainFile, root) {
  if (engine && engine !== 'auto') return engine;
  try {
    const head = fss.readFileSync(path.join(root, mainFile), 'utf8').slice(0, 6000);
    const m = head.match(/^%\s*!TEX\s+(?:program|TS-program)\s*=\s*(\w+)/im);
    if (m) {
      const e = m[1].toLowerCase();
      if (e.includes('xelatex')) return 'xelatex';
      if (e.includes('lualatex')) return 'lualatex';
      if (e.includes('latex')) return 'pdflatex';
    }
    if (/\\usepackage(\[[^\]]*\])?\{fontspec\}/.test(head) || /\\setmainfont/.test(head)) return 'xelatex';
  } catch (_) {}
  return 'pdflatex';
}

const IGNORED_WARNINGS = /There were undefined references|Label\(s\) may have changed|Rerun to get/;

function logParse(text, root, mainFile) {
  const problems = [];
  const lines = text.split(/\r?\n/);
  const rel = (p) => {
    if (!p) return mainFile;
    let s = p.replace(/^\.\//, '').trim();
    if (path.isAbsolute(s)) {
      const r = path.relative(root, s);
      if (!r.startsWith('..')) s = r;
    }
    return s;
  };
  for (let i = 0; i < lines.length; i++) {
    const L = lines[i];
    let m = L.match(/^(.+?\.(?:tex|sty|cls|bib|bbl)):(\d+):\s*(.*)$/);
    if (m) {
      const msg = m[3].replace(/\s+$/, '');
      const isWarn = /^(LaTeX Warning|Package .* Warning|Class .* Warning|Font Warning)/.test(msg);
      if (/^(Overfull|Underfull)/.test(msg)) continue;
      problems.push({
        severity: isWarn ? 'warning' : 'error',
        file: rel(m[1]), line: +m[2], message: msg, raw: L,
      });
      continue;
    }
    m = L.match(/^!\s*(.*)$/);
    if (m) {
      let line = 0, file = mainFile;
      for (let j = i + 1; j < Math.min(i + 14, lines.length); j++) {
        const t = lines[j];
        const lm = t.match(/^l\.(\d+)/);
        if (lm) { line = +lm[1]; break; }
        const fm = t.match(/^(.+?\.(?:tex|sty|cls)):(\d+):/);
        if (fm) { file = rel(fm[1]); line = +fm[2]; }
      }
      const msg = m[1].trim();
      if (!/^(LaTeX Warning|Package .* Warning)/.test(msg)) {
        problems.push({ severity: 'error', file, line, message: msg, raw: L });
      }
      continue;
    }
    m = L.match(/^(LaTeX|Package [\w@]+|Class [\w@]+|Font) Warning:\s*(.*)$/);
    if (m) {
      const msg = (m[1] + ' Warning: ' + m[2]).trim();
      if (!IGNORED_WARNINGS.test(msg)) {
        const lm = msg.match(/on input line (\d+)/);
        problems.push({ severity: 'warning', file: mainFile, line: lm ? +lm[1] : 0, message: msg, raw: L });
      }
      continue;
    }
    if (/^! Emergency stop\.?/.test(L)) problems.push({ severity: 'error', file: mainFile, line: 0, message: 'Emergency stop', raw: L });
    if (/^No pages of output/.test(L)) problems.push({ severity: 'error', file: mainFile, line: 0, message: 'No pages of output', raw: L });
  }
  const seen = new Set();
  return problems.filter((p) => {
    const k = `${p.severity}|${p.file}|${p.line}|${p.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).slice(0, 250);
}

let running = null;
const isRunning = () => !!running;

function killRunning() {
  if (!running) return;
  try { process.kill(-running.pid, 'SIGTERM'); } catch (_) {}
  running = null;
}

function pdfPathFor(root, mainFile) {
  return path.join(root, '.leaf-build', path.basename(mainFile).replace(/\.tex$/i, '') + '.pdf');
}

// Every compile starts from an empty build folder. A build is derived data, and
// leaving the previous one in place makes a failed run look current: the stale
// PDF, its log and latexmk's database would still be there while the errors on
// screen belong to a run that never produced a PDF. It also keeps a renamed root
// document from leaving two PDFs in .leaf-build/ for the preview to pick from.
// The cost is a full multi-pass build each time instead of latexmk's incremental
// one; correctness of what the preview shows is worth it.
// `.leaf-build/conflicts/` is not build output — the web host parks copies of
// files a save was about to overwrite there — so it survives the sweep.
const KEEP_IN_BUILD = new Set(['conflicts']);

async function cleanBuildDir(root) {
  const outDir = path.join(root, '.leaf-build');
  killRunning();
  let entries = [];
  try { entries = await fs.readdir(outDir, { withFileTypes: true }); } catch (_) {}
  await Promise.all(entries
    .filter((e) => !KEEP_IN_BUILD.has(e.name))
    .map((e) => fs.rm(path.join(outDir, e.name), { recursive: true, force: true }).catch(() => {})));
  await fs.mkdir(outDir, { recursive: true });
  return outDir;
}

// ---------------------------------------------------------------------------
// TeX cannot open a file whose name contains a run of spaces (kpathsea folds
// "a  b.tex" to "a b.tex") or that starts/ends with a space — a plain
// `\input{...}` fails too, so this is not something quoting can fix. When the
// chosen root document is such a file we compile a byte-identical copy under a
// safe name inside .leaf-build/ and tell latexmk to keep the real stem as the
// job name, so the PDF still lands at pdfPathFor() and nothing on the project
// itself is touched.
const ALIAS_NAME = '_leaf_root.tex';

function texSafeRel(rel) {
  if (/\s{2,}/.test(rel)) return false;
  return !rel.split('/').some((part) => /^\s|\s$/.test(part));
}

async function stageRoot(root, mainFile, outDir) {
  if (texSafeRel(mainFile)) return { target: mainFile, alias: null };
  const aliasAbs = path.join(outDir, ALIAS_NAME);
  await fs.copyFile(path.join(root, mainFile), aliasAbs);
  const aliasRel = path.relative(root, aliasAbs).split(path.sep).join('/');
  return { target: aliasRel, alias: aliasRel };
}

// Files the engine will refuse to open by name, so the error message can name
// them instead of leaving "I can't find file" on screen.
async function unsafeNamedFiles(root, depth = 0, rel = '', acc = []) {
  if (depth > 3) return acc;
  let entries = [];
  try { entries = await fs.readdir(path.join(root, rel), { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const childRel = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) await unsafeNamedFiles(root, depth + 1, childRel, acc);
    else if (/\.(tex|bib|sty|cls)$/i.test(e.name) && !texSafeRel(childRel)) acc.push(childRel);
  }
  return acc;
}

async function runCompile({ root, mainFile, engine }) {
  const outDir = await cleanBuildDir(root);
  const chosen = detectEngine(engine, mainFile, root);
  const flag = chosen === 'xelatex' ? '-xelatex' : chosen === 'lualatex' ? '-lualatex' : '-pdf';
  const pdfAbs = pdfPathFor(root, mainFile);
  const staged = await stageRoot(root, mainFile, outDir);
  let before = 0;
  try { before = fss.statSync(pdfAbs).mtimeMs; } catch (_) {}

  // Pass the root document as a path relative to the project, not just its
  // basename: a root chosen from a subfolder ("alt/paper.tex") has to be found
  // by latexmk. -outdir keeps the PDF flat in .leaf-build/, which is what
  // pdfPathFor() assumes.
  const args = [flag, '-synctex=1', '-interaction=nonstopmode', '-file-line-error', '-f', '-outdir=' + outDir];
  // BibLaTeX documents need biber, and latexmk will not run it on the first pass
  // of a fresh build (no .bcf yet when it plans the run): the first compile then
  // reports "Citation undefined / Please (re)run Biber" and prints an empty
  // bibliography. $bibtex_use = 2 makes it run biber within that same invocation.
  args.push('-e', '$bibtex_use = 2;');
  if (staged.alias) {
    // keep the PDF named after the real document even though the input is the safe copy
    const job = path.basename(mainFile).replace(/\.tex$/i, '');
    args.push('-jobname=' + job);
    // latexmk 4.86 refuses to re-run when its database remembers a failed
    // invocation ("gave an error in previous invocation"), which is exactly the
    // state left behind by the earlier attempts on this document; drop the cache
    // so the staged copy is really built.
    for (const ext of ['.fdb_latexmk', '.fls']) {
      try { await fs.unlink(path.join(outDir, job + ext)); } catch (_) {}
    }
  }
  args.push(staged.target);
  const started = Date.now();
  const job = path.basename(mainFile).replace(/\.tex$/i, '');

  const attempt = () => new Promise((resolve) => {
    let out = '';
    const child = spawn('latexmk', args, { cwd: root, env: ENV(), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    running = child;
    const append = (d) => { out += d.toString(); if (out.length > 900000) out = out.slice(-600000); };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGTERM'); } catch (_) {} }, 120000);
    child.on('error', (err) => { clearTimeout(timer); running = null; resolve({ err }); });
    child.on('close', (code) => { clearTimeout(timer); running = null; resolve({ code, out }); });
  });

  const notFound = (err) => ({
    ok: false, log: String(err), engine: chosen, durationMs: Date.now() - started, alias: staged.alias,
    problems: [{ severity: 'error', file: mainFile, line: 0, message: 'latexmk not found: ' + err.message }],
  });

  let res = await attempt();
  if (res.err) return notFound(res.err);

  // latexmk remembers a failed run in .leaf-build/<job>.fdb_latexmk and then
  // refuses to build again until the sources change ("Nothing to do ... gave an
  // error in previous invocation"). Compiling again with nothing edited would
  // report that instead of the line that broke, so drop the cache and really
  // run the engine once more.
  if (res.code !== 0 && /gave an error in previous invocation/i.test(res.out)) {
    for (const ext of ['.fdb_latexmk', '.fls']) {
      try { await fs.unlink(path.join(outDir, job + ext)); } catch (_) {}
    }
    res = await attempt();
    if (res.err) return notFound(res.err);
  }

  {
    const { code, out } = res;
    let pdfExists = false, mtime = 0;
    try { const st = fss.statSync(pdfAbs); pdfExists = true; mtime = st.mtimeMs; } catch (_) {}
    // Read problems from the LAST engine pass, not from latexmk's whole output:
    // a biblatex build only resolves its citations after biber has run, and the
    // earlier passes' "Citation undefined / Please (re)run Biber" warnings would
    // otherwise be reported for a build that finished clean.
    let passLog = '';
    try { passLog = await fs.readFile(path.join(outDir, job + '.log'), 'utf8'); } catch (_) {}
    const problems = logParse(passLog.length > 200 ? passLog : out, root, mainFile);
    if (staged.alias) {
      // errors are reported against the staged copy; point them at the real file
      for (const p of problems) {
        if (p.file && p.file.replace(/^\.\//, '') === staged.alias) p.file = mainFile;
      }
    }
    if (problems.some((p) => /I can't find file/i.test(p.message || p.raw || ''))) {
      const unsafe = await unsafeNamedFiles(root);
      if (unsafe.length) {
        problems.push({
          severity: 'error', file: unsafe[0], line: 0,
          message: `TeX cannot open “${path.basename(unsafe[0])}”: its name has repeated or edge spaces. Rename it to a name TeX can open.`,
        });
      }
    }
    if (code !== 0 && !problems.length) {
      // never leave a failed build with an empty problem list
      const tail = out.split(/\r?\n/).filter((l) => l.trim()).slice(-4).join(' · ');
      problems.push({
        severity: 'error', file: mainFile, line: 0,
        message: `latexmk exited with code ${code}` + (tail ? ': ' + tail.slice(0, 400) : ''),
      });
    }
    const errCount = problems.filter((p) => p.severity === 'error').length;
    const fresh = pdfExists && mtime > before;
    return {
      ok: code === 0 && pdfExists,
      code,
      engine: chosen,
      log: out,
      problems,
      alias: staged.alias,
      pdfRel: pdfExists ? path.relative(root, pdfAbs) : null,
      fresh,
      pdfMtime: mtime,
      durationMs: Date.now() - started,
      errorSummary: errCount ? `${errCount} error${errCount > 1 ? 's' : ''}` : '',
    };
  }
}

function run(cmd, args, cwd) {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { cwd, env: ENV() });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    c.on('error', () => resolve({ out: '', code: -1 }));
    c.on('close', (code) => resolve({ out, code }));
  });
}

async function synctexForward({ root, pdfRel, fileRel, line, column }) {
  const pdf = path.join(root, pdfRel);
  const src = path.join(root, fileRel);
  const { out } = await run('synctex', ['view', '-i', `${Math.round(line)}:${Math.round(column || 0)}:${src}`, '-o', pdf], root);
  const rec = {};
  for (const raw of out.split(/\r?\n/)) {
    const idx = raw.indexOf(':');
    if (idx < 0) continue;
    const k = raw.slice(0, idx), v = raw.slice(idx + 1);
    if (['Page', 'x', 'y', 'h', 'v', 'W', 'H'].includes(k) && rec[k] === undefined) {
      const n = parseFloat(v);
      if (!Number.isNaN(n)) rec[k] = n;
    }
  }
  if (rec.Page === undefined) return null;
  return { page: rec.Page, x: rec.x, y: rec.y, W: rec.W, H: rec.H };
}

async function synctexInverse({ root, pdfRel, page, x, y }) {
  const pdf = path.join(root, pdfRel);
  const { out } = await run('synctex', ['edit', '-o', `${Math.round(page)}:${x.toFixed(3)}:${y.toFixed(3)}:${pdf}`], root);
  let Input = null, Line = 0, Column = 0;
  for (const raw of out.split(/\r?\n/)) {
    const m1 = raw.match(/^Input:(.+)$/); if (m1) Input = m1[1].trim();
    const m2 = raw.match(/^Line:(\d+)/); if (m2) Line = +m2[1];
    const m3 = raw.match(/^Column:(-?\d+)/); if (m3) Column = +m3[1];
  }
  if (!Input) return null;
  let rel = path.normalize(Input).replace(/^\.\//, '');
  if (path.isAbsolute(Input)) {
    const candidates = [path.relative(root, Input)];
    try {
      candidates.push(path.relative(fss.realpathSync(root), fss.realpathSync(Input)));
    } catch (_) {}
    const inside = candidates.find((c) => c && !c.startsWith('..') && !path.isAbsolute(c));
    rel = inside || path.basename(Input);
  }
  return { file: rel, line: Line, column: Math.max(0, Column) };
}

module.exports = {
  ENV, texPath, detectEngine, logParse, runCompile, killRunning, isRunning,
  pdfPathFor, synctexForward, synctexInverse,
};
