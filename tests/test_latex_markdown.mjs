// LaTeX export of Markdown cells (www/js/latex_md.js), without a browser.
//
// Loads the same marked + md_math.js the renderer uses, converts sample
// Markdown, and checks the LaTeX structurally. When pdflatex is installed
// it also COMPILES a full exported document (the exact template the app
// writes), which is the only check that catches invalid LaTeX; without
// pdflatex that part is reported as skipped, not passed.
//
//   node tests/test_latex_markdown.mjs
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ctx = vm.createContext({ console });
ctx.globalThis = ctx;
for (const f of ['www/vendor/marked/marked.min.js', 'www/js/md_math.js', 'www/js/latex_md.js']) {
    vm.runInContext(readFileSync(join(ROOT, f), 'utf8'), ctx, { filename: f });
}
const { LatexMd } = ctx;

let failed = 0;
function check(name, ok, detail = '') {
    if (!ok) failed++;
    console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${!ok && detail ? '\n        ' + detail : ''}`);
}
const md = src => LatexMd.markdownToLatex(src);
const has = (out, s) => out.includes(s);

console.log('=== escaping ===');
check('single-pass escape (no doubled braces)',
    LatexMd.escapeText('a\\b {c} $d$ 50% #1 x_y ~ ^') ===
    'a\\textbackslash{}b \\{c\\} \\$d\\$ 50\\% \\#1 x\\_y \\textasciitilde{} \\textasciicircum{}',
    LatexMd.escapeText('a\\b {c} $d$ 50% #1 x_y ~ ^'));

console.log('=== maths is copied through verbatim ===');
let out = md('Euler: $e^{i\\pi}+1=0$ holds.');
check('inline $…$ kept as TeX', has(out, '$e^{i\\pi}+1=0$'), out);
check('surrounding text still escaped', has(out, 'Euler: ') && !has(out, '\\$e'), out);
out = md('$$\n\\int_0^1 x^2\\,dx = \\tfrac13\n$$');
check('$$…$$ becomes \\[…\\]', has(out, '\\[\n\\int_0^1 x^2\\,dx = \\tfrac13\n\\]'), out);
out = md('$$\\begin{align} a &= b \\\\ c &= d \\end{align}$$');
check('align is not wrapped in \\[…\\] (LaTeX rejects that)',
    has(out, '\\begin{align}') && !has(out, '\\[\n\\begin{align}'), out);
out = md('The value is **$x^2$** here');
check('maths inside bold', has(out, '\\textbf{$x^2$}'), out);
out = md('Costs $5 and $10 today');
check('a lone dollar amount is not maths', !/\$5 and \$10/.test(out.replace(/\\\$/g, '')) || has(out, '\\$5'), out);
out = md('Code `$x$` stays code');
check('$ inside inline code is not maths', has(out, '\\texttt{\\$x\\$}'), out);

out = md('`a &amp; b` and a &amp; b');
check('entities: literal in code spans, decoded in text', has(out, '\\texttt{a \\&amp; b}') && has(out, 'and a \\& b'), out);

console.log('=== Unicode ===');
out = md('Done ✅ ⚠️ 🎉 η = −ε, T ⊗ T, x\u200b\u2061y');
check('variation selectors and zero-width characters are removed', !/[\uFE0F\u200B\u2061]/.test(out), JSON.stringify(out));
check('unmapped emoji are dropped from prose', !out.includes('🎉'), out);
check('mapped symbols are kept for the preamble to typeset', ['✅', '⚠', 'η', '⊗', '−'].every(c => out.includes(c)), out);
check('non-ASCII code is typeset verbatim, ASCII code with listings',
    LatexMd.codeBlock('print("✓")', 'python').startsWith('\\begin{Verbatim}') &&
    LatexMd.codeBlock('print(1)', 'python').startsWith('\\begin{lstlisting}[language=Python]'));

console.log('=== block structure ===');
out = md('- first\n- second with $a_1$\n  - nested');
check('bullets become itemize', has(out, '\\begin{itemize}') && has(out, '\\end{itemize}'), out);
check('no \\item outside a list', !/^\\item/m.test(out.replace(/\\begin\{itemize\}[\s\S]*\\end\{itemize\}/g, '')), out);
check('maths inside a list item', has(out, '$a_1$'), out);
check('nested list', (out.match(/\\begin\{itemize\}/g) || []).length === 2, out);
out = md('3. three\n4. four');
check('ordered list keeps its start number', has(out, '\\begin{enumerate}') && has(out, '\\setcounter{enumi}{2}'), out);
out = md('# Title\n\n## Part\n\nText');
check('headings', has(out, '\\section{Title}') && has(out, '\\subsection{Part}'), out);
out = md('```python\nprint("$x$ \\\\end{verbatim}")\n```');
check('fenced code is a wrapped Verbatim',
    has(out, '\\begin{Verbatim}[breaklines=true') && !has(out, '\\$x'), out);
out = md('| a | b |\n|:-:|--:|\n| $x$ | 2 |');
check('table with maths', has(out, '\\begin{tabular}{cr}') && has(out, '$x$ & 2'), out);
out = md('See [the docs](https://example.com/a_b#c%20d) or <https://example.com/x>.');
check('links', has(out, '\\href{https://example.com/a_b\\#c\\%20d}{the docs}') && has(out, '\\url{https://example.com/x}'), out);
out = md('<svg width="10"><circle r="4"/></svg>\n\nAfter.');
check('inline SVG is omitted, not dumped as text', !has(out, 'circle') && has(out, '[\\ldots]') && has(out, 'After.'), out);
out = md('> quoted $y$');
check('blockquote', has(out, '\\begin{quote}') && has(out, '$y$'), out);
out = md('- [x] done\n- [ ] todo');
check('task list', has(out, '\\item[$\\boxtimes$]') && has(out, '\\item[$\\square$]'), out);

console.log('=== listings languages ===');
check('JavaScript has no listings language (would not compile)', LatexMd.listingsLanguage('javascript') === null);
check('Python maps to Python', LatexMd.listingsLanguage('python') === 'Python');

console.log('=== compile ===');
// A non-Latin notebook gets babel set-up for LuaLaTeX; under pdfLaTeX it must
// still compile (with ? for the characters pdfLaTeX cannot show).
const arabicDoc = LatexMd.documentLatex({ title: 't', date: 'd',
    body: 'نص عربي طويل جدا هنا لاختبار الكشف عن اللغة العربية في المستند\n\n'
        + '\\noindent\\textbf{In [1]} \\textit{(Python)}\n\n' + LatexMd.codeBlock('x = 1', 'python') });
check('Arabic notebook gets the LuaLaTeX babel set-up', arabicDoc.includes('\\babelprovide[import, main]{arabic}')
    && arabicDoc.includes('\\begin{otherlanguage}{english}'));
const sample = [
    '# Quadratic formula',
    '',
    'For $ax^2+bx+c=0$ with $a \\ne 0$:',
    '',
    '$$x = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}$$',
    '',
    '- discriminant $\\Delta = b^2-4ac$',
    '- **two** roots when $\\Delta > 0$, ~~none~~ otherwise',
    '  1. nested',
    '  2. list',
    '',
    '3. starts at three',
    '',
    '| x | $x^2$ |',
    '|---|------:|',
    '| 2 | 4 |',
    '',
    '> Note: 50% of #tags_are_fine & so is `code_$x$`.',
    '',
    '```',
    'raw \\end{Verbatim} text',
    '```',
    '',
    '$$\\begin{align} a &= 1 \\\\ b &= 2 \\end{align}$$',
    '',
    '<div>html <b>text</b></div>',
    '',
    '[link](https://example.com/?q=a_b#frag)',
    '',
    'Symbols: ✅ done, ⚠️ careful, 🎉 party, η = −ε, T ⊗ T, ℝ, ≤ ≥ ≠ → ∞, café, naïve, Straße.',
].join('\n');
const doc = LatexMd.documentLatex({
    title: 'Notebook_1 & tests #2',
    date: '12/28/2026, 10:00 AM',
    body: md(sample) + LatexMd.codeBlock('print(6*7)', 'python') + LatexMd.codeBlock('print("✓ η ⊗")', 'python')
        + LatexMd.outputBlock('✓ passed ⚠️ η ' + 'x'.repeat(200), false) + LatexMd.outputBlock('Error: \\end{Verbatim} %&$', true),
});
const pdflatex = spawnSync('pdflatex', ['--version'], { encoding: 'utf8' });
if (pdflatex.error) {
    // The dedicated compile workflow sets this, so a missing TeX there is a
    // failure, not a silent skip.
    if (process.env.SCIREPL_REQUIRE_PDFLATEX === '1') check('pdflatex is installed', false, String(pdflatex.error));
    else console.log('  [SKIP] pdflatex not installed; the document was not compiled');
} else {
    const dir = mkdtempSync(join(tmpdir(), 'scirepl-latex-'));
    try {
        writeFileSync(join(dir, 'main.tex'), doc);
        const run = spawnSync('pdflatex', ['-interaction=nonstopmode', '-halt-on-error', 'main.tex'],
            { cwd: dir, encoding: 'utf8', timeout: 120_000 });
        const log = (run.stdout || '') + (run.stderr || '');
        const err = log.split('\n').filter(l => l.startsWith('!')).slice(0, 5).join(' | ');
        check('exported document compiles with pdflatex', run.status === 0, err || log.slice(-800));
        // A clean compile can still hide characters shown as ? (see the
        // preamble's catch-all): Latin-script content must have none.
        const lost = (readFileSync(join(dir, 'main.log'), 'utf8').match(/Package scirepl Warning/g) || []).length;
        check('no character fell back to ? under pdflatex', lost === 0, `${lost} character(s) shown as ?`);
        writeFileSync(join(dir, 'main.tex'), arabicDoc);
        const ar = spawnSync('pdflatex', ['-interaction=nonstopmode', '-halt-on-error', 'main.tex'],
            { cwd: dir, encoding: 'utf8', timeout: 120_000 });
        check('a non-Latin notebook still compiles under pdflatex', ar.status === 0,
            (ar.stdout || '').split('\n').filter(l => l.startsWith('!')).slice(0, 3).join(' | '));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
