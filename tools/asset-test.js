'use strict';
/* Plain-node checks for electron/assets.js (no Electron, no display needed). */
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const assets = require('../electron/assets');

let pass = 0;
const check = (name, cond, extra) => {
  if (!cond) { console.error('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); process.exitCode = 1; }
  else { pass++; console.log('PASS', name); }
};

(async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'leaf-assets-'));
  const project = path.join(tmp, 'paper');
  const drop = path.join(tmp, 'drop');
  await fs.mkdir(project, { recursive: true });
  await fs.mkdir(drop, { recursive: true });
  const src = path.join(drop, 'chart.png');
  await fs.writeFile(src, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
  const bib = path.join(drop, 'refs.bib');
  await fs.writeFile(bib, '@article{a,title={T}}\n');
  const inside = path.join(project, 'existing.png');
  await fs.writeFile(inside, Buffer.from([1, 2, 3]));

  // --- import into a new folder, dedupe on repeat
  const a = await assets.importFiles(project, 'assets', [src, bib, path.join(tmp, 'missing.png')]);
  check('imports the files it was given', a.imported.length === 2, a);
  check('skips missing paths', a.skipped.length === 1, a.skipped);
  check('reports project-relative paths', a.imported[0].path === 'assets/chart.png', a.imported[0]);
  check('marks images', a.imported[0].image === true && a.imported[1].image === false, a.imported);
  const wrote = await fs.readFile(path.join(project, 'assets', 'chart.png'));
  check('copies bytes intact', wrote.length === 8 && wrote[0] === 0x89);

  const b = await assets.importFiles(project, 'assets', [src]);
  check('never overwrites — second copy gets a suffix', b.imported[0].path === 'assets/chart-1.png', b.imported[0].path);

  // --- a file already inside the project is referenced, not duplicated
  const c = await assets.importFiles(project, '', [inside]);
  check('existing project file is not duplicated', c.imported[0].existing === true && c.imported[0].path === 'existing.png', c.imported[0]);

  // --- dropped folders keep their structure and skip junk
  const folder = path.join(drop, 'figures');
  await fs.mkdir(path.join(folder, 'sub'), { recursive: true });
  await fs.mkdir(path.join(folder, '.git'), { recursive: true });
  await fs.writeFile(path.join(folder, 'one.png'), Buffer.from([9, 9]));
  await fs.writeFile(path.join(folder, 'sub', 'two.png'), Buffer.from([8]));
  await fs.writeFile(path.join(folder, '.git', 'HEAD'), 'ref: x\n');
  const f1 = await assets.importFiles(project, 'assets', [folder]);
  check('folder import keeps its structure',
    f1.imported.map((f) => f.path).sort().join(',') === 'assets/figures/one.png,assets/figures/sub/two.png',
    f1.imported.map((f) => f.path));
  check('folder import skips dot-directories', !f1.imported.some((f) => f.path.includes('.git')), f1.imported);
  const f2 = await assets.importFiles(project, 'assets', [folder]);
  check('dropping the same folder twice does not overwrite', f2.imported.some((f) => f.path.startsWith('assets/figures-1/')), f2.imported.map((f) => f.path));

  // --- empty folders are reported, not silently ignored
  const empty = path.join(drop, 'empty');
  await fs.mkdir(empty);
  const f3 = await assets.importFiles(project, 'assets', [empty]);
  check('empty folders are reported as skipped', f3.imported.length === 0 && f3.skipped.length === 1, f3.skipped);

  // --- browser uploads go through the shared, collision-safe writer
  const upload = await assets.saveUploads(project, 'assets', [{ name: 'up.png', data: Buffer.from([1, 2, 3]) }]);
  check('saveUploads writes bytes and reports the project path', upload.imported.length === 1 && upload.imported[0].path === 'assets/up.png', upload.imported);
  const again = await assets.saveUploads(project, 'assets', [{ name: 'up.png', data: Buffer.from([4]) }]);
  check('saveUploads never overwrites', again.imported[0].path === 'assets/up-1.png', again.imported[0].path);
  const sanitized = await assets.saveUploads(project, 'assets', [{ name: '../../evil.png', data: Buffer.from([5]) }]);
  check('saveUploads strips directory components from names', sanitized.imported[0].path === 'assets/evil.png', sanitized.imported[0].path);
  const emptyUp = await assets.saveUploads(project, 'assets', [{ name: 'zero.png', data: Buffer.alloc(0) }]);
  check('saveUploads skips empty uploads', emptyUp.imported.length === 0 && emptyUp.skipped.length === 1, emptyUp.skipped);

  // --- path traversal is refused
  let escaped = false;
  try { await assets.importFiles(project, '../outside', [src]); } catch (_) { escaped = true; }
  check('refuses to write outside the project', escaped === true);

  // --- LaTeX references
  check('texRef for a root document', assets.texRef('main.tex', 'assets/chart.png') === 'assets/chart.png', assets.texRef('main.tex', 'assets/chart.png'));
  check('texRef for a nested document', assets.texRef('sections/intro.tex', 'assets/chart.png') === '../assets/chart.png', assets.texRef('sections/intro.tex', 'assets/chart.png'));
  check('texRef inside the same folder', assets.texRef('sections/intro.tex', 'sections/fig.png') === 'fig.png', assets.texRef('sections/intro.tex', 'sections/fig.png'));
  check('figure labels are slugs', assets.figureLabel('My Chart 2.PNG') === 'fig:my-chart-2', assets.figureLabel('My Chart 2.PNG'));

  await fs.rm(tmp, { recursive: true, force: true });
  console.log(`\n${pass} asset checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
