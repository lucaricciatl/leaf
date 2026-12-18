'use strict';
/* Project scaffolding — LaTeX templates for new projects. */
const path = require('node:path');
const fs = require('node:fs/promises');
const fss = require('node:fs');

const PREAMBLE = `\\documentclass[11pt]{article}
\\usepackage[T1]{fontenc}
\\usepackage{lmodern}
\\usepackage[margin=1in]{geometry}
\\usepackage{amsmath,amssymb}
\\usepackage{graphicx}
\\usepackage{booktabs}
\\usepackage{microtype}
\\usepackage{xcolor}
\\usepackage[colorlinks=true,linkcolor=blue!45!black,citecolor=teal!70!black,urlcolor=violet!80!black]{hyperref}
`;

function templates(name) {
  return {
    article: `${PREAMBLE}
\\title{${name}}
\\author{Your Name}
\\date{\\today}

\\begin{document}
\\maketitle

\\begin{abstract}
A short summary of what this document is about.
\\end{abstract}

\\section{Introduction}
Start writing here. Inline math looks like $e^{i\\pi} + 1 = 0$, and display math like
\\begin{equation}
  \\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}.
  \\label{eq:gauss}
\\end{equation}

\\section{Method}
Define $\\mathcal{L}(\\theta)$ and optimise it.

\\section{Results}
\\begin{table}[h]
  \\centering
  \\begin{tabular}{lrr}
    \\toprule
    Model & MAE & RMSE \\\\
    \\midrule
    Baseline & 0.42 & 0.61 \\\\
    Ours     & 0.31 & 0.47 \\\\
    \\bottomrule
  \\end{tabular}
  \\caption{A first table.}
  \\label{tab:results}
\\end{table}

\\section{Conclusion}
See Table~\\ref{tab:results} and Equation~\\eqref{eq:gauss}.

\\end{document}
`,
    report: `\\documentclass[11pt]{report}
\\usepackage[T1]{fontenc}
\\usepackage{lmodern}
\\usepackage[margin=1.1in]{geometry}
\\usepackage{amsmath,amssymb}
\\usepackage{graphicx}
\\usepackage{xcolor}
\\usepackage[colorlinks=true,linkcolor=blue!45!black,citecolor=teal!70!black,urlcolor=violet!80!black]{hyperref}

\\title{${name}}
\\author{Your Name}
\\date{\\today}

\\begin{document}
\\maketitle
\\tableofcontents

\\chapter{Introduction}
Begin here.

\\section{Motivation}
Why this matters.

\\chapter{Methods}
How it is done.

\\appendix
\\chapter{Supplementary Material}
Extra detail.

\\end{document}
`,
    beamer: `\\documentclass[aspectratio=169]{beamer}
\\usepackage{amsmath,amssymb}

\\title{${name}}
\\author{Your Name}
\\date{\\today}

\\begin{document}

\\begin{frame}
  \\titlepage
\\end{frame}

\\begin{frame}{Outline}
  \\tableofcontents
\\end{frame}

\\section{Introduction}
\\begin{frame}{The problem}
  \\begin{itemize}
    \\item First point
    \\item Second point with math $\\nabla \\cdot \\mathbf{E} = \\rho/\\varepsilon_0$
  \\end{itemize}
\\end{frame}

\\end{document}
`,
    letter: `\\documentclass[11pt]{letter}
\\usepackage[T1]{fontenc}
\\usepackage{lmodern}
\\usepackage[margin=1in]{geometry}

\\signature{Your Name}
\\address{Your Street 1\\\\ 12345 City}

\\begin{document}
\\begin{letter}{Recipient\\\\ Company\\\\ Address}

\\opening{Dear Recipient,}

This is the body of the letter.

\\closing{Sincerely,}

\\end{letter}
\\end{document}
`,
    blank: `\\documentclass{article}
\\begin{document}
Hello, \\LaTeX.
\\end{document}
`,
  };
}

async function scaffold(root, template, name) {
  const all = templates(name || 'Untitled');
  const body = all[template] || all.article;
  const slug = (name || 'main').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'main';
  const file = path.join(root, slug + '.tex');
  if (!fss.existsSync(file)) await fs.writeFile(file, body, 'utf8');
  const gitignore = path.join(root, '.gitignore');
  if (!fss.existsSync(gitignore)) {
    await fs.writeFile(gitignore, '.leaf-build/\n*.aux\n*.log\n*.synctex.gz\n*.fdb_latexmk\n*.fls\n', 'utf8');
  }
  return file;
}

module.exports = { scaffold, templates };
