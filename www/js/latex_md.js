/**
 * latex_md.js — Markdown cell → LaTeX for the LaTeX export.
 *
 * Uses the SAME structural analysis the renderer uses: marked.lexer()
 * builds the token tree and MdMath.transformTokens() marks math spans only
 * inside eligible text runs (see md_math.js). Walking that tree means the
 * export agrees with what the user sees on screen:
 *
 *   - $…$ and $$…$$ math is copied through VERBATIM (it is already TeX);
 *   - ordinary text is escaped exactly once (escapeText is single-pass);
 *   - lists become itemize/enumerate environments (never a lone \item);
 *   - code blocks, quotes, tables, links and rules map to their LaTeX forms;
 *   - raw HTML is dropped (inline) or replaced by a short note (blocks such
 *     as inline SVG diagrams), never dumped into the document as text.
 *
 * Pure: no DOM. Requires globalThis.marked and globalThis.MdMath. Also used
 * from Node by tests/test_latex_markdown.mjs, which compiles the result.
 */
(function () {
    'use strict';

    const TEXT_ESCAPES = {
        '\\': '\\textbackslash{}',
        '{': '\\{',
        '}': '\\}',
        '$': '\\$',
        '&': '\\&',
        '#': '\\#',
        '%': '\\%',
        '_': '\\_',
        '~': '\\textasciitilde{}',
        '^': '\\textasciicircum{}',
    };

    // ---------------- Unicode ----------------
    //
    // Emoji and symbols are handled in the PREAMBLE (newunicodechar), so the
    // same mapping also applies inside verbatim code and output blocks.
    // Here we only remove invisible modifiers that no TeX font draws
    // (variation selectors, zero-width spaces/joiners, invisible maths
    // operators, skin tones) and, in prose,
    // pictographs the preamble has no mapping for.

    const INVISIBLE_MODIFIERS = /[\uFE0E\uFE0F\u200B-\u200D\u2060-\u2064\uFEFF]|\uD83C[\uDFFB-\uDFFF]/g;
    function stripInvisible(str) {
        return String(str == null ? '' : str).replace(INVISIBLE_MODIFIERS, '');
    }

    // Shown in every engine (no common TeX font has emoji glyphs).
    const EMOJI_MAP = {
        '\u2705': '\\checkmark{}', '\u2714': '\\checkmark{}', '\u2713': '\\checkmark{}', '\u2611': '\\checkmark{}',
        '\u274C': '\\ensuremath{\\times}', '\u2717': '\\ensuremath{\\times}', '\u2718': '\\ensuremath{\\times}',
        '\u274E': '\\ensuremath{\\times}', '\u2716': '\\ensuremath{\\times}',
        '\u26A0': '\\textbf{!}', '\u2757': '\\textbf{!}', '\u2755': '\\textbf{!}',
        '\u2753': '\\textbf{?}', '\u2754': '\\textbf{?}',
        '\u27A1': '\\ensuremath{\\rightarrow}', '\u2B05': '\\ensuremath{\\leftarrow}',
        '\u2B06': '\\ensuremath{\\uparrow}', '\u2B07': '\\ensuremath{\\downarrow}',
        '\u2B50': '\\ensuremath{\\star}', '\u2605': '\\ensuremath{\\star}', '\u2606': '\\ensuremath{\\star}',
        '\u23F8': '\\ensuremath{\\|}', '\u25B6': '\\ensuremath{\\triangleright}',
        '\u2022': '\\textbullet{}',
    };

    // Only pdfLaTeX needs these: LuaLaTeX/XeLaTeX draw them from the font.
    const PDFTEX_SYMBOL_MAP = (() => {
        const m = {};
        const greek = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi o pi rho varsigma sigma tau upsilon phi chi psi omega'.split(' ');
        greek.forEach((name, i) => {
            const ch = String.fromCodePoint(0x03B1 + i);
            m[ch] = name === 'o' ? 'o' : `\\ensuremath{\\${name}}`;
        });
        const upper = { 0x0393: 'Gamma', 0x0394: 'Delta', 0x0398: 'Theta', 0x039B: 'Lambda', 0x039E: 'Xi',
            0x03A0: 'Pi', 0x03A3: 'Sigma', 0x03A5: 'Upsilon', 0x03A6: 'Phi', 0x03A8: 'Psi', 0x03A9: 'Omega' };
        for (const [cp, name] of Object.entries(upper)) m[String.fromCodePoint(+cp)] = `\\ensuremath{\\${name}}`;
        const sym = {
            '\u2297': 'otimes', '\u2295': 'oplus', '\u2264': 'leq', '\u2265': 'geq', '\u2260': 'neq',
            '\u2248': 'approx', '\u2261': 'equiv', '\u221D': 'propto', '\u2192': 'rightarrow',
            '\u2190': 'leftarrow', '\u2194': 'leftrightarrow', '\u21D2': 'Rightarrow', '\u21D4': 'Leftrightarrow',
            '\u221E': 'infty', '\u2211': 'sum', '\u220F': 'prod', '\u221A': 'surd', '\u2208': 'in',
            '\u2209': 'notin', '\u2282': 'subset', '\u2286': 'subseteq', '\u222A': 'cup', '\u2229': 'cap',
            '\u2200': 'forall', '\u2203': 'exists', '\u2202': 'partial', '\u2207': 'nabla', '\u2218': 'circ',
            '\u22C5': 'cdot', '\u2205': 'emptyset', '\u2213': 'mp', '\u2219': 'bullet', '\u2032': 'prime',
            '\u2016': '|', '\u2223': 'mid',
        };
        for (const [ch, name] of Object.entries(sym)) m[ch] = name === '|' ? '\\ensuremath{\\|}' : `\\ensuremath{\\${name}}`;
        Object.assign(m, {
            '\u2212': '\\ensuremath{-}', '\u2124': '\\ensuremath{\\mathbb{Z}}', '\u211D': '\\ensuremath{\\mathbb{R}}',
            '\u2115': '\\ensuremath{\\mathbb{N}}', '\u211A': '\\ensuremath{\\mathbb{Q}}', '\u2102': '\\ensuremath{\\mathbb{C}}',
            '\u2026': '\\ldots{}', '\u00B7': '\\ensuremath{\\cdot}', '\u00D7': '\\ensuremath{\\times}',
            '\u00F7': '\\ensuremath{\\div}', '\u00B1': '\\ensuremath{\\pm}', '\u00B0': '\\ensuremath{^\\circ}',
            '\u00B2': '\\ensuremath{^2}', '\u00B3': '\\ensuremath{^3}', '\u00B9': '\\ensuremath{^1}',
        });
        return m;
    })();

    function newUnicodeCharLines(map) {
        return Object.entries(map).map(([ch, tex]) => `\\newunicodechar{${ch}}{${tex}}`).join('\n');
    }

    const PICTOGRAPH = /\p{Extended_Pictographic}/gu;
    /** Prose only: drop pictographs the preamble cannot show. */
    function dropUnmappedPictographs(str) {
        return str.replace(PICTOGRAPH, ch => (EMOJI_MAP[ch] ? ch : ''));
    }

    /** Escape plain text for LaTeX in ONE pass, so the braces added for one
     *  character are never escaped again by a later rule. */
    function escapeText(str) {
        return dropUnmappedPictographs(stripInvisible(str)).replace(/[\\{}$&#%_~^]/g, ch => TEXT_ESCAPES[ch]);
    }

    // Verbatim blocks use fvextra's Verbatim so long lines WRAP instead of
    // running off the page (plain verbatim never breaks a line).
    function verbatimBlock(text, opts) {
        // Wrap at spaces only: breakanywhere puts a break point between
        // every character, which splits Indic clusters before HarfBuzz can
        // shape them (Hindi conjuncts came out as separate letters).
        const o = ['breaklines=true'];
        if (opts && opts.frame) o.push('frame=single');
        if (opts && opts.error) o.push('formatcom=\\color{red}');
        return `\\begin{Verbatim}[${o.join(',')}]\n${guardVerbatim(text, 'Verbatim')}\n\\end{Verbatim}\n\n`;
    }

    /** True when text is plain ASCII. listings under pdfLaTeX breaks on any
     *  multi-byte character, so code that is not ASCII is typeset verbatim. */
    function isAscii(str) {
        return /^[\x00-\x7F]*$/.test(String(str == null ? '' : str));
    }

    /** A URL inside \href{…}/\url{…}: only %, # and the brace/backslash
     *  characters are special there. Braces and backslashes cannot be
     *  represented safely, so they are percent-encoded. */
    function escapeUrl(url) {
        return String(url || '')
            .replace(/\\/g, '%5C').replace(/\{/g, '%7B').replace(/\}/g, '%7D')
            .replace(/%(?![0-9A-Fa-f]{2})/g, '%25')
            .replace(/[%#]/g, ch => '\\' + ch);
    }

    /** Verbatim-like environments end at the first literal \end{name}. */
    function guardVerbatim(text, envName) {
        return stripInvisible(text).split(`\\end{${envName}}`).join(`\\end {${envName}}`);
    }

    const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
    function decodeEntities(s) {
        return String(s).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => {
            if (e[0] === '#') {
                const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
                return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
            }
            return Object.prototype.hasOwnProperty.call(ENTITY, e) ? ENTITY[e] : m;
        });
    }

    // Environments LaTeX refuses inside \[ … \] (they open display math
    // themselves). KaTeX accepts them inside $$…$$, so a notebook may use them.
    const TOP_LEVEL_MATH_ENV = /^\\begin\{(equation|align|alignat|gather|multline|flalign|eqnarray)\*?\}/;

    function displayMath(body) {
        const tex = stripInvisible(body).trim();
        if (TOP_LEVEL_MATH_ENV.test(tex)) return `\n${tex}\n`;
        return `\n\\[\n${tex}\n\\]\n`;
    }

    // Language-neutral marker for graphics that cannot be typeset.
    const OMITTED_INLINE = '[\\ldots]';

    const LIST_COUNTERS = ['enumi', 'enumii', 'enumiii', 'enumiv'];

    function makeConverter() {
        let enumDepth = 0;

        // Inline SVG arrives as separate html tokens (<svg>, <text>, </svg>…)
        // with the text between them as ordinary tokens. Skip everything
        // from <svg …> to its matching </svg>, so diagram labels do not leak
        // into the prose, and leave one visible marker in its place.
        function inline(tokens) {
            if (!Array.isArray(tokens)) return '';
            let out = '';
            let svgDepth = 0;
            for (const t of tokens) {
                if (t.type === 'html') {
                    const raw = String(t.raw);
                    const opens = (raw.match(/<svg\b/gi) || []).length;
                    const closes = (raw.match(/<\/svg\s*>/gi) || []).length;
                    if (svgDepth === 0 && opens > 0) out += OMITTED_INLINE;
                    svgDepth = Math.max(0, svgDepth + opens - closes);
                    continue;
                }
                if (svgDepth > 0) continue;
                out += inlineToken(t, out);
            }
            return out;
        }

        function inlineToken(t, before) {
            switch (t.type) {
                case 'sciInlineMath': return '$' + stripInvisible(t.body).trim() + '$';
                case 'sciDisplayMath': return displayMath(t.body);
                case 'text':
                    return Array.isArray(t.tokens) ? inline(t.tokens) : escapeText(decodeEntities(t.text));
                case 'escape': return escapeText(decodeEntities(t.text));
                case 'strong': return '\\textbf{' + inline(t.tokens) + '}';
                case 'em': return '\\emph{' + inline(t.tokens) + '}';
                case 'del': return '\\sout{' + inline(t.tokens) + '}';
                // Code spans show entities literally (`&amp;` displays as &amp;).
                // Allow a line break after underscores in long identifiers.
                case 'codespan': return '\\texttt{' + escapeText(t.text).replace(/\\_/g, '\\_\\allowbreak{}') + '}';
                case 'br': return before.trim() ? '\\\\\n' : '';
                case 'link': {
                    const href = escapeUrl(t.href);
                    // Autolinks and bare URLs: the visible text is the URL.
                    if (!String(t.raw).startsWith('[')) return '\\url{' + href + '}';
                    return '\\href{' + href + '}{' + inline(t.tokens) + '}';
                }
                case 'image':
                    // Remote/inline images are not fetched into the archive;
                    // keep the alt text (if any) so the sentence still reads.
                    return t.text ? '\\textit{[' + escapeText(decodeEntities(t.text)) + ']}' : '';
                case 'html': return /^<br\s*\/?>$/i.test(String(t.raw).trim()) && before.trim() ? '\\\\\n' : '';
                default:
                    return escapeText(decodeEntities(t.text != null ? t.text : t.raw || ''));
            }
        }

        function block(tokens) {
            let out = '';
            for (const t of tokens || []) out += blockToken(t);
            return out;
        }

        function blockToken(t) {
            switch (t.type) {
                case 'space': return '\n';
                case 'heading': {
                    const cmd = ['section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph', 'subparagraph'][Math.min(t.depth, 6) - 1];
                    return `\\${cmd}{${inline(t.tokens)}}\n\n`;
                }
                case 'paragraph': return inline(t.tokens) + '\n\n';
                case 'text':
                    // Tight list items hold block-level 'text' tokens.
                    return (Array.isArray(t.tokens) ? inline(t.tokens) : escapeText(decodeEntities(t.text))) + '\n';
                case 'list': return list(t);
                case 'code':
                    return verbatimBlock(t.text, { frame: true });
                case 'blockquote': return '\\begin{quote}\n' + block(t.tokens).trim() + '\n\\end{quote}\n\n';
                case 'hr': return '\\par\\noindent\\rule{\\linewidth}{0.4pt}\\par\n\n';
                case 'table': return table(t);
                case 'html': return htmlBlock(t);
                case 'def': return '';
                default:
                    if (Array.isArray(t.tokens)) return inline(t.tokens) + '\n\n';
                    return escapeText(decodeEntities(t.text != null ? t.text : t.raw || '')) + '\n\n';
            }
        }

        function list(t) {
            const env = t.ordered ? 'enumerate' : 'itemize';
            let out = `\\begin{${env}}\n`;
            if (t.ordered) {
                const start = Number(t.start);
                if (enumDepth < LIST_COUNTERS.length && Number.isInteger(start) && start !== 1) {
                    out += `\\setcounter{${LIST_COUNTERS[enumDepth]}}{${start - 1}}\n`;
                }
                enumDepth++;
            }
            for (const item of t.items) {
                const box = item.task ? (item.checked ? '[$\\boxtimes$]' : '[$\\square$]') : '';
                const body = block(item.tokens).trim();
                out += `\\item${box} ${body}\n`;
            }
            if (t.ordered) enumDepth--;
            return out + `\\end{${env}}\n\n`;
        }

        function table(t) {
            const align = (t.align || []).map(a => (a === 'center' ? 'c' : a === 'right' ? 'r' : 'l'));
            const cols = align.length ? align.join('') : 'l'.repeat((t.header || []).length || 1);
            const row = cells => cells.map(c => inline(c.tokens)).join(' & ') + ' \\\\\n';
            let out = '\\begin{table}[h]\n\\centering\n\\begin{tabular}{' + cols + '}\n\\toprule\n';
            out += row(t.header || []) + '\\midrule\n';
            for (const r of t.rows || []) out += row(r);
            return out + '\\bottomrule\n\\end{tabular}\n\\end{table}\n\n';
        }

        function htmlBlock(t) {
            const raw = String(t.raw || t.text || '');
            if (/<(svg|img|canvas|video|iframe)\b/i.test(raw)) {
                // Inline SVG/HTML graphics cannot be typeset; leave a visible
                // marker (language-neutral) and a comment saying why.
                return '% inline HTML graphic omitted (see the notebook)\n\\begin{center}[\\ldots]\\end{center}\n\n';
            }
            const text = decodeEntities(raw.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, ' '))
                .replace(/\s+/g, ' ').trim();
            return text ? escapeText(text) + '\n\n' : '';
        }

        return { block, inline };
    }

    /** Convert one Markdown cell's source to a LaTeX fragment. */
    function markdownToLatex(text, options) {
        const marked = (options && options.marked) || globalThis.marked;
        const mdMath = (options && options.MdMath) || globalThis.MdMath;
        const source = String(text == null ? '' : text);
        if (!marked || !mdMath) {
            // Without the shared parser, emit escaped paragraphs: never
            // invalid LaTeX, even if formatting is lost.
            return source.split(/\n{2,}/).map(p => escapeText(p.trim())).filter(Boolean).join('\n\n') + '\n';
        }
        const tokens = marked.lexer(source);
        mdMath.transformTokens(tokens);
        return makeConverter().block(tokens).replace(/\n{3,}/g, '\n\n');
    }

    // listings has no built-in JavaScript or ClojureScript language, and an
    // unknown language= is a hard compile error, so only known ones are named.
    const LISTINGS_LANGUAGE = {
        python: 'Python',
        r: 'R',
        prolog: 'Prolog',
        bash: 'bash',
        lua: '{[5.1]Lua}',
        clojurescript: 'Lisp',
    };

    /** A code cell: syntax-coloured lstlisting when the code is ASCII,
     *  a wrapped Verbatim otherwise (listings breaks on multi-byte characters
     *  under pdfLaTeX; Verbatim goes through the preamble's mappings). */
    function codeBlock(code, lang) {
        if (isAscii(code)) {
            const l = listingsLanguage(lang);
            return `\\begin{lstlisting}${l ? `[language=${l}]` : ''}\n${guardVerbatim(code, 'lstlisting')}\n\\end{lstlisting}\n\n`;
        }
        return verbatimBlock(code, { frame: true });
    }

    /** A cell's text or error output. */
    function outputBlock(text, isError) {
        return verbatimBlock(text, { error: !!isError });
    }

    function listingsLanguage(lang) {
        return LISTINGS_LANGUAGE[String(lang || '').toLowerCase()] || null;
    }

    // LuaLaTeX fallback fonts, tried in order; only fonts that exist are
    // used (\IfFontExistsTF), because a missing named font is fatal. Noto is
    // what Overleaf and most Linux systems have; the rest are common fallbacks.
    const FALLBACK_FONTS = [
        'Noto Serif', 'Noto Sans CJK SC', 'Noto Serif CJK SC', 'Noto Sans CJK KR', 'Noto Naskh Arabic',
        'Noto Sans Arabic', 'Noto Serif Devanagari', 'Noto Sans Devanagari', 'Noto Serif Bengali',
        'Noto Sans Bengali', 'Noto Sans Symbols', 'Noto Sans Symbols2', 'Noto Sans Math',
        'FreeSerif', 'DejaVu Sans', 'Droid Sans Fallback',
    ];

    // Main-script detection, for LuaLaTeX's babel set-up. Notebooks carry
    // no language tag, so the dominant script of the prose decides.
    const SCRIPTS = [
        { id: 'arabic', re: /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/g, rtl: true,
          // Fonts with a '-' glyph first: an explicit hyphen in a word is a
          // discretionary, which the fallback chain does not reach (Noto
          // Naskh Arabic has no '-', so "SWI-Prolog" showed a box).
          fonts: ['Amiri', 'Noto Sans Arabic', 'FreeSerif', 'Noto Naskh Arabic', 'DejaVu Sans'] },
        { id: 'bengali', re: /[\u0980-\u09FF]/g,
          fonts: ['Noto Serif Bengali', 'Noto Sans Bengali', 'FreeSerif'] },
        { id: 'hindi', re: /[\u0900-\u097F]/g,
          fonts: ['Noto Serif Devanagari', 'Noto Sans Devanagari', 'FreeSerif'] },
        { id: 'korean', re: /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/g,
          fonts: ['Noto Serif CJK KR', 'Noto Sans CJK KR'] },
        { id: 'cjk', re: /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF]/g },
        { id: 'russian', re: /[\u0400-\u04FF]/g,
          fonts: ['Noto Serif', 'FreeSerif', 'DejaVu Serif'] },
    ];
    const JAPANESE = { id: 'japanese', fonts: ['Noto Serif CJK JP', 'Noto Sans CJK JP', 'Droid Sans Fallback'] };
    const CHINESE = { id: 'chinese-simplified', fonts: ['Noto Serif CJK SC', 'Noto Sans CJK SC', 'Droid Sans Fallback'] };

    /** The babel language for the notebook's dominant non-Latin script, or
     *  null for Latin-script notebooks (which need no babel set-up). */
    function detectScript(body) {
        // Code and output blocks are usually ASCII and do not decide it.
        const prose = String(body).replace(/\\begin\{(Verbatim|lstlisting)\}[\s\S]*?\\end\{\1\}/g, '');
        const letters = (prose.match(/\p{L}/gu) || []).length;
        let best = null, bestCount = 0;
        for (const sc of SCRIPTS) {
            const n = (prose.match(sc.re) || []).length;
            if (n > bestCount) { best = sc; bestCount = n; }
        }
        if (!best || bestCount < 20 || bestCount < letters * 0.2) return null;
        if (best.id === 'cjk') {
            const kana = (prose.match(/[\u3040-\u30FF]/g) || []).length;
            return kana >= bestCount * 0.05 ? JAPANESE : CHINESE;
        }
        return best;
    }

    /** LuaLaTeX-only babel preamble for a detected script: hyphenation,
     *  line breaking (CJK), shaping (Indic) and right-to-left paragraphs
     *  (Arabic). English stays loaded for code, which is always LTR. */
    function babelPreamble(sc) {
        if (!sc) return '';
        const fontTries = (sc.fonts || []).map(f => `\\scirepl@pickfont{${f}}`).join('');
        // Arabic script is not hyphenated, and Arabic fonts may have no '-'
        // glyph for TeX to insert at a break.
        const opts = 'Renderer=HarfBuzz, RawFeature={fallback=scirepl}' + (sc.rtl ? ', HyphenChar=None' : '');
        return `    \\usepackage[${sc.rtl ? 'bidi=basic,' : ''}english]{babel}
    \\babelprovide[import, main]{${sc.id}}
    \\makeatletter
    \\def\\scirepl@font{}
    \\def\\scirepl@pickfont#1{\\ifx\\scirepl@font\\@empty\\IfFontExistsTF{#1}{\\def\\scirepl@font{#1}}{}\\fi}
    ${fontTries}
    \\ifx\\scirepl@font\\@empty\\else
      \\babelfont[${sc.id}]{rm}[${opts}]{\\scirepl@font}
      \\babelfont[${sc.id}]{sf}[${opts}]{\\scirepl@font}
    \\fi
    \\makeatother
`;
    }

    /** With babel, code and output blocks are typeset in English, so they
     *  stay left-to-right (and keep Latin fonts) inside RTL or CJK prose. */
    //  The cell's "In [n] (Language)" header goes in the same block, or RTL
    //  layout reorders its brackets ("[In [1"). In RTL documents a Verbatim
    //  frame is drawn with only its left rule: fancyvrb's full frame is
    //  mis-positioned under babel's bidi (the rules shift off the page).
    function ltrCodeBlocks(body, rtl) {
        const header = String.raw`(?:\\noindent\\textbf\{In \[[^\]\n]*\]\}[^\n]*\n\n)?`;
        const block = String.raw`\\begin\{(Verbatim|lstlisting)\}[\s\S]*?\\end\{\1\}`;
        return body.replace(new RegExp(header + block, 'g'), m => {
            const inner = rtl ? m.replace(/^(\\begin\{Verbatim\}\[[^\]\n]*)frame=single/m, '$1frame=leftline') : m;
            return `\\begin{otherlanguage}{english}\n${inner}\n\\end{otherlanguage}`;
        });
    }

    /** The full document the LaTeX export writes. Kept here (not inline in
     *  export.js) so the Node test compiles exactly what users download.
     *
     *  Engine-aware: pdfLaTeX (the usual default) gets inputenc plus symbol
     *  mappings and prints a bold ? for anything else it cannot typeset;
     *  LuaLaTeX gets fontspec with per-script fallback fonts, which is what
     *  notebooks in Arabic, Bengali, Chinese, Hindi, Japanese, Korean or
     *  Russian need. */
    function documentLatex({ title, date, body }) {
        const tryFonts = FALLBACK_FONTS.map(f => `\\scirepl@tryfont{${f}}`).join('');
        const script = detectScript(body);
        // Without babel (pdfLaTeX, or a Latin-script notebook) the
        // otherlanguage environment is undefined; define it as a no-op.
        const docBody = script ? ltrCodeBlocks(body, !!script.rtl) : body;
        return `% Exported from SciREPL. Compiles with pdfLaTeX; use LuaLaTeX for
% notebooks in non-Latin scripts (Arabic, Bengali, Chinese, Hindi,
% Japanese, Korean, Russian, ...). In Overleaf: Menu > Compiler.
\\documentclass[11pt]{article}

\\usepackage{iftex}
\\usepackage{amsmath,amssymb}
\\usepackage{newunicodechar}
\\ifPDFTeX
  \\usepackage[utf8]{inputenc}
  \\usepackage[T1]{fontenc}
  \\usepackage{textcomp}
${newUnicodeCharLines(PDFTEX_SYMBOL_MAP)}
  % Any other character pdfLaTeX cannot typeset prints as a bold ?.
  \\makeatletter
  % Warn once, not per character: a long notebook in a non-Latin script
  % has tens of thousands of them, which makes the run crawl.
  \\def\\UTFviii@undefined@err#1{\\textbf{?}\\ifx\\scirepl@warned\\relax\\else
    \\global\\let\\scirepl@warned\\relax
    \\PackageWarningNoLine{scirepl}{Characters pdfLaTeX cannot typeset were shown as ?. Compile with LuaLaTeX instead}\\fi}
  \\makeatother
\\else
  \\usepackage{fontspec}
  \\ifLuaTeX
    \\makeatletter
    \\def\\scirepl@fallback{}
    \\def\\scirepl@tryfont#1{\\IfFontExistsTF{#1}{\\edef\\scirepl@fallback{\\scirepl@fallback"#1:mode=harf;",}}{}}
    ${tryFonts}
    \\directlua{luaotfload.add_fallback("scirepl", {\\scirepl@fallback})}
    \\makeatother
    \\setmainfont{Latin Modern Roman}[RawFeature={fallback=scirepl}]
    \\setsansfont{Latin Modern Sans}[RawFeature={fallback=scirepl}]
    \\setmonofont{Latin Modern Mono}[Renderer=HarfBuzz, RawFeature={fallback=scirepl}]
${babelPreamble(script)}  \\fi
\\fi
% babel's format-level hyphen.cfg predefines \\otherlanguage as a "Not
% loaded" error, so test for the package, not the command.
\\makeatletter
\\@ifpackageloaded{babel}{}{\\def\\otherlanguage#1{}\\def\\endotherlanguage{}}
\\makeatother
${newUnicodeCharLines(EMOJI_MAP)}

\\usepackage{listings}
\\usepackage{xcolor}
\\usepackage{fvextra}
\\usepackage{graphicx}
\\usepackage{booktabs}
\\usepackage[normalem]{ulem}
\\usepackage[margin=1in]{geometry}
% Long identifiers in prose: allow looser spacing rather than overflow.
\\setlength{\\emergencystretch}{3em}
\\usepackage{hyperref}

\\lstset{
  basicstyle=\\ttfamily\\small,
  breaklines=true,
  frame=single,
  backgroundcolor=\\color{gray!10},
  numbers=none,
  tabsize=4,
  showstringspaces=false,
  keywordstyle=\\color{blue!70},
  commentstyle=\\color{green!50!black},
  stringstyle=\\color{red!60}
}

\\title{${escapeText(title)}}
\\author{SciREPL}
\\date{${escapeText(date)}}

\\begin{document}

\\maketitle

${docBody}
\\end{document}
`;
    }

    globalThis.LatexMd = {
        escapeText, escapeUrl, guardVerbatim, stripInvisible, isAscii,
        markdownToLatex, listingsLanguage, codeBlock, outputBlock, documentLatex, detectScript,
    };
})();
