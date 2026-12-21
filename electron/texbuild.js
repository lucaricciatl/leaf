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

async function runCompile({ root, mainFile, engine }) {
  const outDir = path.join(root, '.leaf-build');
  await fs.mkdir(outDir, { recursive: true });
  const chosen = detectEngine(engine, mainFile, root);
  const flag = chosen === 'xelatex' ? '-xelatex' : chosen === 'lualatex' ? '-lualatex' : '-pdf';
  const pdfAbs = pdfPathFor(root, mainFile);
  let before = 0;
  try { before = fss.statSync(pdfAbs).mtimeMs; } catch (_) {}

  // Pass the root document as a path relative to the project, not just its
  // basename: a root chosen from a subfolder ("alt/paper.tex") has to be found
  // by latexmk. -outdir keeps the PDF flat in .leaf-build/, which is what
  // pdfPathFor() assumes.
  const args = [flag, '-synctex=1', '-interaction=nonstopmode', '-file-line-error', '-f', '-outdir=' + outDir, mainFile];
  const started = Date.now();

  return await new Promise((resolve) => {
    let out = '';
    const child = spawn('latexmk', args, { cwd: root, env: ENV(), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    running = child;
    const append = (d) => { out += d.toString(); if (out.length > 900000) out = out.slice(-600000); };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGTERM'); } catch (_) {} }, 120000);

    child.on('error', (err) => {
      clearTimeout(timer);
      running = null;
      resolve({
        ok: false, log: String(err), engine: chosen, durationMs: Date.now() - started,
        problems: [{ severity: 'error', file: mainFile, line: 0, message: 'latexmk not found: ' + err.message }],
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      running = null;
      let pdfExists = false, mtime = 0;
      try { const st = fss.statSync(pdfAbs); pdfExists = true; mtime = st.mtimeMs; } catch (_) {}
      const problems = logParse(out, root, mainFile);
      const errCount = problems.filter((p) => p.severity === 'error').length;
      const fresh = pdfExists && mtime > before;
      resolve({
        ok: code === 0 && pdfExists,
        code,
        engine: chosen,
        log: out,
        problems,
        pdfRel: pdfExists ? path.relative(root, pdfAbs) : null,
        fresh,
        pdfMtime: mtime,
        durationMs: Date.now() - started,
        errorSummary: errCount ? `${errCount} error${errCount > 1 ? 's' : ''}` : '',
      });
    });
  });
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
