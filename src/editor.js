// CodeMirror 6 LaTeX editor: syntax, TeX-aware editing, completions, sync hooks.
import { EditorView, keymap, drawSelection, highlightActiveLine, highlightActiveLineGutter, lineNumbers, highlightSpecialChars, dropCursor } from '@codemirror/view';
import { EditorState, Compartment, StateEffect, StateField, RangeSetBuilder, RangeSet } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { StreamLanguage, syntaxHighlighting, HighlightStyle, bracketMatching, foldGutter, foldKeymap, indentOnInput } from '@codemirror/language';
import { stex } from '@codemirror/legacy-modes/mode/stex';
import { searchKeymap, highlightSelectionMatches, search } from '@codemirror/search';
import { autocompletion, completionKeymap, closeBrackets, closeBracketsKeymap, snippet } from '@codemirror/autocomplete';
import { Decoration, gutter, GutterMarker } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';

// ------------------------------------------------------------------ theme --
const darkHighlight = HighlightStyle.define([
  { tag: t.tagName, color: '#cf9dff' },
  { tag: t.atom, color: '#83e0cb' },
  { tag: t.bracket, color: '#97a1b6' },
  { tag: t.comment, color: '#626c84', fontStyle: 'italic' },
  { tag: t.keyword, color: '#ffa875' },
  { tag: t.string, color: '#b2e394' },
  { tag: t.number, color: '#ffb289' },
  { tag: t.invalid, color: '#ff5f6d', textDecoration: 'underline wavy' },
]);

const lightHighlight = HighlightStyle.define([
  { tag: t.tagName, color: '#6d28d9' },
  { tag: t.atom, color: '#0f766e' },
  { tag: t.bracket, color: '#64748b' },
  { tag: t.comment, color: '#8a94a6', fontStyle: 'italic' },
  { tag: t.keyword, color: '#b45309' },
  { tag: t.string, color: '#3f6212' },
  { tag: t.number, color: '#c2410c' },
  { tag: t.invalid, color: '#dc2626', textDecoration: 'underline wavy' },
]);

// -------------------------------------------------------------- commands --
const CMD = (label, detail, template) => ({ label, detail, type: 'keyword', apply: template ? snippet(template.replace(/\{\}/g, '${}')) : undefined });
const COMMANDS = [
  CMD('\\documentclass', 'class', '\\documentclass[11pt]{article}'),
  CMD('\\usepackage', 'package', '\\usepackage{}'),
  CMD('\\begin', 'environment', null),
  CMD('\\end', 'environment', null),
  CMD('\\section', 'heading', '\\section{}'),
  CMD('\\section*', 'unnumbered', '\\section*{}'),
  CMD('\\subsection', 'heading', '\\subsection{}'),
  CMD('\\subsubsection', 'heading', '\\subsubsection{}'),
  CMD('\\paragraph', 'heading', '\\paragraph{}'),
  CMD('\\chapter', 'heading', '\\chapter{}'),
  CMD('\\part', 'heading', '\\part{}'),
  CMD('\\title', 'meta', '\\title{}'),
  CMD('\\author', 'meta', '\\author{}'),
  CMD('\\date', 'meta', '\\date{\\today}'),
  CMD('\\maketitle', 'meta', '\\maketitle'),
  CMD('\\tableofcontents', 'meta', '\\tableofcontents'),
  CMD('\\appendix', 'meta', '\\appendix'),
  CMD('\\bibliography', 'bib', '\\bibliography{}'),
  CMD('\\bibliographystyle', 'bib', '\\bibliographystyle{plain}'),
  CMD('\\label', 'ref', '\\label{}'),
  CMD('\\ref', 'ref', '\\ref{}'),
  CMD('\\eqref', 'ref', '\\eqref{}'),
  CMD('\\autoref', 'ref', '\\autoref{}'),
  CMD('\\pageref', 'ref', '\\pageref{}'),
  CMD('\\cite', 'cite', '\\cite{}'),
  CMD('\\citep', 'cite', '\\citep{}'),
  CMD('\\citet', 'cite', '\\citet{}'),
  CMD('\\input', 'file', '\\input{}'),
  CMD('\\include', 'file', '\\include{}'),
  CMD('\\includegraphics', 'figure', '\\includegraphics[width=\\linewidth]{}'),
  CMD('\\caption', 'figure', '\\caption{}'),
  CMD('\\footnote', 'text', '\\footnote{}'),
  CMD('\\textbf', 'text', '\\textbf{}'),
  CMD('\\textit', 'text', '\\textit{}'),
  CMD('\\emph', 'text', '\\emph{}'),
  CMD('\\texttt', 'text', '\\texttt{}'),
  CMD('\\underline', 'text', '\\underline{}'),
  CMD('\\url', 'link', '\\url{}'),
  CMD('\\href', 'link', '\\href{}{}'),
  CMD('\\item', 'list', '\\item '),
  CMD('\\newpage', 'layout', '\\newpage'),
  CMD('\\clearpage', 'layout', '\\clearpage'),
  CMD('\\vspace', 'layout', '\\vspace{}'),
  CMD('\\hspace', 'layout', '\\hspace{}'),
  CMD('\\centering', 'layout', '\\centering'),
  CMD('\\noindent', 'layout', '\\noindent'),
  CMD('\\hline', 'table', '\\hline'),
  CMD('\\toprule', 'table', '\\toprule'),
  CMD('\\midrule', 'table', '\\midrule'),
  CMD('\\bottomrule', 'table', '\\bottomrule'),
  CMD('\\multicolumn', 'table', '\\multicolumn{}{}{}'),
  CMD('\\frac', 'math', '\\frac{}{}'),
  CMD('\\dfrac', 'math', '\\dfrac{}{}'),
  CMD('\\sqrt', 'math', '\\sqrt{}'),
  CMD('\\sum', 'math', '\\sum_{}^{}'),
  CMD('\\prod', 'math', '\\prod_{}^{}'),
  CMD('\\int', 'math', '\\int_{}^{}'),
  CMD('\\lim', 'math', '\\lim_{}'),
  CMD('\\partial', 'math', '\\partial'),
  CMD('\\nabla', 'math', '\\nabla'),
  CMD('\\infty', 'math', '\\infty'),
  CMD('\\alpha', 'math', '\\alpha'),
  CMD('\\beta', 'math', '\\beta'),
  CMD('\\gamma', 'math', '\\gamma'),
  CMD('\\delta', 'math', '\\delta'),
  CMD('\\epsilon', 'math', '\\epsilon'),
  CMD('\\theta', 'math', '\\theta'),
  CMD('\\lambda', 'math', '\\lambda'),
  CMD('\\mu', 'math', '\\mu'),
  CMD('\\pi', 'math', '\\pi'),
  CMD('\\rho', 'math', '\\rho'),
  CMD('\\sigma', 'math', '\\sigma'),
  CMD('\\phi', 'math', '\\phi'),
  CMD('\\omega', 'math', '\\omega'),
  CMD('\\Delta', 'math', '\\Delta'),
  CMD('\\Omega', 'math', '\\Omega'),
  CMD('\\Sigma', 'math', '\\Sigma'),
  CMD('\\left', 'math', '\\left(  \\right)'),
  CMD('\\mathbf', 'math', '\\mathbf{}'),
  CMD('\\mathcal', 'math', '\\mathcal{}'),
  CMD('\\mathrm', 'math', '\\mathrm{}'),
  CMD('\\mathbb', 'math', '\\mathbb{}'),
  CMD('\\operatorname', 'math', '\\operatorname{}'),
  CMD('\\text', 'math', '\\text{}'),
  CMD('\\hat', 'math', '\\hat{}'),
  CMD('\\bar', 'math', '\\bar{}'),
  CMD('\\vec', 'math', '\\vec{}'),
  CMD('\\dot', 'math', '\\dot{}'),
  CMD('\\cdot', 'math', '\\cdot'),
  CMD('\\times', 'math', '\\times'),
  CMD('\\pm', 'math', '\\pm'),
  CMD('\\leq', 'math', '\\leq'),
  CMD('\\geq', 'math', '\\geq'),
  CMD('\\neq', 'math', '\\neq'),
  CMD('\\approx', 'math', '\\approx'),
  CMD('\\propto', 'math', '\\propto'),
  CMD('\\in', 'math', '\\in'),
  CMD('\\subset', 'math', '\\subset'),
  CMD('\\forall', 'math', '\\forall'),
  CMD('\\exists', 'math', '\\exists'),
  CMD('\\rightarrow', 'math', '\\rightarrow'),
  CMD('\\Rightarrow', 'math', '\\Rightarrow'),
  CMD('\\to', 'math', '\\to'),
  CMD('\\ldots', 'math', '\\ldots'),
  CMD('\\qquad', 'math', '\\qquad'),
];

const ENVS = ['document', 'abstract', 'equation', 'equation*', 'align', 'align*', 'gather', 'split', 'cases', 'matrix', 'pmatrix', 'bmatrix', 'figure', 'figure*', 'table', 'table*', 'tabular', 'itemize', 'enumerate', 'description', 'quote', 'quotation', 'verbatim', 'lstlisting', 'tikzpicture', 'frame', 'block', 'columns', 'column', 'center', 'flushleft', 'flushright', 'minipage', 'thebibliography', 'proof', 'theorem', 'lemma', 'definition', 'remark', 'appendix'];

export const envCompletion = (env) => ({ label: '\\begin{' + env + '}', detail: 'env', type: 'type', apply: snippet('\\begin{' + env + '}\n\t${0}\n\\end{' + env + '}') });

// --------------------------------------------------------- comment marks --
const setCommentLines = StateEffect.define();
const commentField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(setCommentLines)) continue;
      const rows = [...e.value].filter((n) => n >= 1 && n <= tr.state.doc.lines).sort((a, b) => a - b);
      const b = new RangeSetBuilder();
      for (const n of rows) {
        const line = tr.state.doc.line(n);
        b.add(line.from, line.from, Decoration.line({ class: 'cm-has-comment' }));
      }
      deco = b.finish();
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// ---------------------------------------------------------- flash effect --
const flash = StateEffect.define();
const flashClear = StateEffect.define();
const flashField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(flash)) {
        const line = tr.state.doc.lineAt(Math.min(e.value, tr.state.doc.length));
        deco = Decoration.set([Decoration.line({ class: 'cm-flash-line' }).range(line.from)]);
      } else if (e.is(flashClear)) deco = Decoration.none;
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// ------------------------------------------------------------- diagnostics --
// A compile error has to be visible on the line that caused it, not only as a
// row in the Problems list. The decorations map through edits, so the tint
// stays on the broken line while it is being fixed, until the next compile
// replaces the set.
const setDiags = StateEffect.define();

class DiagMarker extends GutterMarker {
  constructor(sev) { super(); this.sev = sev; }
  eq(other) { return other.sev === this.sev; }
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-diag-dot ' + this.sev;
    return el;
  }
}

const emptyDiags = { deco: Decoration.none, marks: RangeSet.empty };
const diagField = StateField.define({
  create: () => emptyDiags,
  update(val, tr) {
    let next = { deco: val.deco.map(tr.changes), marks: val.marks.map(tr.changes) };
    for (const e of tr.effects) {
      if (!e.is(setDiags)) continue;
      const rows = [...(e.value || [])]
        .filter((d) => d && d.line > 0)
        .sort((a, b) => a.line - b.line);
      const deco = [];
      const marks = [];
      const seen = new Set();
      for (const d of rows) {
        const n = Math.max(1, Math.min(d.line, tr.state.doc.lines));
        if (seen.has(n)) continue;                 // one tint per line, first severity wins
        seen.add(n);
        const line = tr.state.doc.line(n);
        const sev = d.severity === 'warning' ? 'warning' : 'error';
        deco.push(Decoration.line({
          class: 'cm-diag-line ' + sev,
          attributes: d.message ? { title: d.message } : undefined,
        }).range(line.from));
        marks.push(new DiagMarker(sev).range(line.from));
      }
      next = { deco: Decoration.set(deco, true), marks: RangeSet.of(marks, true) };
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

const diagGutter = gutter({
  class: 'cm-diag-gutter',
  markers: (v) => v.state.field(diagField).marks,
});

// ------------------------------------------------------------- completion --
let ctx = { labels: [], citations: [], files: [], root: null };
export function setCompletionContext(next) { ctx = { ...ctx, ...next }; }

function insideCommand(before, names) {
  const re = new RegExp('\\\\(?:' + names.join('|') + ')\\*?(?:\\[[^\\]]*\\])?\\{([^}]*)$');
  return before.match(re);
}

function latexCompletions(context) {
  const pos = context.pos;
  const before = context.state.doc.sliceString(Math.max(0, pos - 400), pos);
  let m;
  if ((m = insideCommand(before, ['ref', 'eqref', 'autoref', 'pageref', 'cref', 'Cref', 'nameref', 'label']))) {
    return {
      from: pos - m[1].length,
      options: ctx.labels.map((l) => ({ label: l.name, detail: l.file.split('/').pop() + ':' + l.line, type: 'variable' })),
      validFor: /^[^}]*$/,
    };
  }
  if ((m = insideCommand(before, ['cite', 'citep', 'citet', 'citeauthor', 'citeyear', 'parencite', 'textcite', 'autocite', 'nocite']))) {
    return {
      from: pos - m[1].length,
      options: ctx.citations.map((c) => ({ label: c.key, detail: [c.author && c.author.split(',')[0].split(' and ')[0], c.year].filter(Boolean).join(' '), type: 'constant' })),
      validFor: /^[^}]*$/,
    };
  }
  if ((m = insideCommand(before, ['input', 'include', 'subfile', 'includeonly']))) {
    return {
      from: pos - m[1].length,
      options: ctx.files.filter((f) => /\.tex$/i.test(f)).map((f) => ({ label: f.replace(/\.tex$/i, ''), detail: 'tex', type: 'text' })),
      validFor: /^[^}]*$/,
    };
  }
  if ((m = insideCommand(before, ['includegraphics']))) {
    return {
      from: pos - m[1].length,
      options: ctx.files.filter((f) => /\.(png|jpe?g|pdf|svg|eps)$/i.test(f)).map((f) => ({ label: f, detail: 'image', type: 'text' })),
      validFor: /^[^}]*$/,
    };
  }
  if ((m = insideCommand(before, ['usepackage', 'RequirePackage']))) {
    return {
      from: pos - m[1].length,
      options: ['amsmath', 'amssymb', 'graphicx', 'booktabs', 'geometry', 'hyperref', 'cleveref', 'siunitx', 'natbib', 'biblatex', 'microtype', 'xcolor', 'tikz', 'listings', 'fontenc', 'lmodern', 'fancyhdr', 'caption', 'subcaption', 'multirow', 'array', 'float', 'enumitem', 'setspace', 'inputenc', 'fontspec', 'unicode-math', 'physics', 'bm', 'mathtools', 'algorithm2e', 'longtable', 'tabularx', 'csvsimple', 'pgfplots'].map((p) => ({ label: p, type: 'constant' })),
      validFor: /^[^}]*$/,
    };
  }
  if ((m = before.match(/\\begin\{([^}]*)$/))) {
    return {
      from: pos - m[1].length,
      options: ENVS.map(envCompletion),
      validFor: /^[^}]*$/,
    };
  }
  const cmd = before.match(/(\\[a-zA-Z@]*)$/);
  if (cmd) {
    const typed = cmd[1];
    if (typed.length < 2) return null;
    return { from: pos - typed.length, options: COMMANDS, validFor: /^\\[a-zA-Z@]*$/ };
  }
  return null;
}

// ---------------------------------------------------------------- snippets --
const enterBehavior = {
  key: 'Enter',
  run: (view) => {
    const { state } = view;
    const sel = state.selection.main;
    if (!sel.empty) return false;
    const line = state.doc.lineAt(sel.head);
    const m = line.text.match(/^(\s*)\\begin\{([^}]+)\}\s*$/);
    if (!m) return false;
    const env = m[2];
    const next = line.number < state.doc.lines ? state.doc.line(line.number + 1) : null;
    if (next && next.text.trim() === '\\end{' + env + '}') return false;
    const indent = m[1];
    const insertText = '\n' + indent + '\t\n' + indent + '\\end{' + env + '}';
    view.dispatch({
      changes: { from: line.to, insert: insertText },
      selection: { anchor: line.to + 1 + indent.length + 1 },
      scrollIntoView: true,
    });
    return true;
  },
};

const tabOut = {
  key: 'Tab',
  run: (view) => {
    const { state } = view;
    const sel = state.selection.main;
    const after = state.doc.sliceString(sel.head, Math.min(sel.head + 1, state.doc.length));
    if (sel.empty && after === '}') { view.dispatch({ selection: { anchor: sel.head + 1 } }); return true; }
    return false;
  },
};

// ------------------------------------------------------------- editor api --
export function createEditor(parent, handlers) {
  const themeComp = new Compartment();
  const syntaxComp = new Compartment();
  const wrapComp = new Compartment();
  const gutterComp = new Compartment();
  const extensions = [
        diagGutter,
        diagField,
        gutterComp.of([lineNumbers(), highlightActiveLineGutter()]),
        highlightSpecialChars(),
        history(),
        drawSelection(),
        dropCursor(),
        indentOnInput(),
        foldGutter({ markerDOM: (open) => {
          const el = document.createElement('span');
          el.textContent = open ? '▾' : '▸';
          el.style.cssText = 'color:#4b5263;font-size:9px;padding:0 1px;cursor:pointer';
          return el;
        } }),
        bracketMatching(),
        closeBrackets(),
        autocompletion({ override: [latexCompletions], activateOnTyping: true, icons: false, maxRenderedOptions: 40 }),
        highlightSelectionMatches(),
        search({ top: true }),
        wrapComp.of(EditorView.lineWrapping),
        flashField,
        commentField,
        themeComp.of(EditorView.theme({}, { dark: true })),
        StreamLanguage.define(stex),
        syntaxComp.of(syntaxHighlighting(darkHighlight)),
        EditorState.tabSize.of(2),
        EditorView.updateListener.of((u) => {
          if (u.docChanged && handlers.onChange) handlers.onChange(u);
          if (u.selectionSet || u.docChanged) {
            const head = u.state.selection.main.head;
            const line = u.state.doc.lineAt(head);
            if (handlers.onCursor) handlers.onCursor({ line: line.number, column: head - line.from + 1 });
          }
        }),
        EditorView.domEventHandlers({
          mousedown: (e, v) => {
            if ((e.metaKey || e.ctrlKey) && e.button === 0 && handlers.onModClick) {
              e.preventDefault();
              handlers.onModClick(e, v);
              return true;
            }
            return false;
          },
        }),
        keymap.of([
          enterBehavior,
          tabOut,
          ...closeBracketsKeymap,
          ...completionKeymap,
          ...searchKeymap,
          ...foldKeymap,
          indentWithTab,
          ...historyKeymap,
          ...defaultKeymap,
        ]),
  ];
  const view = new EditorView({ parent, state: EditorState.create({ doc: '', extensions }) });
  return {
    view,
    resetDoc(text) {
      view.setState(EditorState.create({ doc: text, extensions }));
    },
    getDoc: () => view.state.doc.toString(),
    replaceAll(text) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
    },
    cursor() {
      const head = view.state.selection.main.head;
      const line = view.state.doc.lineAt(head);
      return { line: line.number, column: head - line.from + 1 };
    },
    jumpTo(lineNo, column = 1) {
      const total = view.state.doc.lines;
      const n = Math.max(1, Math.min(lineNo || 1, total));
      const line = view.state.doc.line(n);
      const pos = Math.min(line.from + Math.max(0, column - 1), line.to);
      view.dispatch({
        selection: { anchor: pos },
        effects: [EditorView.scrollIntoView(pos, { y: 'center' }), flash.of(pos)],
      });
      view.focus();
      setTimeout(() => view.dispatch({ effects: flashClear.of(null) }), 1300);
    },
    focus: () => view.focus(),
    setTheme(mode) {
      const dark = mode !== 'light';
      view.dispatch({
        effects: [
          themeComp.reconfigure(EditorView.theme({}, { dark })),
          syntaxComp.reconfigure(syntaxHighlighting(dark ? darkHighlight : lightHighlight)),
        ],
      });
    },
    setLineNumbers(on) {
      view.dispatch({
        effects: gutterComp.reconfigure(on ? [lineNumbers(), highlightActiveLineGutter()] : []),
      });
    },
    setComments(lines) {
      view.dispatch({ effects: setCommentLines.of(new Set(lines || [])) });
    },
    // [{ line, severity: 'error'|'warning', message }] for the document on screen.
    setDiagnostics(list) {
      view.dispatch({ effects: setDiags.of(list || []) });
    },
    setWrap(on) {
      view.dispatch({ effects: wrapComp.reconfigure(on ? EditorView.lineWrapping : []) });
    },
  };
}
