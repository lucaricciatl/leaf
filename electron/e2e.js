'use strict';
/* Headless-ish end-to-end harness: drives the real renderer, asserts real state. */
const path = require('node:path');
const fs = require('node:fs/promises');
const fss = require('node:fs');
const os = require('node:os');
const { app, dialog } = require('electron');
const tex = require('./texbuild');
const { scaffold } = require('./scaffold');

const OUT = process.env.LEAF_E2E_OUT || path.join(os.tmpdir(), 'leaf-e2e');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(win, { project }) {
  fss.mkdirSync(OUT, { recursive: true });
  const results = [];
  const add = (name, pass, detail) => {
    results.push({ name, pass: !!pass, detail: detail === undefined ? null : detail });
    console.log(`[e2e] ${pass ? 'PASS' : 'FAIL'} ${name}` + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
  };
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const waitFor = async (expr, ms = 30000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (await js(expr)) return true; } catch (_) {}
      await sleep(250);
    }
    return false;
  };
  const shot = async (name) => {
    try {
      const img = await win.webContents.capturePage();
      await fs.writeFile(path.join(OUT, name + '.png'), img.toPNG());
    } catch (e) { console.log('[e2e] shot failed', name, e.message); }
  };
  const state = () => js('(()=>{const d=window.__leafDebug;const S=d.S;return {root:S.root,main:S.mainFile,active:S.activeTab,pages:S.pdfPages,outline:S.outline.length,labels:S.labels.length,cites:S.citations.length,words:S.words,problems:S.problems,compiling:S.compiling,last:S.lastCompile&&{ok:S.lastCompile.ok,engine:S.lastCompile.engine,pdfRel:S.lastCompile.pdfRel,fresh:S.lastCompile.fresh,ms:S.lastCompile.durationMs}}})()');

  // ---------------------------------------------------------------- boot --
  const booted = await waitFor('!!(window.__leafDebug && window.__leafDebug.S)');
  add('renderer boots', booted);
  if (!booted) {
    await shot('01-boot-failed');
    return finish(results);
  }

  // The app restores its most recent project while booting; opening the fixture
  // before that settles lets the two opens race (last one wins, S.gen drops the
  // other). Wait for the startup open to finish, then take over.
  const startupDone = await waitFor('window.__leafDebug.S.booted === true', 30000);
  add('startup project restore settles before tests take over', startupDone);

  // Landing page: no project is opened just because one was open last time.
  const landing = await js(`(()=>({
    noProject: document.getElementById('app').classList.contains('no-project'),
    picker: !document.getElementById('empty').classList.contains('hidden'),
    compileDisabled: document.getElementById('btn-compile').disabled,
    recents: document.querySelectorAll('.recent-item').length }))()`);
  add('starts on the project picker instead of a project',
    landing.noProject === true && landing.picker === true && landing.compileDisabled === true, landing);

  // Hermetic fixture: every edit happens in a throwaway copy, never in the user's project.
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'leaf-fixture-'));
  await scaffold(fixture, 'article', 'E2E Paper');
  const opened = await js(`(async()=>{const d=window.__leafDebug;
    const p=await d.api.openProject(${JSON.stringify(fixture)});
    await d.openProject(p); return d.S.root})()`);
  add('project opens from disk', opened === fixture, { root: opened });
  if (opened !== fixture) {
    // Everything below is relative to the fixture; stop instead of cascading.
    await shot('01-open-failed');
    return finish(results);
  }
  const compiled = await waitFor('window.__leafDebug.S.pdfPages >= 1 && !window.__leafDebug.S.compiling', 60000);
  add('first compile of a new project produces a PDF', compiled);
  await sleep(600);
  await shot('01-open');

  const s1 = await state();
  add('PDF is loaded into the preview', s1.pages >= 1, { pages: s1.pages });
  const pkgVersion = require('../package.json').version;
  const version = await js(`(()=>{const el=document.getElementById('app-version');
    return {text: el && el.textContent, title: el && el.title}})()`);
  add('top bar shows the app version', version.text === 'v' + pkgVersion, { expected: 'v' + pkgVersion, ...version });
  add('outline has all sections', s1.outline >= 4, { outline: s1.outline });
  add('labels indexed for completion', s1.labels >= 2, { labels: s1.labels });
  add('word count computed', s1.words > 50, { words: s1.words });
  const bars = await js(`(()=>{const c=document.getElementById('btn-compile').getBoundingClientRect();
    const chips=[document.getElementById('project-chip'),document.getElementById('main-chip')]
      .map(e=>e.getBoundingClientRect()).filter(r=>r.width>0);
    const left=Math.min(...chips.map(r=>r.left)), right=Math.max(...chips.map(r=>r.right));
    return {compileRight:Math.round(c.right),winRight:innerWidth,center:Math.round((left+right)/2),half:Math.round(innerWidth/2)}})()`);
  add('top bar: actions flush right, title group centred', Math.abs(bars.winRight - bars.compileRight) < 40 && Math.abs(bars.center - bars.half) < 40, bars);

  const tabCount = await js(`document.querySelectorAll('#tabs .tab').length`);
  add('exactly one tab for the root document (no open race)', tabCount === 1, { tabCount });

  // ------------------------------------------------------- edit + compile --
  await js(`(()=>{const d=window.__leafDebug;const v=d.editor.view;
    v.dispatch({changes:{from:v.state.doc.length,insert:'\\n% e2e marker\\n'}});return true})()`);
  const autosaved = await waitFor(`window.__leafDebug.S.lastCompile && window.__leafDebug.S.lastCompile.ok === true && !window.__leafDebug.S.compiling`, 40000);
  const s2 = await state();
  add('typing triggers autosave + auto-compile (ok)', autosaved, s2.last);
  add('PDF version advances after compile', s2.last && s2.last.pdfRel, { pdfRel: s2.last && s2.last.pdfRel });
  const statusTxt = await js(`document.getElementById('sb-status').textContent`);
  add('status bar reports a successful compile', /Compiled in/.test(statusTxt), { statusTxt });

  // ------------------------------------------------------ error handling --
  await js(`(()=>{const d=window.__leafDebug;const v=d.editor.view;
    v.dispatch({changes:{from:0,insert:'\\\\thiscommanddoesnotexist\\n'}});return true})()`);
  await waitFor(`window.__leafDebug.S.problems.some(p=>p.severity==='error') && !window.__leafDebug.S.compiling`, 40000);
  const s3 = await state();
  const err = s3.problems.find((p) => p.severity === 'error');
  add('compiler errors are parsed with file+line', !!err && /Undefined control sequence/i.test(err.message || ''), err || null);
  add('error badge shows on the compile button', await js(`!document.getElementById('compile-badge').classList.contains('hidden')`));
  await js(`window.__leafDebug.openDrawer('problems')`);
  await sleep(400);
  await shot('02-error');

  // click the first problem row -> cursor should land on the failing line
  await js(`(()=>{const r=document.querySelector('#problems .prob');r&&r.click();return true})()`);
  await sleep(700);
  const afterClick = await js(`window.__leafDebug.editor.cursor()`);
  add('clicking a problem jumps to its line', afterClick.line <= 3, afterClick);

  // ------------------------------------------------------ error in the text --
  // The line that broke the build has to be marked in the editor itself.
  const diag = await js(`(()=>{const marks=[...document.querySelectorAll('.cm-line')].map((el,i)=>({n:i+1,cls:el.className}))
      .filter((r)=>/cm-diag-line/.test(r.cls));
    const d=window.__leafDebug;
    return { marks, dots: document.querySelectorAll('.cm-diag-dot.error').length,
      errLines: d.S.problems.filter((p)=>p.severity==='error'&&p.line>0&&p.file===d.S.activeTab).map((p)=>p.line),
      title: marks.length ? document.querySelectorAll('.cm-line')[marks[0].n-1].getAttribute('title') : null }})()`);
  add('the failing line is tinted in the editor, in the open file',
    diag.marks.length >= 1 && diag.marks.some((m) => /cm-diag-line error/.test(m.cls)) && diag.dots >= 1, diag);
  add('the tinted line carries the compiler message',
    !!diag.title && /Undefined control sequence/i.test(diag.title), { title: diag.title });

  // A manual compile is a request to look at the error: cursor on the first one.
  const jump = await js(`(async()=>{const d=window.__leafDebug;
    d.S.settings.openOnError=false;
    await d.compile({auto:false});
    const first = d.S.problems.find((p)=>p.severity==='error'&&p.line>0);
    const line = d.editor.cursor().line;
    // the active-line highlight is focus-dependent, so look at the line itself
    const el = document.querySelectorAll('.cm-line')[line-1];
    return { first: first && first.line, line, cls: el ? el.className : null };})()`);
  add('a manual compile puts the cursor on the first error',
    !!jump.first && jump.line === jump.first && /cm-diag-line error/.test(jump.cls || ''), jump);

  // Compiling again without touching anything must still report the real error:
  // latexmk caches a failed run and otherwise answers "Nothing to do".
  const again = await js(`(async()=>{const d=window.__leafDebug;
    await d.compile({auto:false});
    return { problems: d.S.problems.map((p)=>[p.severity,p.line,p.message.slice(0,40)]),
      nothingToDo: d.S.problems.some((p)=>/Nothing to do|previous invocation/i.test(p.message||'')) };})()`);
  add('a second compile with no edits still reports the real error',
    again.nothingToDo === false && again.problems.some((p) => /Undefined control sequence/i.test(p[2])), again);

  // remove the error
  await js(`(()=>{const d=window.__leafDebug;const v=d.editor.view;const t=v.state.doc.toString().replace('\\\\thiscommanddoesnotexist\\n','');
    v.dispatch({changes:{from:0,to:v.state.doc.length,insert:t}});return true})()`);
  await waitFor(`window.__leafDebug.S.problems.every(p=>p.severity!=='error') && !window.__leafDebug.S.compiling && window.__leafDebug.S.lastCompile.ok`, 40000);
  const s4 = await state();
  add('errors clear after fix and recompile', !s4.problems.some((p) => p.severity === 'error'), s4.problems.slice(0, 2));
  add('the error tint clears with the error',
    (await js(`document.querySelectorAll('.cm-diag-line.error').length`)) === 0);

  // ----------------------------------------------------------- forward sync --
  await js(`(async()=>{const d=window.__leafDebug;
    const line=(d.S.outline[1]||d.S.outline[0]||{line:1}).line;
    d.editor.jumpTo(line,1);await d.forwardSync();return line})()`);
  await sleep(500);
  const fwd = await js(`(()=>{const d=window.__leafDebug;return {hits:document.querySelectorAll('.sync-hit').length,hit:d.pdf.lastHit||null,page:d.pdf.currentPage(),scroll:document.getElementById('pdf-scroll').scrollTop,scale:d.pdf.scale}})()`);
  add('forward sync resolves a hit and paints it', fwd.hit && fwd.hit.page === 1 && fwd.hits >= 1, fwd);
  add('forward sync scrolls the preview to the hit', fwd.scroll > 60, fwd);
  await shot('03-sync');

  // ----------------------------------------------------------- inverse sync --
  await js(`(async()=>{const d=window.__leafDebug;d.editor.jumpTo(1,1);await d.inverseSync({page:1,x:306,y:300});return true})()`);
  await sleep(700);
  const inv = await js(`(()=>{const d=window.__leafDebug;return {file:d.S.activeTab,line:d.editor.cursor().line}})()`);
  add('double-click inverse sync returns a source line', inv.line >= 5 && inv.line <= 45, inv);

  // -------------------------------------------------------------- engines --
  for (const engine of ['xelatex', 'lualatex', 'pdflatex']) {
    await js(`window.__leafDebug.setEngine('${engine}')`);
    const done = await waitFor(`window.__leafDebug.S.lastCompile && window.__leafDebug.S.lastCompile.engine==='${engine}' && !window.__leafDebug.S.compiling`, 60000);
    const st = await state();
    add(`${engine} compiles this document`, done && st.last && st.last.ok === true, st.last);
  }

  // --------------------------------------------------------- file workflow --
  const created = await js(`(async()=>{const d=window.__leafDebug;
    try { await d.api.create(d.S.root,'notes.tex','file'); } catch(e){}
    await d.rescan();
    const rows=[...document.querySelectorAll('#tree .tree-row')];
    const row=rows.find(r=>r.querySelector('.tree-name') && r.querySelector('.tree-name').textContent==='notes.tex');
    if(row) row.click();
    await new Promise(r=>setTimeout(r,500));
    return {files:d.S.fileList.length,tabs:d.S.tabs.length,active:d.S.activeTab};
  })()`);
  add('new file appears in the tree and opens in a tab', created.tabs === 2 && created.active === 'notes.tex', created);

  const modal = await js(`(()=>{const d=window.__leafDebug;d.openNewModal();
    const back=document.getElementById('modal-backdrop');
    const shown=!back.classList.contains('hidden');
    document.querySelectorAll('#template-grid .tpl').forEach(b=>{if(b.dataset.tpl==='beamer')b.click()});
    const chosen=document.querySelector('#template-grid .tpl.active').dataset.tpl;
    back.classList.add('hidden');
    return {shown,chosen}})()`);
  add('new-project dialog opens and selects a template', modal.shown === true && modal.chosen === 'beamer', modal);

  await js(`(async()=>{const d=window.__leafDebug; try{await d.api.remove(d.S.root,'notes.tex')}catch(e){}; await d.rescan(); return true})()`);

  // ------------------------------------------------------------- folders ----
  // New Folder in the sidebar footer and in a folder's context menu, with the
  // new folder expanded and counted in the sidebar footer.
  const folders = await js(`(async()=>{const d=window.__leafDebug;
    const btn=document.getElementById('btn-new-folder');
    const prompt=()=>{const ok=[...document.querySelectorAll('[data-ok]')].pop();
      const input=[...document.querySelectorAll('.modal-backdrop .modal input')].pop(); return {ok,input}};
    const answer=(value)=>{const p=prompt(); p.input.value=value; p.ok.click();};
    btn.click();
    await new Promise(r=>setTimeout(r,250));
    const opened=!!prompt().ok;
    answer('sections');
    await new Promise(r=>setTimeout(r,900));
    const rows=()=>[...document.querySelectorAll('#tree .tree-row')].map(r=>(r.dataset.dir?'DIR ':'file ')+r.dataset.path);
    const afterFirst=rows();
    // nested, through the folder's context menu
    d.showTreeMenu({clientX:60,clientY:300},{type:'dir',path:'sections',name:'sections'});
    await new Promise(r=>setTimeout(r,200));
    const menuItem=[...document.querySelectorAll('#ctxmenu .ctx-item')].find(b=>/New Folder/.test(b.textContent));
    menuItem && menuItem.click();
    await new Promise(r=>setTimeout(r,250));
    const nestedPrompt=prompt().input.value;
    answer('sections/intro');
    await new Promise(r=>setTimeout(r,900));
    return { opened, afterFirst, nestedPrompt, afterNested: rows(), stats: document.getElementById('side-stats').textContent };
  })()`);
  add('New Folder button opens a prompt and creates the folder',
    folders.opened === true && folders.afterFirst.includes('DIR sections'), folders);
  add('a folder row can create a nested folder in place',
    folders.nestedPrompt === 'sections/sections' && folders.afterNested.includes('DIR sections/intro'), folders);
  add('the sidebar counts folders next to files', /2 folders/.test(folders.stats || ''), { stats: folders.stats });

  // --------------------------------------------------------------- moves ----
  // A file dragged onto a folder (or "Move to…") is a rename to a new folder;
  // the tab and the \input{} that points at it have to follow.
  const moved = await js(`(async()=>{const d=window.__leafDebug;
    await d.api.create(d.S.root,'moved','dir'); await d.rescan();
    await d.api.create(d.S.root,'movable.tex','file'); await d.rescan();
    // put the \input{} in the root document, so the rewrite is unambiguous
    await d.openFile(d.S.mainFile);
    const v=d.editor.view;
    v.dispatch({changes:{from:v.state.doc.length,insert:'\\n\\\\input{movable}\\n'}});
    await d.saveActive();
    await d.openFile('movable.tex');
    await new Promise(r=>setTimeout(r,300));
    const res=await d.moveEntry('movable.tex','moved');
    await new Promise(r=>setTimeout(r,700));
    const main=await d.api.read(d.S.root,d.S.mainFile);
    const same=await d.moveEntry('moved/movable.tex','moved');
    await d.api.create(d.S.root,'moved2/sub','dir');
    await d.rescan();
    const intoSelf=await d.moveEntry('moved2','moved2/sub');
    return { moved:!!res, tree:d.S.fileList.map(f=>f.path), tabs:d.S.tabs.map(t=>t.path), active:d.S.activeTab,
      rewritten:/\\\\input\\{moved\\/movable\\}/.test(main), same:!!same, intoSelf:!!intoSelf }; })()`);
  add('a file moves into a folder, and its tab and \\input{} follow',
    moved.moved === true && moved.tree.includes('moved/movable.tex') && moved.tabs.includes('moved/movable.tex')
      && moved.active === 'moved/movable.tex' && moved.rewritten === true, moved);
  add('moving into the folder a file is already in is refused',
    moved.same === false, { same: moved.same });
  add('a folder cannot be moved into itself',
    moved.intoSelf === false, { intoSelf: moved.intoSelf });

  // -------------------------------------------------------------- rename ----
  // Renaming the project = renaming its folder; the app reopens it there and the
  // saved state (recents, per-project settings) has to follow.
  const RENAME_HELPER = `const renameVia = async (to) => {
    const d = window.__leafDebug;
    const before = d.S.root;
    d.renameProject();
    await new Promise((r) => setTimeout(r, 250));
    const inp = [...document.querySelectorAll('.modal-backdrop .modal input')].pop();
    const ok = [...document.querySelectorAll('[data-ok]')].pop();
    if (!inp || !ok) return { error: 'no prompt' };
    inp.value = to;
    ok.click();
    const t0 = Date.now();
    while (Date.now() - t0 < 25000 && d.S.root === before) await new Promise((r) => setTimeout(r, 150));
    return { root: d.S.root, name: d.S.name, tabs: d.S.tabs.map((t) => t.path), main: d.S.mainFile };
  };`;
  const fixtureBase = path.basename(fixture);
  const renamed = await js(`(async()=>{${RENAME_HELPER}
    return await renameVia(${JSON.stringify(fixtureBase + '-renamed')}); })()`);
  await sleep(400);
  const stateAfter = JSON.parse(fss.readFileSync(path.join(app.getPath('userData'), 'leaf-state.json'), 'utf8'));
  add('renaming the project renames its folder and reopens it there',
    renamed.root === fixture + '-renamed' && renamed.name === fixtureBase + '-renamed'
      && fss.existsSync(renamed.root) && !fss.existsSync(fixture), renamed);
  add('the saved state follows the project to its new path',
    (stateAfter.recents || []).includes(fixture + '-renamed')
      && !(stateAfter.recents || []).includes(fixture)
      && !!stateAfter.projects[fixture + '-renamed'] && !stateAfter.projects[fixture],
    { recents: (stateAfter.recents || []).slice(0, 3) });
  const compiledAfter = await js(`(async()=>{const d=window.__leafDebug;
    await d.compile({ auto: false });
    return { ok: !!(d.S.lastCompile||{}).ok, pdf: d.S.pdfRel, problems: d.S.problems.length }; })()`);
  add('the renamed project still compiles', compiledAfter.ok === true, compiledAfter);
  const back = await js(`(async()=>{${RENAME_HELPER}
    return await renameVia(${JSON.stringify(fixtureBase)}); })()`);
  add('renaming back leaves the project where it started',
    back.root === fixture && fss.existsSync(fixture) && !fss.existsSync(fixture + '-renamed'), back);

  // ---------------------------------------------------------------- assets --
  // Files dropped on Leaf are imported with the same IPC the open dialog uses.
  const dropDir = await fs.mkdtemp(path.join(os.tmpdir(), 'leaf-drop-'));
  const dropPng = path.join(dropDir, 'plot.png');
  const dropBib = path.join(dropDir, 'e2e-refs.bib');
  await fs.writeFile(dropPng, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  await fs.writeFile(dropBib, '@article{e2ekey, title={Dropped}, author={Leaf}, year={2026}}\n');
  const labelText = JSON.stringify('\\label{fig:plot}');
  const refText = JSON.stringify('assets/plot.png');

  const assets = await js(`(async()=>{const d=window.__leafDebug;
    await d.openFile(d.S.mainFile);
    d.editor.jumpTo((d.S.outline[d.S.outline.length-1]||{line:20}).line,1);
    const imported=await d.importPaths([${JSON.stringify(dropPng)}],{dest:'assets',insert:true});
    await new Promise(r=>setTimeout(r,500));
    const doc=d.editor.getDoc();
    await d.compile({});
    return {imported:imported.map(f=>f.path), hasRef:doc.includes(${refText}), hasLabel:doc.includes(${labelText}),
            copied:${JSON.stringify(dropPng)}, tree:[...document.querySelectorAll('#tree .tree-row')].some(r=>r.dataset.path==='assets/plot.png'),
            active:d.S.activeTab, problems:d.S.problems.map(p=>p.msg||p.message), pages:d.S.pdfPages}})()`);
  const mainText = await fs.readFile(path.join(fixture, 'e2e-paper.tex'), 'utf8');
  const graphicxUses = (mainText.match(/\\usepackage(\[[^\]]*\])?\{[^}]*graphicx[^}]*\}/g) || []).length;
  const copiedBytes = await fs.readFile(path.join(fixture, 'assets', 'plot.png'));
  add('dropped image is copied into the project', assets.imported.length === 1 && assets.imported[0] === 'assets/plot.png' && copiedBytes.length > 50 && assets.tree === true, assets.imported);
  add('image import inserts a figure with a reference and label', assets.hasRef === true && assets.hasLabel === true, assets);
  add('figure insertion adds graphicx once (no duplicate preamble lines)', graphicxUses === 1, { graphicxUses });
  add('document with an imported figure compiles clean', assets.problems.length === 0 && assets.pages >= 1, { problems: assets.problems, pages: assets.pages });
  add('figure insertion keeps the current tab active', assets.active === 'e2e-paper.tex', { active: assets.active });

  // A file dragged out of another app has no path: it can only be sent as bytes.
  // The desktop bridge must accept those bytes, and a phone photo (HEIC) must
  // count as an image rather than fail with "only images can be inserted".
  const bytesUpload = await js(`(async()=>{const d=window.__leafDebug;
    const bin='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const api='uploadFiles';
    if(typeof d.api[api]!=='function') return {missing:true};
    const r=await d.api.uploadFiles(d.S.root,'assets',[{name:'phone.heic',data:bin}]);
    const rec=(r.imported||[])[0]||{};
    const before=d.editor.getDoc();
    const inserted=await d.insertFigures([rec]);
    const doc=d.editor.getDoc();
    return {imported:(r.imported||[]).map(x=>x.path), image:!!rec.image, graphics:!!rec.graphics,
            inserted, commented:doc.includes('% assets/phone.heic'), grew:doc.length>before.length,
            listed:(r.files||[]).some(e=>e.type==='dir'&&e.name==='assets'&&(e.children||[]).some(c=>c.name==='phone.heic'))}})()`);
  add('desktop bridge accepts files that arrive as bytes', bytesUpload.missing !== true && (bytesUpload.imported || []).length === 1 && bytesUpload.listed === true, bytesUpload.imported || bytesUpload);
  add('a HEIC photo is treated as an image and inserted commented out', bytesUpload.image === true && bytesUpload.graphics === false && bytesUpload.inserted === false && bytesUpload.commented === true, bytesUpload);

  const preview = await js(`(async()=>{const d=window.__leafDebug;
    const row=[...document.querySelectorAll('#tree .tree-row')].find(r=>r.dataset.path==='assets/plot.png');
    if(!row) return {missing:true};
    row.click();
    await new Promise(r=>setTimeout(r,700));
    const box=document.getElementById('asset-preview');
    const img=document.getElementById('ap-img');
    const out={shown:!box.classList.contains('hidden'), src:(img.getAttribute('src')||'').slice(0,22),
               meta:document.getElementById('ap-meta').textContent, name:document.getElementById('ap-name').textContent,
               track:d.S.previewPath, activeTab:d.S.activeTab};
    document.getElementById('ap-close').click();
    await new Promise(r=>setTimeout(r,250));
    out.closed=box.classList.contains('hidden');
    return out})()`);
  add('clicking an image opens an inline preview with its data URL', preview.shown === true && preview.src.startsWith('data:image/png') && preview.track === 'assets/plot.png', preview);
  add('image preview reports pixel dimensions and closes', /\d+ × \d+/.test(preview.meta || '') && preview.closed === true, preview);

  const usePreview = await js(`(async()=>{const d=window.__leafDebug;const BS=String.fromCharCode(92);
    const count=(t)=>t.split(BS+'includegraphics').length-1;
    await d.previewAsset('assets/plot.png');
    await new Promise(r=>setTimeout(r,500));
    const before=count(d.editor.getDoc());
    document.getElementById('ap-insert').click();
    await new Promise(r=>setTimeout(r,700));
    return {before, after:count(d.editor.getDoc()), closed:document.getElementById('asset-preview').classList.contains('hidden'),
            active:d.S.activeTab}})()`);
  add('Insert figure from the preview writes into the active document', usePreview.after === usePreview.before + 1 && usePreview.closed === true, usePreview);

  // Real OS-level drag & drop through Chromium's own drag pipeline.
  const dragPng = path.join(dropDir, 'dropped.png');
  const asidePng = path.join(dropDir, 'aside.png');
  const figDir = path.join(dropDir, 'figs');
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await fs.writeFile(dragPng, pngBytes);
  await fs.writeFile(asidePng, pngBytes);
  await fs.mkdir(path.join(figDir, '.git'), { recursive: true });
  await fs.writeFile(path.join(figDir, 'a.png'), pngBytes);
  await fs.writeFile(path.join(figDir, 'b.png'), pngBytes);
  await fs.writeFile(path.join(figDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');

  const dragAt = async (files, selector) => {
    const pt = await js(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});
      if(!el) return null; const r=el.getBoundingClientRect();
      return {x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2)}})()`);
    if (!pt) throw new Error('no drop target: ' + selector);
    const data = { items: [], files, dragOperationsMask: 1 };
    const dbg = win.webContents.debugger;
    try { dbg.attach('1.3'); } catch (_) { /* already attached */ }
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await dbg.sendCommand('Input.dispatchDragEvent', { type, x: pt.x, y: pt.y, data });
      await sleep(80);
    }
  };

  await dragAt([dragPng], '#editor-host');
  const droppedImage = await waitFor(`window.__leafDebug.S.fileList.some(f=>f.path==='assets/dropped.png')`, 12000);
  const insertedFigure = await waitFor(`window.__leafDebug.editor.getDoc().includes('assets/dropped.png')`, 12000);
  await js(`window.__leafDebug.compile({})`);
  await waitFor(`!window.__leafDebug.S.compiling && window.__leafDebug.S.lastCompile && window.__leafDebug.S.lastCompile.ok`, 60000);
  const dropDoc = await js(`window.__leafDebug.editor.getDoc()`);
  add('dragging an image onto the editor imports it and inserts a figure',
    droppedImage === true && insertedFigure === true && dropDoc.includes('assets/dropped.png'), { droppedImage, insertedFigure });

  await dragAt([figDir], '#tree .tree-row[data-path="assets"]');
  const droppedFolder = await waitFor(`window.__leafDebug.S.fileList.some(f=>f.path==='assets/figs/a.png')`, 12000);
  const folderFiles = await js(`window.__leafDebug.S.fileList.map(f=>f.path)`);
  add('dragging a folder onto a folder row copies its files, skipping dot-dirs',
    droppedFolder === true && folderFiles.includes('assets/figs/b.png') && !fss.existsSync(path.join(fixture, 'assets', 'figs', '.git')),
    folderFiles.filter((f) => f.includes('figs')));

  await dragAt([asidePng], '#tree');
  const droppedAside = await waitFor(`window.__leafDebug.S.fileList.some(f=>f.path==='aside.png')`, 12000);
  const asideDoc = await js(`window.__leafDebug.editor.getDoc()`);
  add('dropping an image on the file tree files it without touching the document', droppedAside === true && !asideDoc.includes('aside.png'), { droppedAside });
  try { win.webContents.debugger.detach(); } catch (_) {}

  const bib = await js(`(async()=>{const d=window.__leafDebug;
    await d.openFile(d.S.mainFile);
    const imported=await d.importPaths([${JSON.stringify(dropBib)}],{dest:''});
    await new Promise(r=>setTimeout(r,400));
    const row=[...document.querySelectorAll('#tree .tree-row')].find(r=>r.dataset.path==='e2e-refs.bib');
    if(row) row.click();
    await new Promise(r=>setTimeout(r,600));
    const out={imported:imported.map(f=>f.path), active:d.S.activeTab, preview:d.S.previewPath,
               text:d.editor.getDoc().includes('@article'), tabs:d.S.tabs.length};
    await d.openFile(d.S.mainFile);
    return out})()`);
  add('non-image files import and open in the editor as text', bib.imported[0] === 'e2e-refs.bib' && bib.active === 'e2e-refs.bib' && bib.text === true && bib.preview === null, bib);

  await shot('08-assets');

  // -------------------------------------------------------------- settings --
  const settings = await js(`(async()=>{const d=window.__leafDebug;
    d.showModal('modal-settings');
    const shown=!document.getElementById('modal-settings').classList.contains('hidden');
    document.querySelector('#set-theme [data-v="light"]').click();
    await new Promise(r=>setTimeout(r,200));
    const themeAttr=document.documentElement.dataset.theme;
    const persisted=(await d.api.state.get()).settings.theme;
    document.querySelector('.stepper [data-step="1"]').click();
    await new Promise(r=>setTimeout(r,150));
    const font=getComputedStyle(document.documentElement).getPropertyValue('--editor-font').trim();
    const cmFont=getComputedStyle(document.querySelector('.cm-scroller')).fontSize;
    document.querySelector('#set-theme [data-v="dark"]').click();
    await new Promise(r=>setTimeout(r,100));
    document.querySelector('.stepper [data-step="-1"]').click();
    d.hideModals();
    return {shown,themeAttr,persisted,font,cmFont,restored:document.documentElement.dataset.theme}})()`);
  add('settings modal opens and applies a light theme', settings.shown && settings.themeAttr === 'light' && settings.persisted === 'light', settings);
  add('editor font size setting reaches the editor', parseFloat(settings.cmFont) >= 14, settings);
  add('theme switches back to dark', settings.restored === 'dark', settings);

  const autoOff = await js(`(async()=>{const d=window.__leafDebug;
    d.patchSettings({autoCompile:false});
    const before=JSON.stringify(d.S.lastCompile);
    const v=d.editor.view;
    v.dispatch({changes:{from:v.state.doc.length,insert:String.fromCharCode(10)+'% autocompile-off'+String.fromCharCode(10)}});
    await new Promise(r=>setTimeout(r,2600));
    const after=JSON.stringify(d.S.lastCompile);
    d.patchSettings({autoCompile:true});
    return {changed: before!==after, autoCompile:d.S.settings.autoCompile}})()`);
  add('auto-compile off means typing does not compile', autoOff.changed === false && autoOff.autoCompile === true, autoOff);

  // -------------------------------------------------------------- terminal --
  const term = await js(`(async()=>{const d=window.__leafDebug;
    d.openDrawer('terminal');
    const form=document.getElementById('term-form');
    const input=document.getElementById('term-input');
    const run=(cmd)=>{input.value=cmd;form.dispatchEvent(new Event('submit',{cancelable:true,bubbles:true}))};
    run('echo LEAF_TERM_$((6*7))');
    await new Promise(r=>setTimeout(r,2600));
    const out1=document.getElementById('term-out').textContent;
    run('pwd');
    await new Promise(r=>setTimeout(r,2200));
    const out2=document.getElementById('term-out').textContent;
    run('ls /definitely/not/a/real/path');
    await new Promise(r=>setTimeout(r,2200));
    const out3=document.getElementById('term-out').textContent;
    return {ok42:out2.includes('LEAF_TERM_42'), exit0:out2.includes('[exit 0'),
            cwd:out2.includes(${JSON.stringify(fixture.split('/').pop())}), badExit:/\[exit [1-9]/.test(out3)}})()`);
  add('terminal runs a command and prints its output', term.ok42 && term.exit0, term);
  add('terminal runs inside the project folder', term.cwd === true, term);
  add('terminal reports a failing exit code', term.badExit === true, term);
  await sleep(300);
  await shot('06-terminal');

  // ------------------------------------------------------- project switching --
  const second = await fs.mkdtemp(path.join(os.tmpdir(), 'leaf-second-'));
  await scaffold(second, 'report', 'Second Paper');
  const swap = await js(`(async()=>{const d=window.__leafDebug;
    await d.openFile('e2e-paper.tex');
    const v=d.editor.view; const marker='% flush-marker-42';
    v.dispatch({changes:{from:v.state.doc.length,insert:String.fromCharCode(10)+marker+String.fromCharCode(10)}});
    await new Promise(r=>setTimeout(r,60));
    const p=await d.api.openProject(${JSON.stringify(second)});
    await d.openProject(p);
    await new Promise(r=>setTimeout(r,700));
    const saved=await d.api.read(${JSON.stringify(fixture)},'e2e-paper.tex');
    return {root:d.S.root=== ${JSON.stringify(second)}, tabs:d.S.tabs.length,
            active:d.S.activeTab, saved:saved.includes(marker), words:d.S.words}})()`);
  add('switching project loads the other one', swap.root && swap.tabs === 1 && /second/i.test(swap.active || ''), swap);
  add('unsaved edits are flushed before switching', swap.saved === true, swap);

  const closed = await js(`(async()=>{const d=window.__leafDebug;
    d.closeProject(); await new Promise(r=>setTimeout(r,300));
    return {root:d.S.root, empty:document.getElementById('empty').offsetParent!==null, tabs:d.S.tabs.length}})()`);
  add('close project returns to the welcome screen', closed.root === null && closed.empty === true && closed.tabs === 0, closed);

  await js(`(async()=>{const d=window.__leafDebug;
    const p=await d.api.openProject(${JSON.stringify(fixture)}); await d.openProject(p);
    await new Promise(r=>setTimeout(r,1200)); return true})()`);

  // ---------------------------------------------------------- appearance --
  const look = await js(`(async()=>{const d=window.__leafDebug;
    d.showModal('modal-settings');
    document.querySelector('#set-accent .swatch[data-v="teal"]').click();
    document.querySelector('#set-lineheight .seg-btn[data-v="1.85"]').click();
    document.getElementById('set-linenumbers').click();
    await new Promise(r=>setTimeout(r,300));
    const st=(await d.api.state.get()).settings;
    const out={accent:document.documentElement.dataset.accent,
               lh:getComputedStyle(document.documentElement).getPropertyValue('--editor-lh').trim(),
               gutters:document.querySelectorAll('.cm-lineNumbers').length,
               persisted:{accent:st.accent,lh:st.lineHeight,nums:st.lineNumbers}};
    document.querySelector('#set-accent .swatch[data-v="violet"]').click();
    document.querySelector('#set-lineheight .seg-btn[data-v="1.62"]').click();
    document.getElementById('set-linenumbers').click();
    d.hideModals();
    return out})()`);
  add('appearance: accent colour applies and persists', look.accent === 'teal' && look.persisted.accent === 'teal', look);
  add('appearance: line height and line-number toggle apply', look.lh === '1.85' && look.gutters === 0 && look.persisted.nums === false, look);

  const presets = await js(`(async()=>{const d=window.__leafDebug;
    d.showModal('modal-settings');
    const click=(v)=>document.querySelector('#set-auto .seg-btn[data-v="'+v+'"]').click();
    click('400'); await new Promise(r=>setTimeout(r,200));
    const fast={auto:d.S.settings.autoCompile,delay:d.S.settings.compileDelay};
    click('off'); await new Promise(r=>setTimeout(r,200));
    const off={auto:d.S.settings.autoCompile};
    click('1100'); await new Promise(r=>setTimeout(r,200));
    const bal={auto:d.S.settings.autoCompile,delay:d.S.settings.compileDelay};
    d.hideModals(); return {fast,off,bal}})()`);
  add('auto-compile presets control on/off and delay', presets.fast.auto === true && presets.fast.delay === 400 && presets.off.auto === false && presets.bal.delay === 1100, presets);

  // ------------------------------------------------------------- packages --
  const pkg = await js(`(async()=>{const d=window.__leafDebug;
    const ok=await d.addPackage('siunitx');
    const text=await d.api.read(d.S.root,d.S.mainFile);
    const again=await d.addPackage('siunitx');
    return {ok, has:text.indexOf('{siunitx}')>=0, again}})()`);
  add('package manager writes \\usepackage into the preamble', pkg.ok === true && pkg.has === true && pkg.again === false, pkg);
  await waitFor('!window.__leafDebug.S.compiling', 30000);

  // ---------------------------------------------------------- margin note --
  const note = await js(`(async()=>{const d=window.__leafDebug;
    const line=(d.S.outline[0]||{line:12}).line+1;
    d.editor.jumpTo(line,1);
    const ok=d.insertMarginNote('needs a citation');
    await new Promise(r=>setTimeout(r,300));
    const text=d.editor.getDoc();
    return {ok, has:text.indexOf(String.fromCharCode(92)+'marginpar{')>=0 && text.indexOf('needs a citation')>=0}})()`);
  add('margin note inserts \\marginpar at the cursor line', note.ok === true && note.has === true, note);

  // -------------------------------------------------------------- comments --
  const cmt = await js(`(async()=>{const d=window.__leafDebug;
    const ok=await d.addCommentAt('check this number', d.S.activeTab, 12, '');
    await new Promise(r=>setTimeout(r,300));
    const parsed=JSON.parse(await d.api.read(d.S.root,'.leaf-comments.json'));
    return {ok, threads:parsed.threads.length, text:parsed.threads[0]&&parsed.threads[0].text,
            marks:document.querySelectorAll('.cm-has-comment').length,
            list:document.querySelectorAll('#notes-list .note-item').length}})()`);
  add('comments persist to .leaf-comments.json with a gutter mark', cmt.ok === true && cmt.threads === 1 && cmt.marks >= 1 && cmt.list === 1, cmt);

  const persist = await js(`(async()=>{const d=window.__leafDebug;
    const p=await d.api.openProject(${JSON.stringify(fixture)}); await d.openProject(p);
    await new Promise(r=>setTimeout(r,900));
    return {threads:d.S.comments.length, marks:document.querySelectorAll('.cm-has-comment').length}})()`);
  add('comments survive reopening the project', persist.threads === 1 && persist.marks >= 1, persist);

  await shot('07-notes');

  // ---------------------------------------------------------------- layout --
  await js(`(()=>{document.documentElement.style.setProperty('--side-w','240px');
    window.__leafDebug.S.settings.sideWidth=240;return true})()`);
  await sleep(200);
  const before = await js(`document.getElementById('sidebar').getBoundingClientRect().width`);
  await js(`(()=>{const g=document.getElementById('gutter-left');const r=g.getBoundingClientRect();
    const opt=(t,x)=>({bubbles:true,pointerId:1,clientX:x,clientY:r.top+40,button:0});
    g.dispatchEvent(new PointerEvent('pointerdown',opt('pointerdown',r.left+2)));
    g.dispatchEvent(new PointerEvent('pointermove',opt('pointermove',r.left+66)));
    g.dispatchEvent(new PointerEvent('pointerup',opt('pointerup',r.left+66)));
    return true})()`);
  await sleep(400);
  const after = await js(`document.getElementById('sidebar').getBoundingClientRect().width`);
  add('sidebar gutter drag resizes the panel', Math.abs(after - before - 66) < 12, { before, after });

  await js(`document.getElementById('btn-sidebar').click()`);
  const collapsed = await js(`document.getElementById('app').classList.contains('side-collapsed')`);
  await js(`document.getElementById('btn-sidebar').click()`);
  add('sidebar toggles', collapsed === true);

  const zoomBefore = await js(`window.__leafDebug.pdf.scale`);
  await js(`document.getElementById('zoom-in').click()`);
  const zoomed = await js(`window.__leafDebug.pdf.scale`);
  add('zoom control changes scale', zoomed > zoomBefore * 1.05, { before: zoomBefore, after: zoomed });
  await js(`document.getElementById('zoom-fit').click()`);

  const persisted = JSON.parse(fss.readFileSync(path.join(app.getPath('userData'), 'leaf-state.json'), 'utf8'));
  add('layout persists to state file', Math.abs((persisted.settings.sideWidth || 0) - after) < 12, persisted.settings);

  await js(`document.getElementById('side-tabs').querySelector('[data-view="outline"]').click()`);
  await sleep(300);
  await shot('04-outline');

  // ------------------------------------------------------- root document --
  const chipState = await js(`(()=>{const d=window.__leafDebug;const chip=document.getElementById('main-chip');
    return {hidden:chip.classList.contains('hidden'), label:document.getElementById('main-name').textContent,
            main:d.S.mainFile, tex:d.S.fileList.filter(f=>/\\.tex$/i.test(f.path)).length}})()`);
  add('root chip is offered even in a one-file project', chipState.hidden === false && chipState.label === chipState.main, chipState);

  const nestedRoot = await js(`(async()=>{const d=window.__leafDebug;
    await d.api.write(d.S.root,'alt/paper-alt.tex','\\\\documentclass{article}\\n\\\\begin{document}\\nAlt\\n\\\\end{document}\\n');
    await d.api.write(d.S.root,'alt/notes.tex','% !TEX root = paper-alt.tex\\n\\\\section{Notes}\\n');
    await d.rescan();
    await d.setRoot('alt/paper-alt.tex');
    let t0=Date.now(); while(d.S.compiling&&Date.now()-t0<40000) await new Promise(r=>setTimeout(r,200));
    await new Promise(r=>setTimeout(r,500));
    const chipLabel=document.getElementById('main-name').textContent;
    const p=await d.api.openProject(d.S.root); await d.openProject(p);
    t0=Date.now(); while(d.S.compiling&&Date.now()-t0<40000) await new Promise(r=>setTimeout(r,200));
    await new Promise(r=>setTimeout(r,400));
    return {chipLabel, afterReopen:d.S.mainFile, pdfRel:d.S.pdfRel,
            compiled:!!(d.S.lastCompile&&d.S.lastCompile.ok)}})()`);
  add('a .tex in a subfolder can be the root document', nestedRoot.chipLabel === 'alt/paper-alt.tex', nestedRoot);
  add('a nested root survives reopening the project', nestedRoot.afterReopen === 'alt/paper-alt.tex' && /paper-alt\.pdf$/.test(nestedRoot.pdfRel || ''), nestedRoot);
  add('a nested root compiles', nestedRoot.compiled === true, nestedRoot);

  const renamedRoot = await js(`(async()=>{const d=window.__leafDebug;
    const res=await d.renameFile('alt/paper-alt.tex','alt/paper-final.tex');
    let t0=Date.now(); while(d.S.compiling&&Date.now()-t0<40000) await new Promise(r=>setTimeout(r,200));
    await new Promise(r=>setTimeout(r,600));
    const child=await d.api.read(d.S.root,'alt/notes.tex');
    return {updated:res.updated, magic:child.split('\\n')[0], main:d.S.mainFile, pdfRel:d.S.pdfRel,
            chip:document.getElementById('main-name').textContent, compiled:!!(d.S.lastCompile&&d.S.lastCompile.ok)}})()`);
  add('renaming the root rewrites % !TEX root in child files', renamedRoot.magic === '% !TEX root = paper-final.tex', renamedRoot);
  add('renaming the root retargets the setting and the PDF name', renamedRoot.main === 'alt/paper-final.tex' && /paper-final\.pdf$/.test(renamedRoot.pdfRel || '') && renamedRoot.chip === 'alt/paper-final.tex', renamedRoot);
  add('the renamed root still compiles', renamedRoot.compiled === true, renamedRoot);

  const renamedSection = await js(`(async()=>{const d=window.__leafDebug;
    const rootText=await d.api.read(d.S.root,'alt/paper-final.tex');
    if(rootText.indexOf('\\\\input{notes}')<0){
      await d.api.write(d.S.root,'alt/paper-final.tex',rootText.replace('\\\\begin{document}','\\\\begin{document}\\n\\\\input{notes}'));
    }
    const res=await d.renameFile('alt/notes.tex','alt/notes-intro.tex');
    const after=await d.api.read(d.S.root,'alt/paper-final.tex');
    return {updated:res.updated, newRef:after.indexOf('\\\\input{notes-intro}')>=0, oldRef:after.indexOf('\\\\input{notes}')>=0}})()`);
  add('renaming a section rewrites \\input references in the root', renamedSection.newRef === true && renamedSection.oldRef === false, renamedSection);

  // ------------------------------------------- root document with an awkward name --
  // TeX cannot open a name with a run of spaces (kpathsea folds "a  b.tex" into
  // "a b.tex", quoted or via \input), so the compiler stages a copy. This is the
  // case of a real document titled "… coated  microfibers.tex".
  const oddDir = await fs.mkdtemp(path.join(os.tmpdir(), 'leaf-oddname-'));
  await fs.writeFile(path.join(oddDir, 'Root  doc.tex'),
    '\\documentclass{article}\n\\begin{document}\nOdd name, fine content.\n\\end{document}\n');
  await fs.writeFile(path.join(oddDir, 'notes.txt'), 'x\n');
  const odd = await js(`(async()=>{const d=window.__leafDebug;
    const p=await d.api.openProject(${JSON.stringify(oddDir)}); await d.openProject(p);
    const wait=async()=>{let t0=Date.now();while(d.S.compiling&&Date.now()-t0<40000)await new Promise(r=>setTimeout(r,200));await new Promise(r=>setTimeout(r,400));};
    await d.compile({auto:false}); await wait();
    const first={ok:!!(d.S.lastCompile&&d.S.lastCompile.ok), main:d.S.mainFile, alias:d.S.mainAlias,
                 pdfRel:d.S.pdfRel, problems:(d.S.problems||[]).length,
                 aliasInTree:d.S.fileList.some(f=>/_leaf_root/.test(f.path))};
    await d.compile({auto:false}); await wait();
    return {...first, second:!!(d.S.lastCompile&&d.S.lastCompile.ok)}})()`);
  add('a root document whose name has repeated spaces compiles', odd.ok === true, odd);
  add('the staged copy keeps the real PDF name', /Root  doc\.pdf$/.test(odd.pdfRel || ''), odd);
  add('the staged copy never shows up in the file tree', odd.aliasInTree === false, odd);
  add('compiling the awkward name twice stays green', odd.second === true, odd);

  // back to the hermetic fixture for the remaining checks
  await js(`(async()=>{const d=window.__leafDebug;
    const p=await d.api.openProject(${JSON.stringify(fixture)}); await d.openProject(p);
    let t0=Date.now();while(d.S.compiling&&Date.now()-t0<40000)await new Promise(r=>setTimeout(r,200));
    return true})()`);

  // ------------------------------------------------------------- templates --
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'leaf-tpl-'));
  for (const tpl of ['article', 'report', 'beamer', 'letter', 'blank']) {
    const dir = path.join(tmp, tpl);
    await fs.mkdir(dir, { recursive: true });
    await scaffold(dir, tpl, 'Demo ' + tpl);
    const files = await fs.readdir(dir);
    const mainFile = files.find((f) => f.endsWith('.tex'));
    const res = await tex.runCompile({ root: dir, mainFile, engine: 'auto' });
    add(`template "${tpl}" compiles clean`, res.ok === true, { exit: res.code, problems: res.problems.slice(0, 2), file: mainFile });
  }

  await js(`(()=>{document.documentElement.style.setProperty('--side-w','234px');
    window.__leafDebug.S.settings.sideWidth=234;
    window.__leafDebug.api.state.patch({settings:{sideWidth:234,sideCollapsed:false,pdfWidth:46}});return true})()`);
  await js(`document.getElementById('side-tabs').querySelector('[data-view="files"]').click()`);
  await js(`window.__leafDebug.openDrawer('log')`);
  await sleep(300);
  await shot('05-final');

  // ---------------------------------------------------- project list/home --
  // Back to the list from inside a project, and the list's previews.
  const home = await js(`(async()=>{const d=window.__leafDebug;
    const fixture=d.S.root;
    d.closeProject();
    const waitFor=(fn,ms=8000)=>new Promise(res=>{const t0=Date.now();(function tick(){
      const v=fn(); if(v){res(v);return;} if(Date.now()-t0>ms){res(null);return;} setTimeout(tick,150);})();});
    const card=await waitFor(()=>document.querySelector('.recent-item[data-root="'+fixture+'"]'));
    const img=card && await waitFor(()=>card.querySelector('.recent-thumb-img'), 12000);
    const meta=card ? card.querySelector('.recent-meta').textContent : null;
    // Every preview must sit inside its own row: a bare `.empty`/overlay class on
    // the thumbnail offsets it 46px down over the next project.
    const rows=[...document.querySelectorAll('.recent-item')].map(r=>{
      const rb=r.getBoundingClientRect(), tb=r.querySelector('.recent-thumb').getBoundingClientRect();
      return { h: Math.round(rb.height),
        inside: tb.top>=rb.top-0.5 && tb.bottom<=rb.bottom+0.5,
        centered: Math.abs((tb.top+tb.bottom)/2-(rb.top+rb.bottom)/2)<2 };});
    const geom={ rows:rows.length, heights:[...new Set(rows.map(r=>r.h))],
      allInside: rows.every(r=>r.inside), allCentered: rows.every(r=>r.centered) };
    const homeHidden=document.getElementById('app').classList.contains('no-project')
      && getComputedStyle(document.getElementById('btn-home')).display==='none';
    if(card) card.click();
    await waitFor(()=>d.S.root===fixture, 15000);
    const homeVisible=getComputedStyle(document.getElementById('btn-home')).display!=='none';
    document.getElementById('btn-home').click();
    await waitFor(()=>!d.S.root, 5000);
    const backOnList=document.getElementById('app').classList.contains('no-project');
    // leave the fixture open for the cases that follow
    const again=document.querySelector('.recent-item[data-root="'+fixture+'"]');
    if(again) again.click();
    await waitFor(()=>d.S.root===fixture, 15000);
    return { card:!!card, thumb: img ? img.src.slice(0,22) : null, meta, geom, homeHidden, homeVisible, backOnList, reopened: d.S.root===fixture }; })()`);
  add('a recent project shows a page preview from its last build',
    home.card === true && home.thumb === 'data:image/png;base64,' && /\bpage/.test(home.meta || ''), home);
  add('every project card keeps its preview inside its own row',
    home.geom.rows > 0 && home.geom.allInside === true && home.geom.allCentered === true
    && home.geom.heights.length === 1, home.geom);
  add('home returns to the project list, where the home button hides',
    home.homeHidden === true && home.homeVisible === true && home.backOnList === true && home.reopened === true, home);

  // ---------------------------------------------------------------- export --
  // Desktop export runs through a save dialog; stub it so preload → IPC → zip
  // runs for real against the fixture project.
  const exportDir = await fs.mkdtemp(path.join(os.tmpdir(), 'leaf-export-'));
  const realSave = dialog.showSaveDialog;
  const saved = [];
  try {
    dialog.showSaveDialog = async (_win, opts) => {
      const name = path.basename((opts && opts.defaultPath) || 'out');
      saved.push(name);
      return { canceled: false, filePath: path.join(exportDir, name) };
    };
    const ex = await js(`(async () => { const d = window.__leafDebug;
      if (!d.S.pdfRel || !d.S.pdfPages) await d.compile({ auto: false });
      const zip = await d.api.exportProject(d.S.root);
      const pdf = await d.api.exportPdf(d.S.root, d.S.pdfRel);
      return { zip, pdf, root: d.S.root }; })()`);
    const zipFiles = await fs.readdir(exportDir);
    const zipPath = path.join(exportDir, saved[0] || '');
    const pdfPath = path.join(exportDir, saved[1] || '');
    const zipBuf = fss.readFileSync(zipPath);
    const pdfBuf = fss.readFileSync(pdfPath);
    add('export project writes a ZIP named after the project',
      zipBuf.length > 0 && zipBuf.slice(0, 2).toString() === 'PK' && /\.zip$/.test(path.basename(zipPath)), { name: path.basename(zipPath), bytes: zipBuf.length });
    const text = zipBuf.toString('latin1');
    add('the ZIP holds the sources and skips the build folder',
      text.includes('e2e-paper.tex') && !text.includes('.leaf-build/'), { mentionsMain: text.includes('e2e-paper.tex') });
    add('export PDF writes the compiled PDF',
      pdfBuf.slice(0, 4).toString() === '%PDF' && pdfBuf.length > 800, { name: path.basename(pdfPath), bytes: pdfBuf.length });
    add('both exports report the saved path back to the renderer',
      !!ex.zip && !!ex.zip.path && !!ex.pdf && !!ex.pdf.path && ex.zip.path === zipPath, ex);
    add('the export buttons show the real state', await js(`(()=>{const p=document.getElementById('btn-export-project'),d=document.getElementById('btn-export-pdf');
      return !p.disabled && !d.disabled && getComputedStyle(p).display !== 'none';})()`));
  } catch (e) {
    add('export project/PDF', false, String((e && e.message) || e));
  } finally {
    dialog.showSaveDialog = realSave;
  }

  // ------------------------------------------------------------- phone mode --
  // The window cannot shrink past 920px (minWidth), so a phone is emulated to
  // prove the one-pane shell, the drawer and the pane switch still work.
  const dbg = win.webContents.debugger;
  let emulated = false;
  try {
    dbg.attach('1.3');
    await dbg.sendCommand('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await dbg.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    emulated = true;
  } catch (e) {
    add('phone viewport emulation starts', false, String((e && e.message) || e));
  }
  if (emulated) {
    await sleep(800);
    const layout = await js(`(()=>{const cs=(id)=>getComputedStyle(document.getElementById(id));
      return { screen: document.documentElement.dataset.screen,
        paneSwitch: cs('pane-switch').display, sidebar: cs('sidebar').position, pdfToggle: cs('btn-pdf-toggle').display,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth }})()`);
    add('phone viewport switches to the one-pane shell',
      layout.screen === 'compact' && layout.paneSwitch !== 'none' && layout.sidebar === 'absolute'
      && layout.pdfToggle === 'none' && layout.overflow === false, layout);

    const drawer = await js(`(async()=>{const a=document.getElementById('app');
      document.getElementById('btn-sidebar').click();
      const open = a.classList.contains('m-side') && getComputedStyle(document.getElementById('side-scrim')).display === 'block';
      const row = [...document.querySelectorAll('.tree-row')].find((r) => !r.dataset.dir);
      row.click();
      await new Promise((r) => setTimeout(r, 200));
      return { open, closed: !a.classList.contains('m-side') }})()`);
    add('phone: sidebar drawer opens, a file tap closes it', drawer.open === true && drawer.closed === true, drawer);

    const panes = await js(`(async()=>{const d=window.__leafDebug;
      d.setPane('pdf');
      await new Promise((r) => setTimeout(r, 250));
      const shown = !document.getElementById('app').classList.contains('pdf-hidden');
      const active = document.querySelector('#pane-switch .seg-btn.active').dataset.pane;
      const covers = Math.round(document.getElementById('pdf-col').getBoundingClientRect().width) === window.innerWidth;
      d.setPane('code');
      return { shown, active, covers }})()`);
    add('phone: Code|PDF switch shows the PDF full width',
      panes.shown === true && panes.active === 'pdf' && panes.covers === true, panes);
    await shot('06-phone');

    try {
      await dbg.sendCommand('Emulation.clearDeviceMetricsOverride');
      await dbg.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: false });
      dbg.detach();
    } catch (_) {}
    await sleep(500);
    add('phone: returning to a wide window restores the three-pane shell',
      (await js(`document.documentElement.dataset.screen`)) === 'wide');
  }

  return finish(results);
}

function finish(results) {
  const ok = results.every((r) => r.pass);
  fss.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ ok, results }, null, 2));
  console.log(`[e2e] ${ok ? 'ALL PASS' : 'FAILURES'} — ${results.filter((r) => r.pass).length}/${results.length}`);
  setTimeout(() => app.exit(ok ? 0 : 1), 400);
  return { ok, results };
}

module.exports = { run };
