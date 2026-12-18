// TeX source analysis: outline, labels, citations, word count, includes.

export function stripComments(text) {
  return text.replace(/(^|[^\\])%.*$/gm, '$1');
}

const LEVELS = { part: 0, chapter: 1, section: 2, subsection: 3, subsubsection: 4, paragraph: 5 };

export function parseOutline(text) {
  const out = [];
  const src = stripComments(text);
  const lines = src.split('\n');
  const re = /^\s*\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\s*(?:\[[^\]]*\])?\s*\{([^{}]*)\}/;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(re);
    if (m) {
      out.push({ level: LEVELS[m[1]], kind: m[1], title: m[2].trim(), line: i + 1 });
      continue;
    }
    const f = lines[i].match(/^(\s*)\\begin\{frame\}\s*(?:\[[^\]]*\])?\s*\{([^{}]*)\}/);
    if (f) out.push({ level: 2, kind: 'frame', title: f[2].trim(), line: i + 1 });
  }
  return out;
}

export function parseLabels(text) {
  const out = [];
  const src = stripComments(text);
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const re = /\\label\{([^}]+)\}/g;
    let m;
    while ((m = re.exec(lines[i]))) out.push({ name: m[1], line: i + 1 });
  }
  return out;
}

export function parseBib(text) {
  const out = [];
  const re = /@(\w+)\s*\{\s*([^,\s]+)\s*,([\s\S]*?)(?=\n\s*@|\s*$)/g;
  let m;
  while ((m = re.exec(text))) {
    if (/^(comment|string|preamble)$/i.test(m[1])) continue;
    const body = m[3];
    const field = (name) => {
      const f = body.match(new RegExp(name + '\\s*=\\s*[{"]([\\s\\S]*?)[}"]\\s*,?', 'i'));
      return f ? f[1].replace(/[{}]/g, '').replace(/\s+/g, ' ').trim() : '';
    };
    out.push({ key: m[2], type: m[1].toLowerCase(), title: field('title'), author: field('author'), year: field('year') });
  }
  return out;
}

export function countWords(text) {
  const clean = stripComments(text)
    .replace(/\\begin\{[^}]*\}(\[[^\]]*\])?/g, ' ')
    .replace(/\\end\{[^}]*\}/g, ' ')
    .replace(/\\(?:label|ref|eqref|cite|citep|citet|input|include|includegraphics|usepackage|documentclass|bibliography|bibliographystyle)(\[[^\]]*\])?\{[^}]*\}/g, ' ')
    .replace(/\\[a-zA-Z@]+\*?(\[[^\]]*\])?/g, ' ')
    .replace(/[{}$&#_^~\\]/g, ' ');
  const words = clean.match(/[A-Za-zÀ-ÖØ-öø-ÿ0-9][\w'’\-]*/g);
  return words ? words.length : 0;
}

export function dirname(p) {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

export function joinPath(base, rel) {
  if (!rel) return base;
  if (rel.startsWith('/')) return rel.slice(1);
  const parts = (base ? base.split('/') : []).concat(rel.split('/'));
  const out = [];
  for (const p of parts) {
    if (!p || p === '.') continue;
    if (p === '..') out.pop();
    else out.push(p);
  }
  let s = out.join('/');
  if (!/\.[A-Za-z0-9]+$/.test(s)) s += '.tex';
  return s;
}

/** Ordered outline of the document, following \input / \include in place. */
export function buildOutline(mainFile, getText, maxDepth = 3) {
  const out = [];
  const seen = new Set();
  const walk = (file, depth) => {
    if (depth > maxDepth || seen.has(file)) return;
    seen.add(file);
    const text = getText(file);
    if (typeof text !== 'string') return;
    const src = stripComments(text);
    const lines = src.split('\n');
    let skip = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const inc = line.match(/\\(?:input|include|subfile)\s*\{([^}]+)\}/);
      if (inc) { walk(joinPath(dirname(file), inc[1].trim()), depth + 1); continue; }
      if (/\\begin\{document\}/.test(line)) skip = false;
      if (skip) continue;
      const entries = parseOutline(line);
      for (const e of entries) out.push({ ...e, file, line: i + 1 });
    }
  };
  walk(mainFile, 0);
  return out;
}

/** Extract every \label in the project, tagged with its file. */
export function collectLabels(files, getText) {
  const out = [];
  for (const f of files) {
    const text = getText(f);
    if (typeof text !== 'string') continue;
    for (const l of parseLabels(text)) out.push({ ...l, file: f });
  }
  return out;
}

export function collectCitations(files, getText) {
  const out = [];
  for (const f of files) {
    if (!/\.bib$/i.test(f)) continue;
    const text = getText(f);
    if (typeof text !== 'string') continue;
    for (const c of parseBib(text)) out.push({ ...c, file: f });
  }
  return out;
}

export function documentWords(mainFile, getText, maxDepth = 4) {
  const seen = new Set();
  let total = 0;
  const walk = (file, depth) => {
    if (depth > maxDepth || seen.has(file)) return;
    seen.add(file);
    const text = getText(file);
    if (typeof text !== 'string') return;
    total += countWords(text);
    const src = stripComments(text);
    const re = /\\(?:input|include|subfile)\s*\{([^}]+)\}/g;
    let m;
    while ((m = re.exec(src))) walk(joinPath(dirname(file), m[1].trim()), depth + 1);
  };
  walk(mainFile, 0);
  return total;
}
