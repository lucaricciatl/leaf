import { build } from 'esbuild';
import { cp, mkdir, rm, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const dist = path.join(root, 'dist');
const nm = path.join(root, 'node_modules', 'pdfjs-dist');

async function copyDir(src, dst) {
  await mkdir(dst, { recursive: true });
  for (const e of await readdir(src)) {
    const s = path.join(src, e), d = path.join(dst, e);
    if ((await stat(s)).isDirectory()) await copyDir(s, d);
    else await cp(s, d);
  }
}

if (process.argv.includes('--clean')) await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

const watch = process.argv.includes('--watch');
const opts = {
  entryPoints: [path.join(root, 'src', 'app.js')],
  bundle: true,
  format: 'esm',
  target: ['chrome120'],
  outfile: path.join(dist, 'app.js'),
  sourcemap: watch || process.env.LEAF_DEBUG ? 'inline' : false,
  minify: !watch && !process.env.LEAF_DEBUG,
  logLevel: 'info',
  define: { 'process.env.NODE_ENV': '"production"' },
};

if (watch) {
  const { context } = await import('esbuild');
  const ctx = await context(opts);
  await ctx.watch();
  console.log('leaf: watching src/ …');
} else {
  await build(opts);
}

await cp(path.join(root, 'src', 'index.html'), path.join(dist, 'index.html'));
await cp(path.join(root, 'src', 'styles.css'), path.join(dist, 'styles.css'));
await cp(path.join(nm, 'build', 'pdf.worker.min.mjs'), path.join(dist, 'pdf.worker.min.mjs'));
await copyDir(path.join(nm, 'standard_fonts'), path.join(dist, 'standard_fonts'));
console.log('leaf: dist ready');
