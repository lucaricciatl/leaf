'use strict';
/*
 * Plain-node checks for electron/texbuild.js — no Electron, no display needed.
 * Covers the two things that turn a working paper into "the compile failed and
 * the error names a file I never wrote": LaTeX sidecars left in the project root
 * (read instead of the ones the build writes) and bytes TeX cannot read.
 */
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const tex = require('../electron/texbuild');

let pass = 0;
const check = (name, cond, extra) => {
  if (!cond) { console.error('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); process.exitCode = 1; }
  else { pass++; console.log('PASS', name); }
};

const mk = async (root, rel, data) => {
  const abs = path.join(root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, data);
  return abs;
};

(async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'leaf-texbuild-'));

  // ---------------------------------------------------------------- logParse --
  // The exact line that started this: pdflatex could not read its own aux, and
  // the problem list has to explain that instead of pointing at a generated file.
  const auxLog = [
    'This is pdfTeX, Version 3.141592653',
    '(./main.tex',
    'LaTeX2e <2024-06-01>',
    './.leaf-build/main.aux:1: Text line contains an invalid character.',
    'l.1 \\relax ',
    ')',
  ].join('\n');
  const p1 = tex.logParse(auxLog, '/proj', 'main.tex');
  const auxProblem = p1.find((p) => /generated file/i.test(p.message || ''));
  check('an aux read failure becomes one problem', p1.length === 1, p1);
  check('it points at the document, not the aux', auxProblem && auxProblem.file === 'main.tex' && auxProblem.line === 0, auxProblem);
  check('it names the file that failed', auxProblem && auxProblem.generated === '.leaf-build/main.aux', auxProblem);
  check('it keeps the engine message', auxProblem && /invalid character/i.test(auxProblem.message), auxProblem);
  check('it says what to do', auxProblem && /compile again/i.test(auxProblem.message), auxProblem);

  // Ordinary problems must still come through untouched.
  const normal = tex.logParse([
    './sections/01-introduction.tex:42: Undefined control sequence.',
    'LaTeX Warning: Reference `fig:1\' on page 2 undefined on input line 88.',
    './main.toc:7: Something broke in the table of contents.',
  ].join('\n'), '/proj', 'main.tex');
  check('a tex error keeps its file and line',
    normal.some((p) => p.severity === 'error' && p.file === 'sections/01-introduction.tex' && p.line === 42), normal);
  check('a warning stays a warning',
    normal.some((p) => p.severity === 'warning' && p.line === 88), normal);
  check('a .toc failure is explained, not dumped',
    normal.some((p) => p.file === 'main.tex' && /generated/i.test(p.message)), normal);

  // ------------------------------------------------------------------ sweep --
  const job = 'main';
  const proj = path.join(tmp, 'paper');
  await fs.mkdir(proj, { recursive: true });
  const stale = ['main.aux', 'main.bcf', 'main.bbl', 'main.blg', 'main.out', 'main.fdb_latexmk', 'main.synctex.gz', 'main.run.xml'];
  for (const f of stale) await mk(proj, f, 'stale\n');
  await mk(proj, 'main.pdf', 'exported');
  await mk(proj, 'other.aux', 'other job');
  await mk(proj, 'sections/main.aux', 'inside a folder');
  await mk(proj, 'main.tex', '\\documentclass{article}\n');

  const out = await tex.sweepRootArtifacts(proj, job, proj);
  const left = await fs.readdir(proj);
  const parked = await fs.readdir(path.join(proj, 'stale'));
  check('every stale sidecar leaves the project root',
    stale.every((f) => !left.includes(f) && parked.includes(f)), { left, parked });
  check('the export is not touched', left.includes('main.pdf'));
  check("another root document's sidecars stay", left.includes('other.aux'));
  check('a same-named file inside a folder stays', left.includes('sections'));
  check('the document itself stays', left.includes('main.tex'));
  check('the sweep reports what it moved', out.length === stale.length, out);

  // A second sweep with nothing left to move is a no-op.
  const again = await tex.sweepRootArtifacts(proj, job, proj);
  check('a clean root sweeps nothing', again.length === 0, again);

  // ------------------------------------------------------------------- bytes --
  const clean = path.join(tmp, 'clean');
  await mk(clean, 'main.tex', '\\documentclass{article}\n\\begin{document}\nx\n\\end{document}\n');
  check('a clean project has no byte findings', (await tex.scanSourceBytes(clean, 'main.tex')).length === 0);

  const dash = path.join(tmp, 'dash');
  await mk(dash, 'main.tex', '\\documentclass{article}\n\\begin{document}\nn = 1\u20134\n\\end{document}\n');
  check('a UTF-8 en dash is fine', (await tex.scanSourceBytes(dash, 'main.tex')).length === 0);

  const nul = path.join(tmp, 'nul');
  await mk(nul, 'main.tex', '\\documentclass{article}\n\\begin{document}\n');
  await mk(nul, 'sections/ch1.tex', 'line one\nline two\n\nline four\u0000tail\n');
  const nulFindings = await tex.scanSourceBytes(nul, 'main.tex');
  check('a NUL byte is found', nulFindings.length === 1, nulFindings);
  check('it names the file that holds it', nulFindings[0] && nulFindings[0].file === 'sections/ch1.tex', nulFindings[0]);
  check('it names the line', nulFindings[0] && nulFindings[0].line === 4, nulFindings[0]);
  check('it explains the damage', nulFindings[0] && /damaged/i.test(nulFindings[0].message), nulFindings[0]);

  const del = path.join(tmp, 'del');
  await mk(del, 'main.tex', 'ok\n\u007f\n');
  check('a DEL byte is found', (await tex.scanSourceBytes(del, 'main.tex')).length === 1);

  const latin = path.join(tmp, 'latin');
  await mk(latin, 'main.tex', '\\documentclass{article}\n\\usepackage[latin1]{inputenc}\n\\begin{document}\nR\u00e9sum\u00e9\n\\end{document}\n');
  const latinBytes = Buffer.from([0x52, 0xe9, 0x73, 0x75, 0x6d, 0xe9, 0x0a]);
  await mk(latin, 'refs.bib', latinBytes);
  check('a latin1 document may keep its high bytes', (await tex.scanSourceBytes(latin, 'main.tex')).length === 0);

  const mojibake = path.join(tmp, 'mojibake');
  await mk(mojibake, 'main.tex', '\\documentclass{article}\n\\begin{document}\n');
  await mk(mojibake, 'sections/ch1.tex', Buffer.from([0x6e, 0x20, 0x3d, 0x20, 0x31, 0x96, 0x34, 0x0a]));
  const odd = await tex.scanSourceBytes(mojibake, 'main.tex');
  check('a lone 0x96 is reported as non-UTF-8', odd.length === 1 && /not valid UTF-8/i.test(odd[0].message), odd);
  check('and it points at the byte offset line', odd[0] && odd[0].line === 1, odd[0]);

  check('build output is recognised', tex.isBuildArtifact('.leaf-build/main.aux') && tex.isBuildArtifact('main.bbl'));
  check('a source file is not build output', !tex.isBuildArtifact('sections/ch1.tex'));

  await fs.rm(tmp, { recursive: true, force: true });
  console.log(`\n${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
