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

// Files the engine writes, never files the user wrote. An error reported inside
// one of these is a consequence, not a diagnosis: it has no line in the editor to
// mark and nothing the user can edit. It must still reach the problem list, or a
// build fails with "latexmk exited with code 12" and no explanation anywhere.
const ARTIFACT_EXTS = [
  '.aux', '.bbl', '.bcf', '.blg', '.brf', '.dvi', '.fdb_latexmk', '.fls',
  '.glg', '.glo', '.gls', '.idx', '.ilg', '.ind', '.lof', '.log', '.lot',
  '.nav', '.out', '.run.xml', '.snm', '.synctex.gz', '.toc', '.vrb', '.xdv',
];

function isBuildArtifact(rel) {
  if (!rel) return false;
  const s = rel.replace(/\\/g, '/').toLowerCase();
  if (s.startsWith('.leaf-build/') || s.includes('/.leaf-build/')) return true;
  return ARTIFACT_EXTS.some((x) => s.endsWith(x));
}

function logParse(text, root, mainFile) {
  const problems = [];
  const lines = text.split(/\r?\n/);
  const rel = (p) => {
    if (!p) return mainFile;
    let s = p.replace(/^\(+/, '').replace(/^\.\//, '').trim();
    if (path.isAbsolute(s)) {
      const r = path.relative(root, s);
      if (!r.startsWith('..')) s = r;
    }
    return s;
  };
  for (let i = 0; i < lines.length; i++) {
    const L = lines[i];
    // Any extension, not just the ones the user edits: pdflatex reports trouble
    // inside main.aux / main.toc / main.bbl as `file:line: message` too, and a
    // parse that only knows tex|sty|cls|bib|bbl drops those silently.
    let m = L.match(/^(.+?\.[A-Za-z][A-Za-z0-9]{0,10}):(\d+):\s*(.*)$/);
    if (m) {
      const msg = m[3].replace(/\s+$/, '');
      const isWarn = /^(LaTeX Warning|Package .* Warning|Class .* Warning|Font Warning)/.test(msg);
      if (/^(Overfull|Underfull)/.test(msg)) continue;
      const file = rel(m[1]);
      if (!isWarn && isBuildArtifact(file)) {
        // TeX choked on a file it generated itself: the build folder is recreated
        // from scratch on every compile and stale copies in the project root are
        // parked before it starts, so the bytes on disk are half-written or
        // corrupt. Point at the document, because that is what a recompile fixes.
        problems.push({
          severity: 'error', file: mainFile, line: 0, raw: L, generated: file,
          message: `The compile could not read its own generated file ${file}: ${msg.trim()}. `
            + 'Leaf builds into a fresh .leaf-build/ and clears stale copies from the project '
            + 'root before every run, so this file was written half-way or damaged on disk. '
            + 'Compile again — if it comes back, the file named in the log is damaged too.',
        });
        continue;
      }
      problems.push({
        severity: isWarn ? 'warning' : 'error',
        file, line: +m[2], message: msg, raw: L,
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
// files a save was about to overwrite there — so it survives the sweep. `stale`
// holds copies of the sidecar files the sweep below moves out of the project
// root; it is kept for the same reason (it is evidence, not build output).
const KEEP_IN_BUILD = new Set(['conflicts', 'stale']);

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

// TeX resolves `main.aux`, `main.bcf`, `main.bbl` … against the project root as
// well as against -output-directory, so a copy left beside the document is read
// *instead of* the one the run just wrote. That copy is always older than the
// sources, and often from a different toolchain: on a biblatex paper it makes
// latexmk pick `bibtex main.aux` over biber, bibtex finds no \citation in it,
// and the compile fails (exit 12) with a PDF already on screen; and if that old
// file carries a byte TeX cannot read, the error names .leaf-build/main.aux:1 —
// a file the user never wrote and cannot fix. All of these are regenerable build
// output, so Leaf parks any copy found in the project root under
// .leaf-build/stale/ before the run. `<job>.pdf` is deliberately not touched:
// that one can be something the user exported.
async function sweepRootArtifacts(root, job, outDir) {
  const swept = [];
  let entries = [];
  try { entries = await fs.readdir(root, { withFileTypes: true }); } catch (_) { return swept; }
  const stem = String(job).toLowerCase();
  for (const e of entries) {
    if (!e.isFile()) continue;
    const lower = e.name.toLowerCase();
    const ext = ARTIFACT_EXTS.find((x) => lower.endsWith(x));
    if (!ext) continue;
    if (lower.slice(0, lower.length - ext.length) !== stem) continue;
    const from = path.join(root, e.name);
    try {
      const dest = path.join(outDir, 'stale');
      await fs.mkdir(dest, { recursive: true });
      await fs.rename(from, path.join(dest, e.name));
      swept.push(e.name);
    } catch (_) {
      // a different filesystem or a file the rename cannot take: removing it is
      // equivalent, the build regenerates it
      try { await fs.unlink(from); swept.push(e.name); } catch (_) {}
    }
  }
  return swept;
}

// ---------------------------------------------------------------------------
// Bytes TeX cannot read. A NUL or a DEL byte (what a half-finished save, a
// crashed copy, or a "binary" file dropped into the project leaves behind) is not
// something pdflatex can report usefully: it fails at whichever line it happens
// to read, which for a damaged .aux is a generated file at line 1 and for a
// section is a "Missing $ inserted" three pages later. The same holds for text
// pasted in a legacy encoding: `–` as a lone 0x96 byte is not UTF-8, and the
// engine reports it as an invalid character somewhere far from the paste.
// Scanning the sources first turns all of that into one problem with the real
// file, the real line, and the fix.
const BAD_CTRL = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 11, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 127]);
const SOURCE_EXT = /\.(tex|bib|cls|sty|bbl)$/i;

const lineAt = (buf, off) => {
  let n = 1;
  for (let i = 0; i < off && i < buf.length; i++) if (buf[i] === 10) n++;
  return n;
};

async function scanSourceBytes(root, mainFile) {
  const findings = [];
  // A document that asks for a single-byte encoding is allowed to contain high
  // bytes; UTF-8 validation would then be a false alarm on every accented name.
  let legacyEncoding = false;
  try {
    const head = await fs.readFile(path.join(root, mainFile), 'utf8');
    legacyEncoding = /\\usepackage\s*\[[^\]]*(latin1|ansinew|applemac|cp125\d)[^\]]*\]\s*\{inputenc\}/i.test(head);
  } catch (_) {}

  const walk = async (rel, depth) => {
    if (depth > 3) return;
    let entries = [];
    try { entries = await fs.readdir(path.join(root, rel), { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const childRel = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) { await walk(childRel, depth + 1); continue; }
      if (!SOURCE_EXT.test(e.name)) continue;
      const buf = await fs.readFile(path.join(root, childRel)).catch(() => null);
      if (!buf || !buf.length) continue;
      for (let i = 0; i < buf.length; i++) {
        if (!BAD_CTRL.has(buf[i])) continue;
        const line = lineAt(buf, i);
        const hex = buf[i].toString(16).padStart(2, '0');
        findings.push({
          severity: 'error', file: childRel, line,
          message: `Invalid character 0x${hex} (${buf[i] === 0 ? 'NUL' : 'control byte'}) at byte ${i} of line ${line}. `
            + 'TeX cannot read this file, and the file is damaged rather than mistyped: a save that was '
            + 'interrupted, a copy that was cancelled, or a binary file saved with a .tex name. '
            + 'Open the line and delete the character (or re-save the file from its original source).',
        });
        break; // one finding per file is enough to act on
      }
      if (legacyEncoding) continue;
      let utf8ok = true;
      try { new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch (_) { utf8ok = false; }
      if (utf8ok) continue;
      // locate the first byte that breaks the UTF-8 sequence
      let bad = -1;
      for (let i = 0; i < buf.length; i++) {
        const b = buf[i];
        if (b < 0x80) continue;
        const need = b >= 0xf0 ? 3 : b >= 0xe0 ? 2 : b >= 0xc0 ? 1 : -1;
        if (need < 0) { bad = i; break; }
        let ok = true;
        for (let k = 1; k <= need; k++) {
          if (i + k >= buf.length || (buf[i + k] & 0xc0) !== 0x80) { ok = false; break; }
        }
        if (!ok) { bad = i; break; }
        i += need;
      }
      if (bad < 0) continue;
      const line = lineAt(buf, bad);
      findings.push({
        severity: 'error', file: childRel, line,
        message: `Byte 0x${buf[bad].toString(16).padStart(2, '0')} at line ${line} is not valid UTF-8. `
          + 'The text was pasted, imported or converted in another encoding, and pdflatex reports it as an '
          + 'invalid character wherever it happens to read it. Re-type or re-save this line as UTF-8.',
      });
    }
  };
  await walk('', 0);
  return findings;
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
  const job = path.basename(mainFile).replace(/\.tex$/i, '');
  // Both of these run before the engine: sidecars in the project root would be
  // read by the build instead of the ones it writes, and a source file holding a
  // byte TeX cannot read fails wherever the engine trips over it.
  const swept = await sweepRootArtifacts(root, job, outDir);
  const byteFindings = await scanSourceBytes(root, mainFile);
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

  const parsePass = async ({ code, out }) => {
    let passLog = '';
    try { passLog = await fs.readFile(path.join(outDir, job + '.log'), 'utf8'); } catch (_) {}
    return logParse(passLog.length > 200 ? passLog : out, root, mainFile);
  };

  // A failure that points inside the build directory is a failure of the engine's
  // own output, not of the document: the folder was emptied before this run, so a
  // file it cannot read was written half-way (a killed or overlapping compile) or
  // damaged on disk. One clean second run settles it, and if the error survives
  // that, the message from logParse() already says so.
  if (res.code !== 0 && (await parsePass(res)).some((p) => p.generated)) {
    res = await attempt();
    if (res.err) return notFound(res.err);
  }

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
    const problems = await parsePass(res);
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
    // Bytes pdflatex cannot read, found by scanning the sources instead of waiting
    // for the engine to trip over them. An error while the build is failing, a
    // warning when it succeeded anyway: the byte is real either way, but a
    // successful PDF should not be red.
    const byteSlots = new Set(byteFindings.map((f) => `${f.file}|${f.line}`));
    for (const f of byteFindings) {
      problems.push({ ...f, severity: code === 0 ? 'warning' : 'error' });
    }
    // …and while it is there, the engine's own one-liner about the same byte is
    // redundant: it names the line but not the cause, so the scan's version is the
    // one worth reading.
    const trimmed = problems.filter((p) => !(
      !p.generated && byteSlots.has(`${p.file}|${p.line}`)
      && /invalid character|invalid UTF-8|Unicode character/i.test(p.message || '')
      && !/^\s*Invalid character 0x/i.test(p.message || '')
    ));
    problems.length = 0;
    problems.push(...trimmed);
    if (code !== 0 && !problems.some((p) => p.severity === 'error')) {
      // biber and bibtex report through their own log, and "See file main.blg" is
      // not something a user should have to open. bibtex writes it beside the
      // document, biber into the build directory.
      let blg = '';
      for (const cand of [path.join(outDir, job + '.blg'), path.join(root, job + '.blg')]) {
        blg = await fs.readFile(cand, 'utf8').catch(() => '');
        if (blg) break;
      }
      const hits = blg.split(/\r?\n/)
        .filter((l) => /^\s*(ERROR|FATAL)\b/i.test(l) || /^I (couldn't|could not)\b/i.test(l))
        .slice(0, 3).map((l) => l.trim());
      problems.push({
        severity: 'error', file: mainFile, line: 0,
        message: hits.length
          ? 'Bibliography failed: ' + hits.join(' · ')
          : `latexmk exited with code ${code}` + (() => {
            const tail = out.split(/\r?\n/).filter((l) => l.trim()).slice(-4).join(' · ');
            return tail ? ': ' + tail.slice(0, 400) : '';
          })(),
      });
    }
    const seen = new Set();
    const unique = problems.filter((p) => {
      const k = `${p.severity}|${p.file}|${p.line}|${p.message}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).slice(0, 250);
    const errCount = unique.filter((p) => p.severity === 'error').length;
    const fresh = pdfExists && mtime > before;
    return {
      ok: code === 0 && pdfExists,
      code,
      engine: chosen,
      log: out,
      problems: unique,
      alias: staged.alias,
      swept,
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
  isBuildArtifact, sweepRootArtifacts, scanSourceBytes,
};
