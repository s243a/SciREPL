/**
 * app.js — Sci REPL main application.
 * Initializes language kernels via KernelManager, manages the REPL loop,
 * and handles card creation. Supports editable cells, markdown/code cell
 * types, and multiple languages (Python, Prolog).
 */

(function () {
    'use strict';

    // ---- DOM refs ----
    const overlay = document.getElementById('loading-overlay');
    const badge = document.getElementById('status-badge');
    const input = document.getElementById('code-input');
    const runBtn = document.getElementById('run-btn');
    const cellTypeToggle = document.getElementById('cell-type-toggle');
    const langSelector = document.getElementById('lang-selector');

    // Generated UI keeps its translation provenance on the element so an
    // already-open editor/card is updated by i18n.applyToDom() when the user
    // changes display language.
    function setUiText(el, key, vars) {
        if (el) window.setI18nText(el, key, vars);
        return el;
    }

    function setUiAttr(el, attribute, key, vars) {
        if (el) window.setI18nAttr(el, attribute, key, vars);
        return el;
    }

    let editActionLayoutFrame = 0;

    function editActionRowCount(actions) {
        const rows = [];
        for (const control of actions.querySelectorAll(
            ':scope > button, :scope > select, :scope > .language-selector-shell')) {
            const top = control.getBoundingClientRect().top;
            if (!rows.some((known) => Math.abs(known - top) < 1)) rows.push(top);
        }
        return rows.length;
    }

    /**
     * Keep the full translated "Run all below" wording whenever two compact
     * toolbar rows are enough. If a narrow viewport plus the current locale
     * would require a third row, substitute the documented ▶↓ glyph. The
     * button keeps its complete translated aria-label and title.
     */
    function updateEditActionCompaction() {
        cancelAnimationFrame(editActionLayoutFrame);
        for (const button of document.querySelectorAll('.cell-run-below-btn')) {
            button.classList.remove('cell-action-icon-only');
        }
        if (window.innerWidth > 480) return;
        editActionLayoutFrame = requestAnimationFrame(() => {
            for (const actions of document.querySelectorAll('.cell-edit-actions')) {
                if (editActionRowCount(actions) > 2) {
                    actions.querySelector('.cell-run-below-btn')
                        ?.classList.add('cell-action-icon-only');
                }
            }
        });
    }

    window.addEventListener('resize', updateEditActionCompaction);
    document.addEventListener('i18n:changed', updateEditActionCompaction);

    function setStatus(key, vars, className) {
        setUiText(badge, key, vars);
        if (className) badge.className = className;
    }

    // Run-state ownership. Several paths execute code (the composer, cell
    // re-runs, imports with autoExecute) and they can overlap: an Insert from
    // Help may land while a cell is running. Each path brackets its work with
    // beginRun()/endRun(); only the last one to finish re-enables Run and
    // reports Ready, so no path restores a stale snapshot of another's state.
    let runsInFlight = 0;
    // Of those, the ones that execute code (an Insert from Help does not):
    // a new run is refused only while one of these is going.
    let executingRuns = 0;

    function beginRun(executes = true) {
        runsInFlight++;
        if (executes) executingRuns++;
        runBtn.disabled = true;
    }

    function endRun(executes = true) {
        runsInFlight = Math.max(0, runsInFlight - 1);
        if (executes) executingRuns = Math.max(0, executingRuns - 1);
        if (runsInFlight === 0) {
            setStatus('status.ready', undefined, 'ready');
            runBtn.disabled = false;
        } else {
            runBtn.disabled = true;
            setStatus('app.status.running', undefined, 'running');
        }
    }

    // One execution writes output at a time. Output goes to the shared
    // window._currentOutputCard, so overlapping runs (a cell's Run during a
    // composer run, Run All Below, an import that runs its cells) would write
    // into each other's cards. Each run holds the pointer for its whole
    // execution, including error rendering; the next one waits its turn.
    let outputChain = Promise.resolve();
    // With a cell, /nb/ is pinned to that cell and its notebook for the run
    // (see NotebookVFS.beginRun): a notebook switch mid-run cannot redirect
    // the run's /nb/ reads and writes to the other notebook.
    function withOutputCard(card, fn, cell = null) {
        const run = outputChain.then(async () => {
            window._currentOutputCard = card;
            const vfs = cell && window.notebookVFS && window.notebookVFS.beginRun ? window.notebookVFS : null;
            if (vfs) vfs.beginRun(cell);
            try {
                return await fn();
            } finally {
                if (vfs) vfs.endRun(cell);
                if (window._currentOutputCard === card) window._currentOutputCard = null;
            }
        });
        outputChain = run.catch(() => { });
        return run;
    }

    function clearUiText(el) {
        if (!el) return;
        el.textContent = '';
        el.removeAttribute('data-i18n');
        el.removeAttribute('data-i18n-vars');
    }

    // Cell counter on window for notebook switching
    if (window._cellCounter === undefined) {
        window._cellCounter = window.sessionManager ? window.sessionManager.session.cellCounter : 0;
    }

    // Restore draft input immediately (before Pyodide loads)
    try {
        const draftInput = sessionStorage.getItem('scirepl_draft_input');
        if (draftInput && input) {
            input.value = draftInput;
            sessionStorage.removeItem('scirepl_draft_input');
        }
    } catch (e) { /* sessionStorage unavailable */ }

    /**
     * Get the active REPL container element.
     * Uses NotebookManager's active notebook container if available,
     * otherwise falls back to the default #repl element.
     */
    function getRepl() {
        if (window.notebookManager) {
            const nb = window.notebookManager.getActiveNotebook();
            if (nb && nb.replContainer) return nb.replContainer;
        }
        return document.getElementById('repl');
    }

    // Current input bar cell type: 'code' or 'markdown'
    let currentCellType = 'code';

    function syncInputDirection() {
        if (input) input.dir = currentCellType === 'markdown' ? 'auto' : 'ltr';
    }
    syncInputDirection();

    // Track all cells for export and re-evaluation
    // Each entry: { id, code, type: 'code'|'markdown', language: 'python'|'prolog', inputCard, outputCard }
    if (!window._cells) window._cells = [];

    if (window.sessionManager) {
        window.sessionManager.session.historyIndex = -1;
    }

    // ---- Language selector ----

    function getCurrentLanguage() {
        return langSelector ? langSelector.value : 'python';
    }

    // Derive label/placeholder from FileIO.LANGUAGE_META so new languages
    // can't drift out of these maps again.
    function langLabel(lang) {
        // class declarations are lexical globals, not window properties
        const meta = ((typeof FileIO !== 'undefined' && FileIO.LANGUAGE_META) || []).find(m => m.id === lang);
        return meta ? meta.label : null;
    }

    function setCodePlaceholder(lang) {
        setUiAttr(input, 'placeholder', 'app.input.codePlaceholder', {
            language: langLabel(lang) || 'Python'
        });
    }

    function refreshInputBarLocalization() {
        syncInputDirection();
        if (currentCellType === 'markdown') {
            // Md is the literal Markdown abbreviation used by the cell format.
            cellTypeToggle.textContent = 'Md';
            cellTypeToggle.removeAttribute('data-i18n');
            setUiAttr(input, 'placeholder', 'app.input.markdownPlaceholder');
        } else {
            setUiText(cellTypeToggle, 'inputControls.code');
            setCodePlaceholder(getCurrentLanguage());
        }
    }

    if (langSelector) {
        langSelector.addEventListener('change', () => {
            const lang = langSelector.value;
            if (window.kernelManager) {
                window.kernelManager.setLanguage(lang);
            }
            // Update visual styling (style.css defines <lang>-active per language)
            langSelector.className = lang === 'python' ? '' : lang + '-active';
            // Update placeholder
            if (currentCellType === 'code') {
                setCodePlaceholder(lang);
            }
        });
    }

    // ---- Cell type toggle ----

    cellTypeToggle.addEventListener('click', () => {
        if (currentCellType === 'code') {
            currentCellType = 'markdown';
            cellTypeToggle.textContent = 'Md';
            cellTypeToggle.removeAttribute('data-i18n');
            cellTypeToggle.classList.add('markdown-active');
            setUiAttr(input, 'placeholder', 'app.input.markdownPlaceholder');
        } else {
            currentCellType = 'code';
            setUiText(cellTypeToggle, 'inputControls.code');
            cellTypeToggle.classList.remove('markdown-active');
            setCodePlaceholder(getCurrentLanguage());
        }
        syncInputDirection();
        if (window.notifyComposerContextChanged) window.notifyComposerContextChanged();
    });

    // ---- App startup (no kernel init — kernels load lazily) ----

    async function startApp() {
        // Apply saved preferences
        if (localStorage.getItem('scirepl_mobile_emulation') === '1') {
            document.body.classList.add('force-mobile');
        }

        // Drive the language selector(s) from the active build profile. The
        // hardcoded <option>s in index.html are a fallback; this replaces them
        // with the profile-available set (e.g. `mini` drops python/prolog/r).
        if (window.fileIO && window.fileIO._rebuildLanguageDropdowns) {
            try { window.fileIO._rebuildLanguageDropdowns(); } catch (_) {}
        }

        const defaultLang = localStorage.getItem('scirepl_default_language');
        // Honor the saved default if the user has it enabled (which may include a
        // CDN language the profile doesn't ship by default).
        const defaultOk = defaultLang && (!window.fileIO || !window.fileIO._getEnabledLanguages
            || window.fileIO._getEnabledLanguages().has(defaultLang));
        if (defaultLang && defaultOk && window.kernelManager) {
            try {
                window.kernelManager.setLanguage(defaultLang);
                const sel = document.getElementById('lang-selector');
                if (sel) sel.value = defaultLang;
                if (window.notifyComposerContextChanged) window.notifyComposerContextChanged();
            } catch (_) { /* ignore if kernel not registered */ }
        }

        overlay.classList.add('hidden');
        refreshInputBarLocalization();
        setStatus('status.ready', undefined, 'ready');
        runBtn.disabled = false;

        // Restore saved cells
        await restoreSession();

        input.focus();
        // Startup consumers such as What's New must wait until restoration and
        // the app's own focus hand-off are complete, or a modal opened on a
        // timer can have focus stolen back into the editor behind it.
        window.__SCIREPL_APP_READY = true;
        document.dispatchEvent(new CustomEvent('scirepl:app-ready'));
    }

    // ---- Markdown rendering ----

    /**
     * Render markdown text to HTML with KaTeX math support.
     * Supports $inline$ and $$display$$ math blocks.
     */
    // Math rendering is TOKEN-STRUCTURAL: the source is lexed by marked
    // FIRST (links, labels, references, autolinks, raw HTML, emphasis, and
    // all code forms become their own tokens), and math is then recognized
    // ONLY inside eligible text/escape runs of that tree (md_math.js
    // transformTokens) — so a '$' in ordinary text can never close inside
    // any nested construct. The math tokens render via renderer-only
    // extensions; no raw-source scanning, no placeholder strings, no
    // whole-HTML String.replace.
    let _mathExtensionsInstalled = false;
    function _installMathExtensions() {
        if (_mathExtensionsInstalled) return;
        _mathExtensionsInstalled = true;
        marked.use({
            extensions: window.MdMath.markedExtensions((tex, display) => {
                try {
                    return katex.renderToString(tex, { throwOnError: false, displayMode: display });
                } catch (e) {
                    const esc = tex.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                    return `<code>${esc}</code>`;
                }
            }),
        });
    }

    function renderMarkdown(text) {
        _installMathExtensions();
        const tokens = marked.lexer(text);
        window.MdMath.transformTokens(tokens);
        let html = marked.parser(tokens);

        // marked accepts raw HTML. Keep it inert across initial import,
        // session restore, and later markdown re-rendering.
        if (window.fileIO && window.fileIO._sanitizeImportedHtml) {
            html = window.fileIO._sanitizeImportedHtml(html);
        }
        return html;
    }

    // ---- Card creation ----

    function isSourceOnlyCell(code, cellType, language) {
        if (cellType === 'markdown') return false;

        let effectiveCode = String(code || '');
        const magicMatch = effectiveCode.match(/^%%(\w+)\s*\n([\s\S]*)$/);
        if (magicMatch) {
            effectiveCode = magicMatch[2];
        }

        const firstLine = effectiveCode.trimStart().split(/\r?\n/, 1)[0].trim().toLowerCase();
        return firstLine === '#!source';
    }

    function updateSourceOnlyIndicator(inputCard, code, cellType, language) {
        if (!inputCard) return;

        const sourceOnly = isSourceOnlyCell(code, cellType, language);
        let indicator = inputCard.querySelector('.source-only-badge');

        if (sourceOnly && !indicator) {
            indicator = document.createElement('span');
            indicator.className = 'cell-mode-badge source-only-badge';
            setUiText(indicator, 'app.cell.sourceOnly.label');
            indicator.setAttribute('role', 'note');
            setUiAttr(indicator, 'title', 'app.cell.sourceOnly.description');
            setUiAttr(indicator, 'aria-label', 'app.cell.sourceOnly.description');

            const languageBadge = inputCard.querySelector('.lang-badge');
            const promptIcon = inputCard.querySelector('.prompt-icon');
            (languageBadge || promptIcon)?.insertAdjacentElement('afterend', indicator);
        } else if (!sourceOnly && indicator) {
            indicator.remove();
        }

        inputCard.classList.toggle('card-source-only', sourceOnly);
        if (sourceOnly) inputCard.dataset.sourceOnly = 'true';
        else delete inputCard.dataset.sourceOnly;
    }

    function createInputCard(code, cellId, cellType, language) {
        const card = document.createElement('div');
        const isMarkdown = cellType === 'markdown';
        card.className = 'card card-input' + (isMarkdown ? ' card-markdown' : '');
        card.dataset.cellId = cellId;
        card.dataset.cellType = cellType;
        card.dataset.language = language || 'python';

        const typeLabel = isMarkdown ? 'Md' : 'In';
        const langBadge = !isMarkdown
            ? ` <span class="lang-badge lang-${language || 'python'}">${language || 'python'}</span>`
            : '';
        card.draggable = true;
        card.innerHTML = `
            <div class="card-label">
                <span class="cell-drag-handle">⠿</span>
                <span class="prompt-icon">${typeLabel} [${cellId}]</span>${langBadge}
                <button class="cell-move-btn cell-move-up">▲</button>
                <button class="cell-move-btn cell-move-down">▼</button>
                <button class="cell-edit-btn">✎</button>
                <button class="cell-delete-btn">✕</button>
            </div>
            <pre dir="${isMarkdown ? 'auto' : 'ltr'}"${isMarkdown ? ' class="md-source"' : ''}>${isMarkdown ? escapeHtml(code) : '<code>' + highlightCode(code, language) + '</code>'}</pre>
        `;
        setUiAttr(card.querySelector('.cell-drag-handle'), 'title', 'app.cell.actions.dragTitle');
        setUiAttr(card.querySelector('.cell-move-up'), 'title', 'app.cell.actions.moveUpTitle');
        setUiAttr(card.querySelector('.cell-move-down'), 'title', 'app.cell.actions.moveDownTitle');
        setUiAttr(card.querySelector('.cell-edit-btn'), 'title', 'app.cell.actions.editTitle');
        setUiAttr(card.querySelector('.cell-delete-btn'), 'title', 'app.cell.actions.deleteTitle');
        updateSourceOnlyIndicator(card, code, cellType, language || 'python');
        card.querySelector('.cell-edit-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            enterEditMode(card, cellId);
        });
        card.querySelector('.cell-delete-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            deleteCell(cellId);
        });
        card.querySelector('.cell-move-up').addEventListener('click', (e) => {
            e.stopPropagation();
            moveCellUp(cellId);
        });
        card.querySelector('.cell-move-down').addEventListener('click', (e) => {
            e.stopPropagation();
            moveCellDown(cellId);
        });

        // Drag-and-drop: only allow drag from the handle
        // Track whether mousedown/touchstart originated on the handle
        let _dragFromHandle = false;
        card.querySelector('.cell-drag-handle').addEventListener('mousedown', () => {
            _dragFromHandle = true;
        });
        card.addEventListener('dragstart', (e) => {
            if (!_dragFromHandle) {
                e.preventDefault();
                return;
            }
            _dragFromHandle = false;
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', String(cellId));
            card.classList.add('dragging');
        });
        card.addEventListener('dragend', () => {
            _dragFromHandle = false;
            card.classList.remove('dragging');
            _clearDragIndicators();
        });

        // Double-click or long-press prompt icon to set/edit cell name
        const promptIcon = card.querySelector('.prompt-icon');
        if (promptIcon) {
            const renameCellPrompt = () => {
                const cell = window._cells.find(c => c.id === cellId);
                if (!cell) return;
                const modal = document.getElementById('rename-cell-modal');
                const input = document.getElementById('rename-cell-input');
                const okBtn = document.getElementById('rename-cell-ok');
                const cancelBtn = document.getElementById('rename-cell-cancel');
                if (!modal || !input) return;

                input.value = cell.name || '';
                modal.classList.remove('hidden');
                setTimeout(() => { input.focus(); input.select(); }, 50);

                const cleanup = () => {
                    modal.classList.add('hidden');
                    okBtn.removeEventListener('click', onOk);
                    cancelBtn.removeEventListener('click', onCancel);
                    modal.querySelector('.modal-close').removeEventListener('click', onCancel);
                };
                const onOk = () => {
                    cleanup();
                    if (window.notebookVFS) {
                        const idx = window._cells.indexOf(cell);
                        if (idx >= 0) {
                            window.notebookVFS._setCellName(idx, input.value.trim());
                            saveCellsToSession();
                        }
                    }
                };
                const onCancel = () => { cleanup(); };
                okBtn.addEventListener('click', onOk);
                cancelBtn.addEventListener('click', onCancel);
                modal.querySelector('.modal-close').addEventListener('click', onCancel);
                input.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') onOk();
                    if (e.key === 'Escape') onCancel();
                }, { once: true });
            };

            promptIcon.addEventListener('dblclick', (e) => {
                e.stopPropagation();
                renameCellPrompt();
            });

            // Long-press for mobile — contextmenu fires on Android long-press
            promptIcon.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                renameCellPrompt();
            });

            setUiAttr(promptIcon, 'title', 'app.cell.actions.nameTitle');
        }

        getRepl().appendChild(card);
        return card;
    }

    function createOutputCard(cellId, cellType) {
        const card = document.createElement('div');
        const isMarkdown = cellType === 'markdown';
        card.className = 'card card-output' + (isMarkdown ? ' card-markdown-output' : '');
        card.dataset.cellId = cellId;

        if (isMarkdown) {
            card.innerHTML = `<div class="card-body markdown-body" dir="auto"></div>`;
        } else {
            card.innerHTML = `
                <div class="card-label">
                    <span>Out [${cellId}]</span>
                </div>
                <div class="card-body"></div>
            `;
        }
        getRepl().appendChild(card);
        return card;
    }

    function escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }

    /** Syntax-highlight code using highlight.js if available. Falls back to escapeHtml. */
    function highlightCode(code, language) {
        if (typeof window.hljs !== 'undefined') {
            const langMap = { python: 'python', javascript: 'javascript', r: 'r', typr: 'r', bash: 'bash', prolog: 'prolog', lua: 'lua' };
            const hljsLang = langMap[language];
            if (hljsLang && window.hljs.getLanguage(hljsLang)) {
                try { return window.hljs.highlight(code, { language: hljsLang }).value; } catch (e) { /* fall through */ }
            }
        }
        return escapeHtml(code);
    }

    /** Set the code content of an input card's <pre>, applying syntax highlighting. */
    function setPreHighlighted(pre, code, language, isMarkdown) {
        if (isMarkdown) {
            pre.textContent = code;
        } else {
            pre.innerHTML = '<code>' + highlightCode(code, language) + '</code>';
        }

        const inputCard = pre.closest('.card-input');
        if (inputCard) {
            updateSourceOnlyIndicator(inputCard, code, isMarkdown ? 'markdown' : 'code', language);
        }
    }

    // ---- Editable cells ----

    // What an open editor holds is a draft: its text, cell type and language
    // stay out of the cell until Run or Run All Below applies all three
    // together. editorStates maps each editor to:
    //   base          the cell's code (as the textarea reports it), type and
    //                 language that the draft is compared with
    //   type/language the draft's own, shown by the editor's controls
    //   setMode(type, language)  changes those and the controls
    const editorStates = new WeakMap();

    function cellMode(cell) {
        return { type: cell?.type || 'code', language: cell?.language || 'python' };
    }

    function editorIsDirty(editor) {
        const st = editorStates.get(editor);
        return editor.value !== st.base.code || st.type !== st.base.type
            || st.language !== st.base.language;
    }

    /** The editor's draft, or undefined when it matches the cell. */
    function editorDraft(editor) {
        if (!editorIsDirty(editor)) return undefined;
        const { type, language } = editorStates.get(editor);
        return { code: editor.value, type, language };
    }

    /** A draft read back from storage, or undefined if it is not one. */
    function savedDraft(draft) {
        if (!draft || typeof draft.code !== 'string') return undefined;
        return {
            code: draft.code,
            type: draft.type === 'markdown' ? 'markdown' : 'code',
            language: typeof draft.language === 'string' && draft.language ? draft.language : 'python'
        };
    }

    function fitEditorHeight(editor) {
        editor.style.height = 'auto';
        editor.style.height = Math.min(editor.scrollHeight, 300) + 'px';
    }

    /**
     * Bring a cell's open editor up to date after something else changed the
     * cell. An unchanged editor follows the cell; a draft is kept whole.
     */
    function syncOpenEditor(cell) {
        const editor = cell.inputCard && cell.inputCard.querySelector('.cell-editor');
        if (!editor) return;
        const st = editorStates.get(editor);
        const draft = editorDraft(editor);
        editor.value = cell.code || '';
        st.base = { code: editor.value, ...cellMode(cell) };
        if (draft) editor.value = draft.code;
        else st.setMode(st.base.type, st.base.language);
        fitEditorHeight(editor);
    }

    /**
     * Show cell.code after something other than the cell's own editor changed
     * it (/nb/ or /workbook/ writes, Replace).
     */
    function showCellCode(cell) {
        if (!cell.inputCard) return;
        const pre = cell.inputCard.querySelector('pre');
        if (pre) setPreHighlighted(pre, cell.code || '', cell.language || 'python', cell.type === 'markdown');
        syncOpenEditor(cell);
    }

    /** Set a cell's language and its badge. */
    function setCellLanguage(cell, language) {
        cell.language = language;
        cell.inputCard.dataset.language = language;
        cell.inputCard.querySelector('.lang-badge')?.remove();
        const labelSpan = cell.inputCard.querySelector('.prompt-icon');
        if (labelSpan) {
            const badge = document.createElement('span');
            badge.className = 'lang-badge lang-' + language;
            badge.textContent = language;
            labelSpan.insertAdjacentElement('afterend', badge);
        }
        updateSourceOnlyIndicator(cell.inputCard, cell.code, cell.type, language);
    }

    /**
     * Open a cell's editor. `draft` is an unsaved { code, type, language }
     * restored from the last session; it is put back without taking the focus.
     */
    function enterEditMode(inputCard, cellId, draft) {
        if (inputCard.classList.contains('editing')) return;
        inputCard.classList.add('editing');

        const cell = window._cells.find(c => c.id === cellId);

        const pre = inputCard.querySelector('pre');

        const textarea = document.createElement('textarea');
        textarea.className = 'cell-editor';
        textarea.value = cell ? (cell.code || '') : pre.textContent;
        const baseCode = textarea.value;
        textarea.setAttribute('autocapitalize', 'off');
        textarea.setAttribute('autocomplete', 'off');
        pre.replaceWith(textarea);
        textarea.addEventListener('input', () => fitEditorHeight(textarea));

        const actions = document.createElement('div');
        actions.className = 'cell-edit-actions';
        const cellLang = cell ? (cell.language || 'python') : 'python';
        // All known languages; the per-cell dropdown is filtered to the user's
        // enabled set below (which may include CDN languages the profile doesn't
        // enable by default).
        const _langMeta = (window.fileIO && window.fileIO.constructor.LANGUAGE_META) || [
            {id:'python',label:'Python',abbrev:'Py'},{id:'r',label:'R',abbrev:'R'},
            {id:'prolog',label:'Prolog',abbrev:'PL'},{id:'bash',label:'Bash',abbrev:'Sh'},
            {id:'javascript',label:'JavaScript',abbrev:'JS'},{id:'lua',label:'Lua',abbrev:'Lua'}
        ];
        const _enabled = window.fileIO ? window.fileIO._getEnabledLanguages() : new Set(_langMeta.map(l=>l.id));
        const _langOpts = _langMeta
            .filter(l => _enabled.has(l.id) || l.id === cellLang) // always include current cell's lang
            .map(l => {
                const text = l.abbrev === l.label ? l.label : `${l.abbrev} - ${l.label}`;
                return `<option value="${l.id}"${cellLang === l.id ? ' selected' : ''}>${text}</option>`;
            })
            .join('');
        const _cellLangMeta = _langMeta.find(l => l.id === cellLang) || _langMeta[0];
        actions.innerHTML = `
            <button class="cell-type-switch-btn"></button>
            <span class="language-selector-shell cell-language-selector-shell">
                <select class="cell-lang-switch" dir="ltr">${_langOpts}</select>
                <span class="language-selector-abbrev" aria-hidden="true">${_cellLangMeta?.abbrev || ''}</span>
            </span>
            <button class="cell-lang-apply-all"></button>
            <button class="cell-run-btn"></button>
            <button class="cell-run-below-btn">
                <span class="cell-run-below-icon-full" aria-hidden="true">▶▶</span>
                <span class="cell-run-below-icon-compact" aria-hidden="true">▶↓</span>
                <span class="cell-run-below-label"></span>
            </button>
            <button class="cell-cancel-btn"></button>
        `;
        inputCard.appendChild(actions);

        const typeSwitch = actions.querySelector('.cell-type-switch-btn');
        setUiAttr(actions.querySelector('.cell-lang-switch'), 'title', 'app.cell.actions.languageTitle');
        setUiAttr(actions.querySelector('.cell-lang-switch'), 'aria-label', 'app.cell.actions.languageTitle');
        setUiText(actions.querySelector('.cell-lang-apply-all'), 'app.cell.actions.applyLanguageAllShort');
        setUiAttr(actions.querySelector('.cell-lang-apply-all'), 'title', 'app.cell.actions.applyLanguageAllTitle');
        setUiText(actions.querySelector('.cell-run-btn'), 'inputControls.run');
        const runBelowButton = actions.querySelector('.cell-run-below-btn');
        setUiText(runBelowButton.querySelector('.cell-run-below-label'), 'app.cell.actions.runAllBelow');
        setUiAttr(runBelowButton, 'aria-label', 'app.cell.actions.runAllBelow');
        setUiAttr(runBelowButton, 'title', 'app.cell.actions.runAllBelow');
        setUiText(actions.querySelector('.cell-cancel-btn'), 'common.cancel');
        updateEditActionCompaction();

        // The type and language controls change the draft, not the cell.
        const langSwitch = actions.querySelector('.cell-lang-switch');
        const state = { base: { code: baseCode, ...cellMode(cell) }, ...cellMode(cell) };
        editorStates.set(textarea, state);
        state.setMode = (type, language) => {
            state.type = type;
            state.language = language;
            const isMarkdown = type === 'markdown';
            if (isMarkdown) {
                // Md is the literal Markdown abbreviation used by the cell format.
                typeSwitch.textContent = 'Md';
                typeSwitch.removeAttribute('data-i18n');
            } else {
                setUiText(typeSwitch, 'inputControls.code');
            }
            typeSwitch.classList.toggle('markdown-active', isMarkdown);
            textarea.spellcheck = isMarkdown;
            textarea.dir = isMarkdown ? 'auto' : 'ltr';
            const meta = _langMeta.find(l => l.id === language);
            if (![...langSwitch.options].some(o => o.value === language)) {
                const text = !meta || meta.abbrev === meta.label ? (meta?.label || language) : `${meta.abbrev} - ${meta.label}`;
                langSwitch.add(new Option(text, language));
            }
            langSwitch.value = language;
            const abbrev = actions.querySelector('.language-selector-abbrev');
            if (abbrev) abbrev.textContent = meta ? meta.abbrev : language;
            updateSourceOnlyIndicator(inputCard, textarea.value, type, language);
        };
        if (draft) textarea.value = draft.code;
        state.setMode(draft ? draft.type : state.type, draft ? draft.language : state.language);
        fitEditorHeight(textarea);

        langSwitch.addEventListener('change', () => state.setMode(state.type, langSwitch.value));
        typeSwitch.addEventListener('click', () => {
            state.setMode(state.type === 'markdown' ? 'code' : 'markdown', state.language);
        });

        // Apply language to all code cells (skip cells with %% magic). This is
        // a notebook-wide command, so it applies at once; open editors of the
        // cells it changes take the language too.
        actions.querySelector('.cell-lang-apply-all').addEventListener('click', () => {
            const newLang = state.language;
            for (const c of window._cells) {
                if (c.type === 'markdown') continue;
                if (c.code && c.code.match(/^%%\w+/)) continue;
                setCellLanguage(c, newLang);
                syncOpenEditor(c);
                const st = editorStates.get(c.inputCard.querySelector('.cell-editor'));
                if (st) st.setMode(st.type, newLang);
            }
            // Also update the main language selector
            if (langSelector) langSelector.value = newLang;
            if (window.kernelManager) window.kernelManager.setLanguage(newLang);
            if (window.notifyComposerContextChanged) window.notifyComposerContextChanged();
            collectEditorDrafts();
            saveCellsToSession();
        });

        // While another run is busy, say so and keep the editor open with
        // the draft, before anything is closed (like the composer). Markdown
        // only re-renders, so it is not held back.
        const busy = (below) => {
            if (executingRuns === 0 || (!below && state.type === 'markdown')) return false;
            notify('app.notices.runBusy');
            textarea.focus();
            return true;
        };

        // Cancel and Escape discard the draft and show the cell's code as it
        // is now, which may be newer than when the editor was opened.
        const cancelEdit = () => exitEditMode(inputCard, cellId, '', false);

        actions.querySelector('.cell-run-btn').addEventListener('click', () => {
            if (busy(false)) return;
            const newCode = textarea.value.trim();
            exitEditMode(inputCard, cellId, newCode, true);
        });

        actions.querySelector('.cell-run-below-btn').addEventListener('click', () => {
            if (busy(true)) return;
            const newCode = textarea.value.trim();
            exitEditMode(inputCard, cellId, newCode, false);
            if (newCode) runCellAndBelow(cellId, newCode);
        });

        actions.querySelector('.cell-cancel-btn').addEventListener('click', () => {
            cancelEdit();
        });

        textarea.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && (e.shiftKey || e.ctrlKey)) {
                e.preventDefault();
                if (busy(false)) return;
                exitEditMode(inputCard, cellId, textarea.value.trim(), true);
            }
            if (e.key === 'Escape') {
                cancelEdit();
            }
        });
        // Tab indents. Escape keeps its meaning here (cancel the edit), so
        // the way out that keeps the draft is Ctrl+M (keyboard_focus.js).
        if (window.SciTabIndent) window.SciTabIndent.attach(textarea, { escapeThenTab: false });

        if (!draft) textarea.focus();
    }

    /**
     * Close a cell's editor. `code` is the text being run, and the draft's type
     * and language are applied with it. When it is empty (Cancel, Escape, or
     * Run with nothing in the editor) the whole draft is dropped and the cell
     * keeps and shows its current code, type and language; the stored copy of
     * the draft is dropped too, so that it cannot come back.
     */
    function exitEditMode(inputCard, cellId, code, shouldRun) {
        inputCard.classList.remove('editing');

        const actions = inputCard.querySelector('.cell-edit-actions');
        if (actions) actions.remove();

        const cell = window._cells.find(c => c.id === cellId);
        const textarea = inputCard.querySelector('.cell-editor');
        const state = editorStates.get(textarea);
        if (code && cell && state) {
            cell.code = code;
            cell.type = state.type;
            if (state.language !== (cell.language || 'python')) setCellLanguage(cell, state.language);
        }
        const cellType = cell ? cell.type : 'code';

        inputCard.classList.toggle('card-markdown', cellType === 'markdown');

        const pre = document.createElement('pre');
        pre.dir = cellType === 'markdown' ? 'auto' : 'ltr';
        if (cellType === 'markdown') pre.className = 'md-source';
        const language = cell ? cell.language : (inputCard.dataset.language || 'python');
        const shown = code || (cell && cell.code) || '';
        if (cell && cell.draft !== undefined) {
            cell.draft = undefined;
            draftsUnsaved = true; // until a save without it succeeds
        }
        inputCard.querySelector('.cell-draft-unsaved')?.remove();
        setPreHighlighted(pre, shown, language, cellType === 'markdown');
        const hadFocus = !!textarea && textarea === document.activeElement;
        if (textarea) textarea.replaceWith(pre);
        updateSourceOnlyIndicator(inputCard, shown, cellType, language);
        // Keyboard: leaving the editor (Escape, Ctrl+Enter, a button) puts
        // focus back on the cell, not on the page.
        const active = document.activeElement;
        if (hadFocus || !active || active === document.body) {
            if (inputCard.tabIndex < 0) inputCard.tabIndex = 0;
            inputCard.focus();
        }

        // Update label
        const label = inputCard.querySelector('.prompt-icon');
        if (label) label.textContent = `${cellType === 'markdown' ? 'Md' : 'In'} [${cellId}]`;

        if (shouldRun && code) {
            reRunCell(cellId, code);
        } else if (!code && draftsUnsaved) {
            saveDrafts();
        }
    }

    // ---- Delete cell ----

    function deleteCell(cellId) {
        const idx = window._cells.findIndex(c => c.id === cellId);
        if (idx === -1) return;
        const cell = window._cells[idx];
        // Keyboard: focus moves to the next cell (or the previous one).
        const hadFocus = cell.inputCard && cell.inputCard.contains(document.activeElement);
        const neighbour = (window._cells[idx + 1] || window._cells[idx - 1] || {}).inputCard;
        if (cell.inputCard) cell.inputCard.remove();
        if (cell.outputCard) cell.outputCard.remove();
        window._cells.splice(idx, 1);
        saveCellsToSession();
        if (hadFocus) {
            if (neighbour && neighbour.isConnected) { neighbour.tabIndex = 0; neighbour.focus(); }
            else document.getElementById('code-input')?.focus();
        }
    }

    // ---- Move cell up/down ----

    function moveCellUp(cellId) {
        const idx = window._cells.findIndex(c => c.id === cellId);
        if (idx <= 0) return;
        const prevCell = window._cells[idx - 1];
        _moveCellDOM(cellId, prevCell.id, true);
    }

    function moveCellDown(cellId) {
        const idx = window._cells.findIndex(c => c.id === cellId);
        if (idx === -1 || idx >= window._cells.length - 1) return;
        const nextCell = window._cells[idx + 1];
        _moveCellDOM(cellId, nextCell.id, false);
    }

    // ---- Drag-and-drop cell reordering ----

    let _dragCellId = null;

    function _clearDragIndicators() {
        document.querySelectorAll('.drag-over-top, .drag-over-bottom').forEach(el => {
            el.classList.remove('drag-over-top', 'drag-over-bottom');
        });
    }

    function _getDropTarget(e) {
        // Find the closest .card-input that is not the one being dragged
        const target = e.target.closest('.card-input');
        if (!target || target.classList.contains('dragging')) return null;
        return target;
    }

    // Attach drag events to the REPL container via delegation
    function _initDragDrop(container) {
        container.addEventListener('dragover', (e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            _clearDragIndicators();
            const target = _getDropTarget(e);
            if (!target) return;
            const rect = target.getBoundingClientRect();
            const midY = rect.top + rect.height / 2;
            if (e.clientY < midY) {
                target.classList.add('drag-over-top');
            } else {
                target.classList.add('drag-over-bottom');
            }
        });

        container.addEventListener('dragleave', (e) => {
            const target = e.target.closest('.card-input');
            if (target) {
                target.classList.remove('drag-over-top', 'drag-over-bottom');
            }
        });

        container.addEventListener('drop', (e) => {
            e.preventDefault();
            _clearDragIndicators();
            const draggedId = parseInt(e.dataTransfer.getData('text/plain'), 10);
            const target = _getDropTarget(e);
            if (!target || isNaN(draggedId)) return;

            const targetId = parseInt(target.dataset.cellId, 10);
            if (draggedId === targetId) return;

            const rect = target.getBoundingClientRect();
            const midY = rect.top + rect.height / 2;
            const insertBefore = e.clientY < midY;

            _moveCellDOM(draggedId, targetId, insertBefore);
        });
    }

    function _moveCellDOM(draggedId, targetId, insertBefore) {
        const cells = window._cells;
        const fromIdx = cells.findIndex(c => c.id === draggedId);
        const toIdx = cells.findIndex(c => c.id === targetId);
        if (fromIdx === -1 || toIdx === -1) return;

        // Remove from array
        const [cell] = cells.splice(fromIdx, 1);

        // Calculate new index (adjusted after removal)
        let newIdx = cells.findIndex(c => c.id === targetId);
        if (!insertBefore) newIdx++;
        cells.splice(newIdx, 0, cell);

        // Reorder DOM elements
        const repl = getRepl();
        const targetCell = cells.find(c => c.id === targetId);
        if (insertBefore) {
            repl.insertBefore(cell.inputCard, targetCell.inputCard);
        } else {
            // Insert after target's output card (or input card if no output)
            const afterEl = targetCell.outputCard || targetCell.inputCard;
            repl.insertBefore(cell.inputCard, afterEl.nextSibling);
        }
        // Move output card right after its input card
        if (cell.outputCard) {
            repl.insertBefore(cell.outputCard, cell.inputCard.nextSibling);
        }

        saveCellsToSession();
    }

    // Initialize drag-drop on the REPL wrapper (catches all notebook containers)
    _initDragDrop(document.getElementById('repl-wrapper') || document.getElementById('repl'));

    // ---- Execute code via kernel manager ----

    /**
     * Execute code using the appropriate kernel.
     * Renders output (stdout, result, errors) to the current output card.
     */
    /**
     * Ensure a Pyodide-distribution (or micropip-installed) package is
     * genuinely importable, healing missing transitive dependencies from
     * the OFFICIAL Pyodide lockfile for this interpreter version. Shared by
     * the %pip magic and tests. The local runtime index remains authoritative
     * when external package metadata is unavailable.
     * @returns {ok, healed, message?}
     */
    window.ensurePyodidePackage = async function (requirementText) {
        const km2 = window.kernelManager;
        const kernel = km2 && km2.getKernel('python');
        const pyodide = kernel && kernel.getPyodide();
        if (!pyodide) return { ok: false, healed: 0, message: '%pip: python kernel not ready' };
        const R = window.PipResolver;
        let req;
        try { req = R.parseRequirement(requirementText); }
        catch (e) { return { ok: false, healed: 0, message: `%pip: ${e.message}` }; }
        const cdnBase = `https://cdn.jsdelivr.net/pyodide/v${pyodide.version}/full/`;
        const installedVersion = (dist) => {
            try {
                return pyodide.runPython(
                    `(lambda: __import__('importlib.metadata', fromlist=['metadata']).version(${JSON.stringify(dist)}))()`);
            } catch (_) { return null; }
        };
        const tryImport = (mod) => {
            try {
                pyodide.runPython(`import importlib; importlib.import_module(${JSON.stringify(mod)})`);
                return { ok: true };
            } catch (e) {
                const text = String(e && e.message || e);
                const mm = /No module named '([^']+)'/.exec(text);
                return { ok: false, missing: mm ? mm[1].split('.')[0] : null, error: text.slice(0, 400) };
            }
        };
        const loadFiles = async (files) => {
            await km2.ensureNetworkConsent();
            if (!km2.hasCurrentPrivacyConsent()) throw new Error(window.t('kernelManager.privacyRequired'));
            // lock file_name entries are CDN-relative; absolute URLs pass through
            await pyodide.loadPackage(files.map(f => /^https?:\/\//i.test(f) ? f : cdnBase + f));
            pyodide.runPython(`import importlib; importlib.invalidate_caches()`);
        };
        const version = installedVersion(req.name);
        if (version && !R.versionSatisfies(version, req.specifiers)) {
            return { ok: false, healed: 0, message:
                `%pip: '${req.raw}' cannot be satisfied — this environment already has ${req.name} ${version}, ` +
                `which does not match, and the Pyodide distribution pins one version per release.` };
        }
        let lock = window._pyodideCdnLock || kernel.getPackageIndex?.() || null;
        let lockError = null;
        try {
            if (!lock) {
                await km2.ensureNetworkConsent();
                if (!km2.hasCurrentPrivacyConsent()) throw new Error(window.t('kernelManager.privacyRequired'));
                const resp = await fetch(cdnBase + 'pyodide-lock.json');
                if (!resp.ok) throw new Error(`CDN lockfile HTTP ${resp.status}`);
                window._pyodideCdnLock = await resp.json();
                lock = window._pyodideCdnLock;
            }
        } catch (error) { lockError = String(error?.message || error); }
        // "Present" = loaded in pyodide OR carrying importlib metadata (a
        // PyPI/micropip install this call didn't make). Consulted during
        // graph traversal so present wheels are never reloaded — and never
        // downgraded to the lock's copy.
        const presentNorms = () => {
            const base = new Set(Object.keys(pyodide.loadedPackages).map(R.normName));
            return { has: (n) => base.has(n) || installedVersion(n) !== null };
        };
        const entry = lock ? R.indexLock(lock)[req.norm] : null;
        // The lock's pinned version gates ONLY when the lock is the SOURCE;
        // a satisfying install from any origin (micropip/PyPI) takes
        // precedence, and the lock then serves purely as a dependency graph.
        if (!version) {
            if (entry && !R.versionSatisfies(entry.version, req.specifiers)) {
                return { ok: false, healed: 0, message:
                    `%pip: '${req.raw}' cannot be satisfied: the Pyodide distribution provides ${req.name} ${entry.version} only.` };
            }
            if (entry) {
                try { await loadFiles(R.resolveFromLock(lock, req, presentNorms()).files); }
                catch (e) { return { ok: false, healed: 0, message: `%pip: ${e.message}` }; }
            }
        } else if (lock) {
            // The root is already satisfied outside the lock, but installed
            // metadata says NOTHING about the dependency closure (a directly
            // loaded wheel brings none of its deps). Always walk the lock's
            // declared dependencies and load the missing ones — without
            // re-applying the lock's root version, which the satisfying
            // installed version outranks.
            try {
                const depFiles = R.resolveDepsOf(lock, req.norm, presentNorms());
                if (depFiles.length) await loadFiles(depFiles);
            } catch (_) { /* the import verification below reports honestly */ }
        }
        // Authoritative import names: the lock's declared imports when the
        // distribution is in the lock; otherwise the INSTALLED metadata
        // (importlib.metadata.packages_distributions / top_level.txt). If
        // neither yields a module name, fail CLOSED — installed metadata
        // alone proves nothing about importability, and reporting an
        // unverified install as ok once let a broken environment run user
        // code against it.
        const discoverModules = (dist) => {
            try {
                return JSON.parse(pyodide.runPython(`
def _scirepl_modules_for(dist):
    import importlib.metadata as md
    import json, re
    def norm(s):
        return re.sub(r'[-_.]+', '-', s).lower()
    mods = []
    try:
        for m, ds in (md.packages_distributions() or {}).items():
            if any(norm(d) == norm(dist) for d in ds):
                mods.append(m)
    except Exception:
        pass
    if not mods:
        try:
            t = md.distribution(dist).read_text('top_level.txt')
            if t:
                mods = [l.strip() for l in t.splitlines() if l.strip()]
        except Exception:
            pass
    return json.dumps(mods)

_scirepl_modules_for(${JSON.stringify(dist)})
`));
            } catch (_) { return []; }
        };
        let candidates;
        if (entry) {
            candidates = R.importNamesOf(entry, req.name);
        } else if (version) {
            candidates = discoverModules(req.name);
            if (!candidates.length) {
                return { ok: false, healed: 0, message:
                    `%pip: '${req.raw}': ${req.name} ${version} is installed, but no importable module name ` +
                    `could be determined from its metadata — failing closed rather than reporting an unverified install.` };
            }
        } else if (lockError) {
            return { ok: false, healed: 0, message:
                `%pip: '${req.raw}' could not be verified because package metadata could not be downloaded. ` +
                `Check your connection and retry (${lockError}).` };
        } else {
            // NO evidence of a distribution anywhere — not in the lock, no
            // installed metadata. Guessing an import name here once let
            // '%pip install sys' "succeed" because Python has a same-named
            // BUILT-IN module, and the cell then ran as if an install had
            // happened. Fail closed instead.
            return { ok: false, healed: 0, message:
                `%pip: '${req.raw}' could not be installed: '${req.name}' is not in the Pyodide distribution ` +
                `and no installed distribution provides it.` };
        }
        const tryCandidates = () => {
            let v = { ok: false, missing: null, error: 'no importable module name' };
            for (const mod of candidates) {
                v = tryImport(mod);
                if (v.ok) return v;   // at least one authoritative import must succeed
            }
            return v;
        };
        let verdict = tryCandidates();
        let healed = 0;
        const impIdx = lock ? R.importIndex(lock) : {};
        while (!verdict.ok && verdict.missing && healed < 6) {
            const distNorm = impIdx[verdict.missing] || R.normName(verdict.missing);
            let resolved;
            try { resolved = R.resolveFromLock(lock || { packages: {} }, R.parseRequirement(distNorm), presentNorms()); }
            catch (_) { break; }
            if (!resolved.files.length) break;
            try { await loadFiles(resolved.files); } catch (_) { break; }
            healed++;
            verdict = tryCandidates();
        }
        if (verdict.ok) {
            const message = (!version || healed)
                ? `  (${req.name}: ${healed ? healed + ' missing dependenc' + (healed > 1 ? 'ies' : 'y') + ' recovered from the Pyodide CDN' : 'fetched from the Pyodide CDN'})`
                : null;
            return { ok: true, healed, message };
        }
        return { ok: false, healed, message: `%pip: '${req.raw}' failed verification: ${verdict.error || 'not importable'}` };
    };

    async function executeCode(code, language) {
        language = language || 'python';

        // Source-only cells are notebook data. Keep this central guard even
        // though the UI paths also skip them, so future callers cannot execute
        // a stored fragment accidentally.
        if (isSourceOnlyCell(code, 'code', language)) {
            return { stdout: '', result: null, error: null };
        }

        const km = window.kernelManager;

        if (!km) throw new Error(window.t('app.errors.kernelManagerUnavailable'));

        // Handle %pip install magic (Jupyter-compatible).
        // Lines are parsed ATOMICALLY (PEP 508 subset, www/js/pip_resolver.js):
        // any unsupported token rejects the whole line — nothing on it may be
        // installed from a source the user did not request. Specifiers stay
        // authoritative end to end; installs are verified by ACTUAL IMPORT,
        // with missing transitive modules recovered from the official
        // Pyodide lockfile (a top-level find_spec proves nothing about the
        // dependency closure).
        if (language === 'python' && /^%pip\s+install\s+/m.test(code)) {
            const kernel = km.getKernel('python');
            const pyodide = kernel && kernel.getPyodide();
            if (pyodide) {
                const R = window.PipResolver;
                const lines = code.split('\n');
                const remainingLines = [];
                const requirements = [];
                // A rejected or unverified %pip line FAILS THE CELL: the
                // Python tail must never run against packages the user did
                // not get (or pre-existing incompatible ones).
                const failures = [];
                for (const line of lines) {
                    const pm = line.match(/^%pip\s+install\s+(.+)$/);
                    if (!pm) { remainingLines.push(line); continue; }
                    let parsed;
                    try {
                        parsed = R.parsePipLine(pm[1]);
                    } catch (e) {
                        failures.push(e.message);
                        window.renderText(`%pip: ${e.message} — nothing on this line was installed`, true);
                        continue;
                    }
                    const withExtras = parsed.filter(r => r.extras.length);
                    if (withExtras.length) {
                        failures.push(`extras are not supported yet (${withExtras.map(r => r.raw).join(', ')})`);
                        window.renderText(`%pip: extras are not supported yet (${withExtras.map(r => r.raw).join(', ')}) — nothing on this line was installed`, true);
                        continue;
                    }
                    // Actual package HTTP requests obtain the disclosure at
                    // the download boundary. Bundled/no-op installs stay local.
                    const pkgList = parsed.map(r => `'${r.raw.replace(/'/g, "\\'")}'`).join(', ');
                    pyodide.runPython(`
import io, sys
_pip_stdout = io.StringIO()
_pip_old_stdout = sys.stdout
sys.stdout = _pip_stdout
`);
                    let installError = null;
                    try {
                        await pyodide.runPythonAsync(`await pip_install(${pkgList})`);
                    } catch (error) {
                        installError = String(error?.message || error);
                        failures.push(installError);
                    } finally {
                        pyodide.runPython(`sys.stdout = _pip_old_stdout`);
                    }
                    const pipOut = pyodide.runPython(`_pip_stdout.getvalue()`);
                    if (pipOut) window.renderText(pipOut, !!installError);
                    if (installError) window.renderText(`%pip: package installation failed: ${installError}`, true);
                    else requirements.push(...parsed);
                }
                pyodide.runPython(`import importlib, importlib.util, importlib.metadata; importlib.invalidate_caches()`);

                for (const req of requirements) {
                    const r = await window.ensurePyodidePackage(req.raw);
                    if (r.message) window.renderText(r.message, !r.ok);
                    if (!r.ok) failures.push(r.message || `'${req.raw}' failed`);
                }

                if (failures.length) {
                    const summary = `%pip: install failed — the rest of this cell was not executed`;
                    window.renderText(summary, true);
                    return { stdout: '', result: null, error: summary };
                }

                // ---- matplotlib inline hook: MUST be live before the same
                // cell's remaining code runs; failures are surfaced. Only
                // reached when every requirement verified ok. ----
                try {
                    pyodide.runPython(`
if 'matplotlib' in sys.modules or importlib.util.find_spec('matplotlib'):
    import matplotlib
    if not getattr(matplotlib, '_scirepl_hooked', False):
        _setup_matplotlib_hook()
        matplotlib._scirepl_hooked = True
`);
                } catch (e) {
                    window.renderText(`%pip: matplotlib inline-plot hook failed to install: ${String(e && e.message || e).slice(0, 200)}`, true);
                }
                const remaining = remainingLines.join('\n').trim();
                if (remaining) {
                    return executePythonLegacy(remaining);
                }
                return { stdout: '', result: null, error: null };
            }
        }

        // Handle %install magic for R packages (webR WASM repo)
        const rInstallMatch = code.match(/^%install\s+(.+)$/m);
        if (rInstallMatch && language === 'r') {
            const packages = rInstallMatch[1].trim().split(/\s+/);
            const kernel = km._instances && km._instances['r'];
            if (kernel && kernel.installPackages) {
                const msg = await kernel.installPackages(packages);
                return { stdout: msg, result: null, error: null };
            }
        }

        // Handle %%language magic commands (e.g., %%bash, %%python, %%prolog)
        // Strips the magic line and routes to the specified kernel.
        const magicMatch = code.match(/^%%(\w+)\s*\n([\s\S]*)$/);
        if (magicMatch) {
            const magicLang = magicMatch[1].toLowerCase();
            let magicCode = magicMatch[2];
            if (km._registry && km._registry[magicLang]) {
                return executeCode(magicCode, magicLang);
            }
        }

        // For Python, use the legacy bridge approach for plot/table/latex rendering
        if (language === 'python') {
            return executePythonLegacy(code);
        }

        // For other languages, use the kernel manager's standard execute
        const result = await km.execute(code, language);

        // Render stdout
        if (result.stdout && result.stdout.length > 0) {
            window.renderText(result.stdout, false);
        }

        // Render error
        if (result.error) {
            window.renderText(result.error, true);
        }

        // Render plot images (e.g. from R kernel)
        if (result.images && result.images.length > 0) {
            const container = window._currentOutputCard;
            if (container) {
                const body = container.querySelector('.card-body');
                for (const imgUrl of result.images) {
                    const img = document.createElement('img');
                    img.src = imgUrl;
                    img.style.maxWidth = '100%';
                    img.style.borderRadius = '6px';
                    img.style.marginTop = '8px';
                    body.appendChild(img);
                }
            }
        }

        // Render formatted result
        if (result.result) {
            if (result.result.type === 'latex') {
                window.renderLatex(result.result.content);
            } else if (result.result.type === 'text') {
                window.renderText(result.result.content, false);
            }
        }
    }

    /**
     * Execute Python code using the legacy Pyodide approach.
     * This preserves the existing bridge functions (renderPlot, etc.)
     * that Python calls directly via the js module.
     */
    async function executePythonLegacy(code) {
        const km = window.kernelManager;
        const kernel = km.getKernel('python');
        const pyodide = kernel.getPyodide();

        if (!pyodide) throw new Error(window.t('app.errors.pythonKernelNotReady'));

        // Sync SharedVFS → Pyodide before execution
        if (kernel._syncToPyodide) kernel._syncToPyodide();

        // Redirect stdout
        pyodide.runPython(`
import io, sys
_sci_repl_stdout = io.StringIO()
_sci_repl_old_stdout = sys.stdout
sys.stdout = _sci_repl_stdout
`);

        let result, executionError = null;
        try {
            result = await pyodide.runPythonAsync(code);

            // Auto-setup matplotlib hook if matplotlib was imported
            try {
                pyodide.runPython(`
if 'matplotlib' in sys.modules and not getattr(sys.modules.get('matplotlib'), '_scirepl_hooked', False):
    _setup_matplotlib_hook()
    sys.modules['matplotlib']._scirepl_hooked = True
`);
            } catch(e) { /* matplotlib not imported or hook failed, ignore */ }
        } catch (error) {
            executionError = error;
        } finally {
            pyodide.runPython(`sys.stdout = _sci_repl_old_stdout`);
        }
        const printed = pyodide.runPython(`_sci_repl_stdout.getvalue()`);

        // Sync Pyodide → SharedVFS after execution
        if (kernel._syncFromPyodide) kernel._syncFromPyodide();

        if (printed && printed.length > 0) {
            window.renderText(printed, !!executionError);
        }
        if (executionError) throw executionError;

        const suppressOutput = code.trimEnd().endsWith(';');

        if (result !== undefined && result !== null && !suppressOutput) {
            pyodide.globals.set('_last_result', result);

            const isSympyList = pyodide.runPython(`_is_sympy_list(_last_result)`);
            if (isSympyList) {
                const tex = pyodide.runPython(`_sympy_list_to_latex(_last_result)`);
                window.renderLatex(tex);
            } else {
                const isSympy = pyodide.runPython(`_is_sympy(_last_result)`);
                if (isSympy) {
                    const tex = pyodide.runPython(`_sympy_to_latex(_last_result)`);
                    window.renderLatex(tex);
                } else {
                    let resultStr = result.toString();
                    const MAX_OUTPUT = 10000;
                    if (resultStr.length > MAX_OUTPUT) {
                        resultStr = resultStr.substring(0, MAX_OUTPUT) +
                            window.t('app.output.truncated', { length: resultStr.length });
                    }
                    if (resultStr !== 'None' && resultStr !== '') {
                        window.renderText(resultStr, false);
                    }
                }
            }
        }
    }

    // ---- Re-run a cell ----

    async function reRunCell(cellId, code) {
        beginRun();
        try {
            await reRunCellInner(cellId, code);
        } finally {
            endRun();
        }
    }

    async function reRunCellInner(cellId, code) {
        const cell = window._cells.find(c => c.id === cellId);
        if (!cell) return;

        cell.code = code;

        const pre = cell.inputCard.querySelector('pre');
        if (pre) setPreHighlighted(pre, code, cell.language || 'python', cell.type === 'markdown');
        updateSourceOnlyIndicator(cell.inputCard, code, cell.type, cell.language || 'python');

        if (cell.type === 'markdown') {
            reRenderMarkdownCell(cell);
            saveCellsToSession();
            return;
        }

        // Code cell — needs a kernel
        const language = cell.language || 'python';

        // Source fragments are notebook data, not executable cells. Handle
        // them here so languages such as Lua can share the same safe named-cell
        // workflow as TypR without teaching every kernel about #!source.
        if (isSourceOnlyCell(code, cell.type, language)) {
            if (cell.outputCard) cell.outputCard.remove();
            cell.outputCard = null;
            cell.lastOutput = '';
            cell.lastOutputHtml = '';
            saveCellsToSession();
            return;
        }

        const km = window.kernelManager;

        if (!km || !km.isReady(language)) {
            // Try to init the kernel on demand
            try {
                setStatus('app.status.loadingLanguage', {
                    language: langLabel(language) || language
                }, 'running');
                await km.ensureReady(language);
            } catch (err) {
                window.renderText(window.t('app.errors.failedToLoadLanguage', {
                    language: langLabel(language) || language,
                    message: err.message
                }), true);
                return;
            }
        }

        let outputCard = cell.outputCard;
        if (outputCard) {
            outputCard.classList.remove('card-error', 'card-markdown-output');
            const body = outputCard.querySelector('.card-body');
            if (body) {
                body.innerHTML = '';
                body.classList.remove('markdown-body');
            }
        } else {
            outputCard = createOutputCard(cellId, 'code');
            cell.inputCard.after(outputCard);
            cell.outputCard = outputCard;
        }

        runBtn.disabled = true;
        setStatus('app.status.running', undefined, 'running');

        await withOutputCard(outputCard, async () => {
        try {
            await executeCode(code, language);

            // Capture output for NotebookVFS (text + HTML)
            const body = outputCard.querySelector('.card-body');
            if (body) {
                cell.lastOutput = body.textContent || '';
                cell.lastOutputHtml = body.innerHTML || '';
            }

            if (body && body.children.length === 0) {
                outputCard.remove();
                cell.outputCard = null;
            }
        } catch (err) {
            if (language === 'python') {
                const kernel = km.getKernel('python');
                const pyodide = kernel.getPyodide();
                if (pyodide) {
                    try { pyodide.runPython(`sys.stdout = _sci_repl_old_stdout`); } catch (_) { }
                }
            }
            window.renderText(err && err.message ? err.message : String(err), true);
        }
        }, cell);
        // Run/Ready are restored by reRunCell()'s endRun(), which also runs
        // when error rendering itself threw.
        saveCellsToSession();
    }

    function reRenderMarkdownCell(cell) {
        let outputCard = cell.outputCard;
        if (outputCard) {
            const body = outputCard.querySelector('.card-body');
            if (body) body.innerHTML = '';
            outputCard.className = 'card card-output card-markdown-output';
        } else {
            outputCard = createOutputCard(cell.id, 'markdown');
            cell.inputCard.after(outputCard);
            cell.outputCard = outputCard;
        }

        const body = outputCard.querySelector('.card-body');
        if (!body) return;
        body.className = 'card-body markdown-body';
        body.dir = 'auto';
        body.innerHTML = renderMarkdown(cell.code);

        const pre = cell.inputCard.querySelector('pre');
        if (pre) pre.style.display = 'none';
    }

    // ---- Run cell and all below ----

    async function runCellAndBelow(cellId, code) {
        const idx = window._cells.findIndex(c => c.id === cellId);
        if (idx === -1) return;

        window._cells[idx].code = code;
        const pre = window._cells[idx].inputCard.querySelector('pre');
        if (pre) setPreHighlighted(pre, code, window._cells[idx].language || 'python', window._cells[idx].type === 'markdown');

        await runCellBatch(window._cells.slice(idx).map(c => c.id));
    }

    window.runAllCells = async function () {
        await runCellBatch(window._cells.map(c => c.id));
    };

    // Run the given cells, in order, in the notebook the batch started in.
    // Cell IDs restart in every notebook, and window._cells is swapped on a
    // notebook switch, so a batch that kept reading it would run the other
    // notebook's cells. The cell already running finishes in its own notebook
    // (its cards and cell object belong there); the rest of the batch stops.
    // Any switch counts, even back again (switchTo swaps in a new array).
    async function runCellBatch(ids) {
        const nm = window.notebookManager;
        const activeId = () => (nm && nm.getActiveNotebook() ? nm.getActiveNotebook().id : null);
        const owner = activeId();
        const cells = window._cells;
        for (const id of ids) {
            if (window._cells !== cells || activeId() !== owner) {
                notify('app.notices.runAllStoppedNotebookChanged');
                return;
            }
            const cell = cells.find(c => c.id === id);
            if (!cell) continue; // deleted while the batch ran
            await reRunCell(id, cell.code);
        }
    }

    // Expose cell operations for testing and external use
    window.deleteCell = deleteCell;
    window.moveCellUp = moveCellUp;
    window.moveCellDown = moveCellDown;

    // ---- Restore session ----

    async function restoreSession() {
        if (!window.sessionManager) return;

        // Restore SharedVFS before any cells execute (so bash/prolog can access shared files)
        await window.sessionManager.restoreSharedState();

        // Restore multi-notebook state (tabs) if available
        if (window.notebookManager && window.notebookManager.hasStoredState()) {
            const nm = window.notebookManager;
            const activeCells = nm.restoreState();
            // New snapshots explicitly own the empty state. Older multi-
            // notebook snapshots do too; otherwise an empty active notebook
            // prevents populated inactive notebooks from being rendered. Only
            // a legacy singleton empty snapshot may fall back to session.cells.
            const notebookStateIsAuthoritative = nm.getNotebooks().length > 1
                || Number(window.sessionManager.session.notebookStateVersion) >= 1;
            if (activeCells && (activeCells.length > 0 || notebookStateIsAuthoritative)) {
                setStatus('app.status.restoring', undefined, 'running');

                // Render cells for ALL notebooks (not just the active one)
                const activeNb = nm.getActiveNotebook();
                const allNotebooks = nm.getNotebooks();

                for (const nb of allNotebooks) {
                    // Switch to this notebook so createInputCard/createOutputCard
                    // append to the correct container
                    nm.switchTo(nb.id);

                    // Clear any existing DOM cards in this container
                    const repl = getRepl();
                    const existingCards = repl.querySelectorAll('.cell-card');
                    existingCards.forEach(c => c.remove());

                    const cellDefs = (nb.cells || []).map(c => ({
                        id: c.id,
                        code: c.code, type: c.type, language: c.language || 'python',
                        name: c.name || '',
                        lastOutput: c.lastOutput || '',
                        lastOutputHtml: c.lastOutputHtml || '',
                        draft: c.draft,
                    }));
                    window._cells.length = 0;
                    window._cellCounter = 0;
                    const restoredIds = new Set();

                    for (const saved of cellDefs) {
                        const requestedId = Number(saved.id);
                        let cellId = Number.isSafeInteger(requestedId) && requestedId > 0
                            && requestedId <= 1_000_000_000
                            && !restoredIds.has(requestedId)
                            ? requestedId : window._cellCounter + 1;
                        while (restoredIds.has(cellId)) cellId++;
                        restoredIds.add(cellId);
                        window._cellCounter = Math.max(window._cellCounter, cellId);
                        const language = saved.language || 'python';
                        const lastOutput = String(saved.lastOutput || '');
                        const lastOutputHtml = window.fileIO
                            && window.fileIO._sanitizeImportedHtml
                            ? window.fileIO._sanitizeImportedHtml(saved.lastOutputHtml || '')
                            : '';

                        const inputCard = createInputCard(saved.code, cellId, saved.type, language);
                        const outputCard = createOutputCard(cellId, saved.type);

                        const cell = {
                            id: cellId,
                            code: saved.code,
                            type: saved.type,
                            language: language,
                            name: saved.name || '',
                            lastOutput,
                            lastOutputHtml,
                            draft: savedDraft(saved.draft),
                            inputCard: inputCard,
                            outputCard: outputCard
                        };
                        window._cells.push(cell);

                        if (cell.name && window.notebookVFS) {
                            window.notebookVFS._updateCellUI(window._cells.length - 1, 'name');
                        }

                        if (saved.type === 'markdown') {
                            const body = outputCard.querySelector('.card-body');
                            body.innerHTML = renderMarkdown(saved.code);
                            const pre = inputCard.querySelector('pre');
                            if (pre) pre.style.display = 'none';
                        } else if (lastOutputHtml || lastOutput) {
                            const body = outputCard.querySelector('.card-body');
                            if (lastOutputHtml) body.innerHTML = lastOutputHtml;
                            else body.textContent = lastOutput;
                        } else {
                            // Code cell without execution — remove empty output card
                            outputCard.remove();
                            cell.outputCard = null;
                        }
                        if (cell.draft !== undefined) enterEditMode(inputCard, cellId, cell.draft);
                    }

                    nb.cells = [...window._cells];
                    const savedCounter = Number(nb.cellCounter);
                    if (Number.isSafeInteger(savedCounter) && savedCounter > 0
                        && savedCounter <= 1_000_000_000) {
                        window._cellCounter = Math.max(window._cellCounter, savedCounter);
                    }
                    nb.cellCounter = window._cellCounter;
                }

                // Switch back to the originally active notebook
                if (activeNb) {
                    nm.switchTo(activeNb.id);
                }

                // Prolog VFS restore is deferred to first Prolog cell execution
                // (ensureReady triggers a download prompt — don't do that on reload)

                setStatus('status.ready', undefined, 'ready');
                getRepl().scrollTop = getRepl().scrollHeight;
                return;
            }
        }

        const savedCells = window.sessionManager.getSavedCells();
        if (savedCells.length === 0) return;

        setStatus('app.status.restoring', undefined, 'running');

        for (const saved of savedCells) {
            window._cellCounter++;
            const cellId = window._cellCounter;
            const language = saved.language || 'python';

            const inputCard = createInputCard(saved.code, cellId, saved.type, language);
            const outputCard = createOutputCard(cellId, saved.type);

            const lastOutput = String(saved.lastOutput || '');
            const lastOutputHtml = window.fileIO && window.fileIO._sanitizeImportedHtml
                ? window.fileIO._sanitizeImportedHtml(saved.lastOutputHtml || '')
                : '';
            const cell = {
                id: cellId,
                code: saved.code,
                type: saved.type,
                language: language,
                name: saved.name || '',
                lastOutput,
                lastOutputHtml,
                draft: savedDraft(saved.draft),
                inputCard: inputCard,
                outputCard: outputCard
            };
            window._cells.push(cell);

            // Render cell name label if set
            if (cell.name && window.notebookVFS) {
                window.notebookVFS._updateCellUI(window._cells.length - 1, 'name');
            }

            if (saved.type === 'markdown') {
                const body = outputCard.querySelector('.card-body');
                body.innerHTML = renderMarkdown(saved.code);
                const pre = inputCard.querySelector('pre');
                if (pre) pre.style.display = 'none';
            } else if (lastOutputHtml || lastOutput) {
                // Show the last saved output without re-executing; kernels
                // still load lazily on the first user-initiated run.
                const body = outputCard.querySelector('.card-body');
                if (lastOutputHtml) body.innerHTML = lastOutputHtml;
                else body.textContent = lastOutput;
            } else {
                // Code cells that never ran: just render the input card.
                outputCard.remove();
                cell.outputCard = null;
            }
            if (cell.draft !== undefined) enterEditMode(inputCard, cellId, cell.draft);
        }

        // Update session manager cell counter
        window.sessionManager.session.cellCounter = window._cellCounter;
        window.sessionManager.save();

        setStatus('status.ready', undefined, 'ready');
        getRepl().scrollTop = getRepl().scrollHeight;
    }

    // ---- Auto-save: beforeunload + periodic timer ----

    // Save what every open, changed cell editor holds as its cell's draft.
    // A draft is never runnable code: only Run in the editor makes it
    // cell.code, and Cancel or Escape discards it. An editor stays open in
    // its hidden notebook after a switch, and cell IDs restart in every
    // notebook, so the cell is found by its card, not by ID.
    // Sets draftsUnsaved if any draft changed.
    function collectEditorDrafts() {
        const nm = window.notebookManager;
        const cells = [...(window._cells || [])];
        for (const nb of (nm ? nm.getNotebooks() : [])) {
            if (!nb.isActive) cells.push(...(nb.cells || []));
        }
        for (const editor of document.querySelectorAll('.cell-editor')) {
            const card = editor.closest('.card-input');
            const cell = card && cells.find(c => c.inputCard === card);
            if (!cell) continue;
            const draft = editorDraft(editor);
            if (JSON.stringify(draft) !== JSON.stringify(cell.draft)) {
                cell.draft = draft;
                draftsUnsaved = true;
            }
        }
    }

    // True from any draft change until a session save that includes it
    // succeeds, so a failed save is retried on every auto-save tick.
    let draftsUnsaved = false;
    let draftSaveFailures = 0; // in a row, on auto-save ticks

    function saveDrafts() {
        try {
            saveCellsToSession(); // clears draftsUnsaved when it succeeds
        } catch (e) {
            console.error('Failed to save cell drafts:', e);
        }
    }

    function autoSaveDrafts() {
        collectEditorDrafts();
        if (draftsUnsaved) saveDrafts();
        draftSaveFailures = draftsUnsaved ? draftSaveFailures + 1 : 0;
        showDraftSaveState();
    }

    // When saving keeps failing, every editor with a draft says so until a
    // save succeeds; it is announced once.
    function showDraftSaveState() {
        const failing = draftSaveFailures >= 2;
        let drafts = 0;
        for (const editor of document.querySelectorAll('.cell-editor')) {
            const card = editor.closest('.card-input');
            const note = card.querySelector('.cell-draft-unsaved');
            const show = failing && editorIsDirty(editor);
            if (show) drafts++;
            if (show && !note) {
                const el = document.createElement('div');
                el.className = 'cell-draft-unsaved';
                setUiText(el, 'app.notices.draftNotSaved');
                editor.after(el);
            } else if (!show && note) {
                note.remove();
            }
        }
        if (drafts && draftSaveFailures === 2) notify('app.notices.draftNotSaved');
    }

    window.addEventListener('beforeunload', () => {
        if (window._clearingSession) return; // Skip save during Clear History
        // Save main input draft
        try {
            if (input && input.value.trim()) {
                sessionStorage.setItem('scirepl_draft_input', input.value);
            } else {
                sessionStorage.removeItem('scirepl_draft_input');
            }
        } catch (e) { /* sessionStorage unavailable */ }

        // Keep any in-progress cell edits as drafts
        collectEditorDrafts();

        saveCellsToSession();
    });

    // Periodic auto-save every 30 seconds (keeps in-progress cell edits as drafts)
    setInterval(autoSaveDrafts, 30000);

    // ---- Save cells to session ----

    function saveCellsToSession() {
        let saved = true;
        if (window.sessionManager) {
            window.sessionManager.session.cellCounter = window._cellCounter;
            saved = window.sessionManager.saveCells(window._cells);
            // Also save Prolog VFS state if kernel is active
            window.sessionManager.savePrologState();
            // Save SharedVFS state for cross-kernel file persistence
            window.sessionManager.saveSharedState();
        }
        // Keep an existing notebook snapshot authoritative even after the
        // collection returns to one notebook (for example after Close).
        if (window.notebookManager && (window.notebookManager.hasMultipleNotebooks()
            || window.notebookManager.hasStoredState())) {
            saved = window.notebookManager.saveState(); // writes the whole session again
        }
        if (saved !== false) draftsUnsaved = false;
    }

    // ---- Render Jupyter outputs from .ipynb import ----

    /**
     * Render pre-existing Jupyter outputs into an output card using bridge.js
     * rendering functions. This allows imported .ipynb notebooks to display
     * their outputs without re-executing the code.
     */
    window.renderJupyterOutputs = function (outputs, outputCard) {
        const previous = window._currentOutputCard; // a run may be in flight
        window._currentOutputCard = outputCard;
        try {
            for (const out of outputs) {
                const otype = out.output_type;
                if (otype === 'stream') {
                    const text = Array.isArray(out.text) ? out.text.join('') : (out.text || '');
                    window.renderText(text, out.name === 'stderr');
                } else if (otype === 'error') {
                    const tb = Array.isArray(out.traceback)
                        ? out.traceback.join('\n')
                        : (out.evalue || window.t('app.output.errorFallback'));
                    window.renderText(tb, true);
                } else if (otype === 'execute_result' || otype === 'display_data') {
                    const data = out.data || {};
                    if (data['text/latex']) {
                        // Extract TeX — may be wrapped in $\displaystyle ...$
                        let tex = Array.isArray(data['text/latex']) ? data['text/latex'].join('') : data['text/latex'];
                        tex = tex.replace(/^\$\\displaystyle\s*/, '').replace(/\$$/, '');
                        window.renderLatex(tex);
                    } else if (data['image/png']) {
                        const base64 = Array.isArray(data['image/png']) ? data['image/png'].join('') : data['image/png'];
                        window.renderImage('data:image/png;base64,' + base64);
                    } else if (data['image/svg+xml']) {
                        const svg = Array.isArray(data['image/svg+xml']) ? data['image/svg+xml'].join('') : data['image/svg+xml'];
                        const body = outputCard.querySelector('.card-body');
                        if (body) {
                            const div = document.createElement('div');
                            div.innerHTML = svg;
                            body.appendChild(div);
                        }
                    } else if (data['text/html']) {
                        const html = Array.isArray(data['text/html']) ? data['text/html'].join('') : data['text/html'];
                        const body = outputCard.querySelector('.card-body');
                        if (body) {
                            const div = document.createElement('div');
                            div.innerHTML = html;
                            body.appendChild(div);
                        }
                    } else if (data['text/plain']) {
                        const text = Array.isArray(data['text/plain']) ? data['text/plain'].join('') : data['text/plain'];
                        window.renderText(text, false);
                    }
                }
            }
        } finally {
            window._currentOutputCard = previous;
        }
    };

    // ---- Import cells from .ipynb ----

    // ---- Import queue ----
    window._importQueue = [];
    window._importingCells = false;

    /**
     * Import cells from .ipynb — renders cells without executing by default.
     * If autoExecute is true, code cells are executed sequentially.
     * Multiple imports are queued and processed in order.
     * Resolves with the array of cells this call created (empty if none).
     */
    window.importCells = function (cellDefs, { autoExecute = false } = {}) {
        // Each caller gets a promise that resolves when THEIR cells are done
        let resolve;
        const promise = new Promise(r => { resolve = r; });
        window._importQueue.push({ cellDefs, autoExecute, resolve });

        if (!window._importingCells) {
            window._importingCells = true;
            (async () => {
                try {
                    while (window._importQueue.length > 0) {
                        const job = window._importQueue.shift();
                        const created = await window._processImport(job.cellDefs, job.autoExecute);
                        job.resolve(created || []);
                    }
                } finally {
                    window._importingCells = false;
                }
            })();
        }

        return promise;
    };

    // An import may overlap a running cell (an Insert from Help) or execute
    // its own cells (autoExecute); beginRun/endRun keep Run and the status
    // badge truthful for whichever finishes last.
    window._processImport = async function (cellDefs, autoExecute) {
        if (!window.kernelManager) return [];
        beginRun(!!autoExecute);
        try {
            return await processImportInner(cellDefs, autoExecute);
        } finally {
            endRun(!!autoExecute);
        }
    };

    async function processImportInner(cellDefs, autoExecute) {
        const km = window.kernelManager;
        const created = [];

        // Lock to the target notebook — if the user switches tabs during an
        // await (e.g. kernel download), switch back before creating each cell
        const nm = window.notebookManager;
        const targetNb = nm && nm.getActiveNotebook();
        const targetId = targetNb ? targetNb.id : null;

        setStatus('app.status.importing', undefined, 'running');
        runBtn.disabled = true;

        for (const def of cellDefs) {
            // Ensure we're still on the target notebook
            if (targetId && nm) {
                const cur = nm.getActiveNotebook();
                if (!cur || cur.id !== targetId) {
                    nm.switchTo(targetId);
                }
            }

            window._cellCounter++;
            const cellId = window._cellCounter;
            const language = def.language || 'python';
            const sourceOnly = isSourceOnlyCell(def.code, def.type, language);

            const inputCard = createInputCard(def.code, cellId, def.type, language);
            const outputCard = createOutputCard(cellId, def.type);

            const cell = {
                id: cellId,
                code: def.code,
                type: def.type,
                language: language,
                inputCard: inputCard,
                outputCard: outputCard
            };
            window._cells.push(cell);
            created.push(cell);

            if (def.type === 'markdown') {
                const body = outputCard.querySelector('.card-body');
                body.innerHTML = renderMarkdown(def.code);
                const pre = inputCard.querySelector('pre');
                if (pre) pre.style.display = 'none';
            } else if (sourceOnly) {
                // A source fragment is stored and highlighted, never executed,
                // even when the surrounding import requests auto-execution.
                outputCard.remove();
                cell.outputCard = null;
            } else if (def.outputs && def.outputs.length > 0) {
                // Render pre-existing Jupyter outputs without re-executing
                window.renderJupyterOutputs(def.outputs, outputCard);
            } else if (autoExecute) {
                // Execute code cells only when autoExecute is on
                try {
                    await km.ensureReady(language);
                } catch (err) {
                    await withOutputCard(outputCard, async () => {
                        window.renderText(window.t('app.errors.failedToLoadLanguage', {
                            language: langLabel(language) || language,
                            message: err.message
                        }), true);
                    });
                    continue;
                }

                await withOutputCard(outputCard, async () => { try {
                    await executeCode(def.code, language);
                    const body = outputCard.querySelector('.card-body');
                    if (body && body.children.length === 0) {
                        outputCard.remove();
                        cell.outputCard = null;
                    }
                } catch (err) {
                    if (language === 'python') {
                        const kernel = km.getKernel('python');
                        const pyodide = kernel.getPyodide();
                        if (pyodide) {
                            try { pyodide.runPython(`sys.stdout = _sci_repl_old_stdout`); } catch (_) { }
                        }
                    }
                    window.renderText(err.message, true);
                } }, cell);
            } else {
                // No auto-execute: remove empty output card
                outputCard.remove();
                cell.outputCard = null;
            }
        }

        // Ensure we're on the target notebook before saving
        if (targetId && nm) {
            const cur = nm.getActiveNotebook();
            if (!cur || cur.id !== targetId) {
                nm.switchTo(targetId);
            }
        }

        saveCellsToSession();
        if (window.notebookManager) window.notebookManager.saveState();
        getRepl().scrollTop = getRepl().scrollHeight;
        return created;
    }

    // ---- Run from input bar (new cell) ----

    // A short visible and spoken notice (keyboard_focus.js), else the badge.
    function notify(key, vars) {
        const text = window.t(key, vars);
        if (window.SciAnnounce) window.SciAnnounce(text);
        else setStatus(key, vars);
    }

    async function runCode() {
        if (!input.value.trim()) return;
        // One run at a time, like the disabled Run button: overlapping runs
        // share the output card. The draft stays in the box.
        if (executingRuns > 0) {
            notify('app.notices.runBusy');
            return;
        }
        beginRun();
        try {
            await runCodeInner(input.value);
        } finally {
            endRun();
        }
    }

    async function runCodeInner(submitted) {
        const code = submitted.trim();
        if (!code) return;
        // The run belongs to the notebook it was submitted in.
        const nm = window.notebookManager;
        const ownerId = nm && nm.getActiveNotebook() ? nm.getActiveNotebook().id : null;
        const notebookChanged = () => !!ownerId
            && (!nm.getActiveNotebook() || nm.getActiveNotebook().id !== ownerId);

        // Snapshot what was submitted: the composer's type and language may
        // change while the language loads.
        const cellType = currentCellType;
        const language = getCurrentLanguage();
        const km = window.kernelManager;
        const sourceOnly = isSourceOnlyCell(code, cellType, language);

        // Markdown and source-only cells don't need a kernel
        if (cellType === 'code' && !sourceOnly) {
            if (!km || !km.isReady(language)) {
                // Try to init on demand
                try {
                    runBtn.disabled = true;
                    setStatus('app.status.loadingLanguage', {
                        language: langLabel(language) || language
                    }, 'running');
                    await km.ensureReady(language);
                } catch (err) {
                    setStatus('app.status.error', undefined, 'error');
                    alert(window.t('app.errors.failedToLoadLanguage', {
                        language: langLabel(language) || language,
                        message: err.message
                    }));
                    return;
                }
                // Switched notebook while the runtime loaded: don't put the
                // cell in the other notebook. The code stays in the box.
                if (notebookChanged()) {
                    notify('app.notices.runCancelledNotebookChanged');
                    return;
                }
            }
        }

        runBtn.disabled = true;
        window._cellCounter++;
        const cellId = window._cellCounter;

        const inputCard = createInputCard(code, cellId, cellType, language);
        const outputCard = createOutputCard(cellId, cellType);

        const cell = {
            id: cellId,
            code: code,
            type: cellType,
            language: language,
            name: '',
            lastOutput: '',
            lastOutputHtml: '',
            inputCard: inputCard,
            outputCard: outputCard
        };
        window._cells.push(cell);

        // The cell holds the code now: empty the box for the next draft. If
        // it was edited while the language loaded, keep the edit.
        if (input.value === submitted) {
            input.value = '';
            if (window.sessionManager) {
                window.sessionManager.session.historyIndex = -1;
            }
            input.style.height = 'auto';
        }

        if (cellType === 'markdown') {
            const body = outputCard.querySelector('.card-body');
            body.innerHTML = renderMarkdown(code);

            const pre = inputCard.querySelector('pre');
            if (pre) pre.style.display = 'none';

            saveCellsToSession();
        } else if (sourceOnly) {
            outputCard.remove();
            cell.outputCard = null;
            if (window.sessionManager) {
                window.sessionManager.addToHistory(code);
                window.sessionManager.session.historyIndex = -1;
            }
            saveCellsToSession();
        } else {
            setStatus('app.status.running', undefined, 'running');

            await withOutputCard(outputCard, async () => { try {
                await executeCode(code, language);

                if (window.sessionManager) {
                    window.sessionManager.addToHistory(code);
                    window.sessionManager.session.historyIndex = -1;
                }
            } catch (err) {
                if (language === 'python') {
                    const kernel = km.getKernel('python');
                    const pyodide = kernel.getPyodide();
                    if (pyodide) {
                        try { pyodide.runPython(`sys.stdout = _sci_repl_old_stdout`); } catch (_) { }
                    }
                }
                window.renderText(err && err.message ? err.message : String(err), true);
            } }, cell);
            // Run/Ready are restored by runCode()'s endRun(), which also runs
            // when error rendering itself threw.

            // Capture rendered text, plots, and handled errors before saving.
            // Android may close the WebView without another save on unload.
            const body = outputCard.querySelector('.card-body');
            if (body) {
                cell.lastOutput = body.textContent || '';
                cell.lastOutputHtml = body.innerHTML || '';
                if (body.children.length === 0) {
                    outputCard.remove();
                    cell.outputCard = null;
                }
            }
            saveCellsToSession();
        }

        if (notebookChanged()) return;
        getRepl().scrollTop = getRepl().scrollHeight;
        // Back to the box only if focus is still there (or was lost): someone
        // who moved on to the cells or the header keeps their place.
        const a = document.activeElement;
        if (!a || a === document.body || a === input || a === runBtn) input.focus();
    }

    // ---- Auto-resize textarea ----

    function autoResize() {
        input.style.height = 'auto';
        input.style.height = Math.min(input.scrollHeight, 200) + 'px';
    }

    // ---- Event listeners ----

    runBtn.addEventListener('click', runCode);

    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.shiftKey || e.ctrlKey)) {
            e.preventDefault();
            runCode();
        }
        if (e.key === 'ArrowUp') {
            if (window.sessionManager) {
                const session = window.sessionManager.session;
                if (session.historyIndex < session.history.length - 1) {
                    e.preventDefault();
                    session.historyIndex++;
                    const idx = session.history.length - 1 - session.historyIndex;
                    if (idx >= 0) {
                        input.value = session.history[idx];
                        autoResize();
                    }
                }
            }
        }
        if (e.key === 'ArrowDown') {
            if (window.sessionManager) {
                const session = window.sessionManager.session;
                if (session.historyIndex > -1) {
                    e.preventDefault();
                    session.historyIndex--;
                    if (session.historyIndex === -1) {
                        input.value = '';
                    } else {
                        const idx = session.history.length - 1 - session.historyIndex;
                        input.value = session.history[idx];
                    }
                    autoResize();
                }
            }
        }
    });
    // Tab indents; Escape then Tab moves focus out (keyboard_focus.js).
    if (window.SciTabIndent) window.SciTabIndent.attach(input);

    input.addEventListener('input', autoResize);

    // ---- Help modal ----

    const helpBtn = document.getElementById('help-btn');
    const helpModal = document.getElementById('help-modal');
    const modalClose = helpModal.querySelector('.modal-close');

    helpBtn.addEventListener('click', () => helpModal.classList.remove('hidden'));
    modalClose.addEventListener('click', () => helpModal.classList.add('hidden'));
    helpModal.addEventListener('click', (e) => {
        if (e.target === helpModal) helpModal.classList.add('hidden');
    });

    // Keyboard: Escape closes these dialogs and returns focus to the header.
    if (window.SciModalKeys) {
        const menuBtn = document.getElementById('menu-btn');
        window.SciModalKeys.wire(helpModal, helpBtn);
        window.SciModalKeys.wire(document.getElementById('menu-modal'), menuBtn);
        window.SciModalKeys.wire(document.getElementById('settings-modal'), menuBtn);
    }

    // Keyboard sections: Tab moves between notebooks, cells, the math
    // palette, the composer and the header buttons; arrows move within each;
    // Shift+F10 (or the Menu key) opens the focused item's actions.
    if (window.SciRoving) {
        const tUi = (key, fallback) => {
            const v = typeof window.t === 'function' ? window.t(key) : key;
            return (!v || v === key) ? fallback : v;
        };
        window.SciRoving.list(document.querySelector('#menu-modal .menu-grid'));

        // Every notebook has its own cell container inside #repl-wrapper;
        // only the shown one's cells count (hidden ones are filtered out).
        const replWrapper = document.getElementById('repl-wrapper');
        const cellGroup = window.SciRoving.group(replWrapper, {
            items: '.card-input',
            inner: '.card-label button',
            innerTabbable: false, // ▲ ▼ ✎ ✕ are in the cell's actions menu
            axis: 'vertical',
            // Enter on a cell edits it (or returns to its open editor).
            activate: (card) => {
                const editor = card.querySelector('.cell-editor');
                if (editor) editor.focus();
                else card.querySelector('.cell-edit-btn')?.click();
            },
            actionsLabel: () => tUi('keyboard.cellActions', 'Cell actions'),
            actions: (card) => {
                const cells = window._cells || [];
                const idx = cells.findIndex((c) => c.inputCard === card);
                const editing = !!card.querySelector('.cell-editor');
                return [
                    { label: tUi('app.cell.actions.editTitle', 'Edit & re-run'), disabled: editing,
                      run: () => card.querySelector('.cell-edit-btn')?.click() },
                    { label: tUi('renameCell.cellName', 'Cell Name'),
                      run: () => card.querySelector('.prompt-icon')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) },
                    { label: tUi('app.cell.actions.moveUpTitle', 'Move up'), disabled: idx <= 0,
                      run: () => card.querySelector('.cell-move-up')?.click() },
                    { label: tUi('app.cell.actions.moveDownTitle', 'Move down'), disabled: idx < 0 || idx >= cells.length - 1,
                      run: () => card.querySelector('.cell-move-down')?.click() },
                    { label: tUi('app.cell.actions.deleteTitle', 'Delete cell'), separatorBefore: true,
                      run: () => card.querySelector('.cell-delete-btn')?.click() },
                ];
            },
        });
        // Showing another notebook changes only a style: re-sync then.
        if (cellGroup) document.addEventListener('scirepl:notebooks-rendered', () => cellGroup.sync());

        const headerTools = document.querySelector('#app-header .header-right');
        if (headerTools) {
            headerTools.setAttribute('role', 'toolbar');
            if (window.setI18nAttr) window.setI18nAttr(headerTools, 'aria-label', 'keyboard.headerToolbar');
            else headerTools.setAttribute('aria-label', 'App tools');
        }
        const headerGroup = window.SciRoving.group(headerTools, { items: 'button', inner: null, axis: 'horizontal' });
        const mathPalette = document.getElementById('math-palette');
        const paletteGroup = window.SciRoving.group(mathPalette, { items: 'button', inner: null, axis: 'horizontal' });

        // The composer's other controls (Run, cell type, language) are in its
        // actions menu: the composer is one Tab stop, the text box.
        const runBtnEl = document.getElementById('run-btn');
        const typeToggleEl = document.getElementById('cell-type-toggle');
        const langSel = document.getElementById('lang-selector');
        const codeInput = input;
        if (codeInput) {
            codeInput.dataset.sciActions = '1';
            codeInput.setAttribute('aria-keyshortcuts', 'Shift+F10');
            codeInput.addEventListener('keydown', (e) => {
                if (!window.SciActions || !window.SciActions.isKey(e) || e.isComposing) return;
                e.preventDefault();
                const actions = [
                    { label: tUi('inputControls.run', '▶ Run'), disabled: !runBtnEl || runBtnEl.disabled,
                      run: () => runBtnEl.click() },
                    { label: `${tUi('inputControls.toggleCellTypeTitle', 'Toggle cell type')} (${(typeToggleEl?.textContent || '').trim()})`,
                      run: () => typeToggleEl?.click() },
                ];
                if (langSel) {
                    let first = true;
                    for (const opt of langSel.options) {
                        if (opt.disabled || opt.hidden) continue;
                        actions.push({
                            label: opt.textContent.trim(),
                            checked: langSel.value === opt.value,
                            separatorBefore: first,
                            run: () => {
                                langSel.value = opt.value;
                                langSel.dispatchEvent(new Event('change', { bubbles: true }));
                            },
                        });
                        first = false;
                    }
                }
                window.SciActions.open(codeInput, actions, tUi('keyboard.composerActions', 'New-cell actions'));
            });
        }

        if (window.SciSections) {
            const shown = (el) => !!el && window.SciRoving.visible(el);
            window.SciSections.add({
                name: 'notebooks',
                regions: () => [document.getElementById('notebook-sidebar'), document.getElementById('notebook-selector-container')],
                entry: () => {
                    const sidebar = document.getElementById('notebook-sidebar');
                    const list = document.getElementById('sidebar-notebook-list');
                    if (shown(sidebar) && list && list.__sciRoving) {
                        const item = list.__sciRoving.entry();
                        if (item) return item;
                    }
                    const select = document.getElementById('notebook-dropdown');
                    if (shown(select)) return select;
                    const tabs = document.getElementById('notebook-selector-container');
                    return tabs && tabs.__sciRoving ? tabs.__sciRoving.entry() : null;
                },
            });
            window.SciSections.add({
                name: 'cells',
                regions: () => [replWrapper],
                entry: () => (cellGroup ? cellGroup.entry() : null),
                // Within one cell, Tab moves normally: through an open editor's
                // controls (Run, Cancel…) and the links or buttons in the
                // cell's output, then on to the next section.
                local: (el) => {
                    const box = el.closest && el.closest('.card-input, .card-output');
                    if (!box) return null;
                    const { cellId } = box.dataset;
                    const parent = box.parentElement;
                    return (x) => {
                        const b = x.closest && x.closest('.card-input, .card-output');
                        return !!b && b.parentElement === parent && b.dataset.cellId === cellId;
                    };
                },
            });
            window.SciSections.add({
                name: 'math-palette',
                regions: () => [mathPalette],
                entry: () => (paletteGroup && shown(mathPalette) ? paletteGroup.entry() : null),
            });
            window.SciSections.add({
                name: 'composer',
                regions: () => [document.getElementById('input-bar'), document.getElementById('composer-restore-btn')],
                entry: () => {
                    if (shown(codeInput)) return codeInput;
                    const toggle = document.getElementById('composer-toggle');
                    if (shown(toggle)) return toggle;
                    const restore = document.getElementById('composer-restore-btn');
                    return shown(restore) ? restore : null;
                },
            });
            window.SciSections.add({
                name: 'header',
                regions: () => [headerTools],
                entry: () => (headerGroup ? headerGroup.entry() : null),
            });
        }
    }

    // ---- Search within notebook (Ctrl+F) ----

    const searchBar = document.getElementById('search-bar');
    const searchInput = document.getElementById('search-input');
    const searchCount = document.getElementById('search-count');
    const searchPrevBtn = document.getElementById('search-prev-btn');
    const searchNextBtn = document.getElementById('search-next-btn');
    const searchCloseBtn = document.getElementById('search-close-btn');
    const searchReplaceToggle = document.getElementById('search-replace-toggle');
    const searchReplaceRow = document.getElementById('search-replace-row');
    const replaceInput = document.getElementById('replace-input');
    const replaceOneBtn = document.getElementById('replace-one-btn');
    const replaceAllBtn = document.getElementById('replace-all-btn');

    let _searchMatches = [];  // [{ cellIndex, cell, positions: [startIdx, ...] }, ...]
    let _searchFlatMatches = [];  // [{ cellIndex, cell, posIndex }, ...]
    let _searchCurrentIdx = -1;

    function openSearch() {
        searchBar.classList.remove('hidden');
        searchInput.focus();
        searchInput.select();
        runSearch();
    }

    function closeSearch() {
        searchBar.classList.add('hidden');
        searchReplaceRow.classList.add('hidden');
        clearSearchHighlights();
        _searchMatches = [];
        _searchFlatMatches = [];
        _searchCurrentIdx = -1;
        clearUiText(searchCount);
    }

    function runSearch() {
        clearSearchHighlights();
        const query = searchInput.value;
        _searchMatches = [];
        _searchFlatMatches = [];
        _searchCurrentIdx = -1;

        if (!query) {
            clearUiText(searchCount);
            return;
        }

        const queryLower = query.toLowerCase();
        const cells = window._cells || [];

        for (let i = 0; i < cells.length; i++) {
            const cell = cells[i];
            const codeLower = cell.code.toLowerCase();
            const positions = [];
            let idx = 0;
            while ((idx = codeLower.indexOf(queryLower, idx)) !== -1) {
                positions.push(idx);
                idx += queryLower.length;
            }
            if (positions.length > 0) {
                _searchMatches.push({ cellIndex: i, cell, positions });
                cell.inputCard.classList.add('search-match');
                for (let p = 0; p < positions.length; p++) {
                    _searchFlatMatches.push({ cellIndex: i, cell, posIndex: p, startIdx: positions[p] });
                }
            }
        }

        if (_searchFlatMatches.length > 0) {
            _searchCurrentIdx = 0;
            goToCurrentMatch();
        }
        updateSearchCount();
    }

    function updateSearchCount() {
        if (_searchFlatMatches.length === 0) {
            if (searchInput.value) setUiText(searchCount, 'app.search.zeroResults');
            else clearUiText(searchCount);
        } else {
            setUiText(searchCount, 'app.search.position', {
                current: _searchCurrentIdx + 1,
                total: _searchFlatMatches.length
            });
        }
    }

    function goToCurrentMatch() {
        // Remove previous current highlight
        document.querySelectorAll('.search-current').forEach(el => el.classList.remove('search-current'));
        removeTextHighlights();

        if (_searchCurrentIdx < 0 || _searchCurrentIdx >= _searchFlatMatches.length) return;

        const match = _searchFlatMatches[_searchCurrentIdx];
        match.cell.inputCard.classList.add('search-current');
        match.cell.inputCard.scrollIntoView({ behavior: 'smooth', block: 'center' });

        // Apply text-level highlights in the current cell's <pre><code> or <pre>
        applyTextHighlights(match.cell, searchInput.value, match.startIdx);
        updateSearchCount();
    }

    function applyTextHighlights(cell, query, currentStartIdx) {
        const pre = cell.inputCard.querySelector('pre');
        if (!pre) return;

        const codeEl = pre.querySelector('code') || pre;
        const walker = document.createTreeWalker(codeEl, NodeFilter.SHOW_TEXT, null, false);
        const textNodes = [];
        let node;
        while ((node = walker.nextNode())) textNodes.push(node);

        const queryLower = query.toLowerCase();
        let globalOffset = 0;

        for (const textNode of textNodes) {
            const text = textNode.textContent;
            const textLower = text.toLowerCase();
            const parts = [];
            let lastIdx = 0;
            let searchIdx = 0;

            while ((searchIdx = textLower.indexOf(queryLower, searchIdx)) !== -1) {
                if (searchIdx > lastIdx) {
                    parts.push({ text: text.slice(lastIdx, searchIdx), highlight: false });
                }
                const isCurrent = (globalOffset + searchIdx) === currentStartIdx;
                parts.push({
                    text: text.slice(searchIdx, searchIdx + query.length),
                    highlight: true,
                    isCurrent
                });
                lastIdx = searchIdx + query.length;
                searchIdx = lastIdx;
            }

            if (parts.length > 0) {
                if (lastIdx < text.length) {
                    parts.push({ text: text.slice(lastIdx), highlight: false });
                }
                const frag = document.createDocumentFragment();
                for (const part of parts) {
                    if (part.highlight) {
                        const mark = document.createElement('mark');
                        mark.className = part.isCurrent ? 'search-hl search-hl-current' : 'search-hl';
                        mark.textContent = part.text;
                        frag.appendChild(mark);
                    } else {
                        frag.appendChild(document.createTextNode(part.text));
                    }
                }
                textNode.replaceWith(frag);
            }

            globalOffset += text.length;
        }
    }

    function removeTextHighlights() {
        document.querySelectorAll('.card-input mark.search-hl').forEach(mark => {
            const parent = mark.parentNode;
            mark.replaceWith(document.createTextNode(mark.textContent));
            if (parent) parent.normalize();
        });
    }

    function clearSearchHighlights() {
        removeTextHighlights();
        document.querySelectorAll('.search-match').forEach(el => el.classList.remove('search-match'));
        document.querySelectorAll('.search-current').forEach(el => el.classList.remove('search-current'));
    }

    function searchNext() {
        if (_searchFlatMatches.length === 0) return;
        _searchCurrentIdx = (_searchCurrentIdx + 1) % _searchFlatMatches.length;
        goToCurrentMatch();
    }

    function searchPrev() {
        if (_searchFlatMatches.length === 0) return;
        _searchCurrentIdx = (_searchCurrentIdx - 1 + _searchFlatMatches.length) % _searchFlatMatches.length;
        goToCurrentMatch();
    }

    function replaceCurrentMatch() {
        if (_searchCurrentIdx < 0 || _searchCurrentIdx >= _searchFlatMatches.length) return;

        const match = _searchFlatMatches[_searchCurrentIdx];
        const query = searchInput.value;
        const replacement = replaceInput.value;
        if (!query) return;

        // Replace in cell.code (case-preserving position)
        const cell = match.cell;
        cell.code = cell.code.slice(0, match.startIdx) + replacement + cell.code.slice(match.startIdx + query.length);

        showCellCode(cell);

        saveCellsToSession();
        runSearch();
    }

    function replaceAllMatches() {
        const query = searchInput.value;
        const replacement = replaceInput.value;
        if (!query) return;

        const affectedCells = new Set();
        // Replace from end to start to preserve indices
        for (let i = _searchFlatMatches.length - 1; i >= 0; i--) {
            const match = _searchFlatMatches[i];
            match.cell.code = match.cell.code.slice(0, match.startIdx) + replacement + match.cell.code.slice(match.startIdx + query.length);
            affectedCells.add(match.cell);
        }

        for (const cell of affectedCells) showCellCode(cell);

        saveCellsToSession();
        runSearch();
    }

    // Wire search bar events
    if (searchInput) {
        searchInput.addEventListener('input', () => runSearch());
        searchInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); searchPrev(); }
            else if (e.key === 'Enter') { e.preventDefault(); searchNext(); }
            else if (e.key === 'Escape') { e.preventDefault(); closeSearch(); }
        });
    }
    if (replaceInput) {
        replaceInput.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') { e.preventDefault(); closeSearch(); }
        });
    }
    if (searchNextBtn) searchNextBtn.addEventListener('click', searchNext);
    if (searchPrevBtn) searchPrevBtn.addEventListener('click', searchPrev);
    if (searchCloseBtn) searchCloseBtn.addEventListener('click', closeSearch);
    if (searchReplaceToggle) {
        searchReplaceToggle.addEventListener('click', () => {
            searchReplaceRow.classList.toggle('hidden');
            if (!searchReplaceRow.classList.contains('hidden')) replaceInput.focus();
        });
    }
    if (replaceOneBtn) replaceOneBtn.addEventListener('click', replaceCurrentMatch);
    if (replaceAllBtn) replaceAllBtn.addEventListener('click', replaceAllMatches);

    // Mobile search button in header
    const searchHeaderBtn = document.getElementById('search-btn');
    if (searchHeaderBtn) searchHeaderBtn.addEventListener('click', openSearch);

    // Global keyboard handler: Ctrl+F to open search, Escape to close
    document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
            e.preventDefault();
            openSearch();
        } else if (e.key === 'Escape' && !searchBar.classList.contains('hidden')) {
            e.preventDefault();
            closeSearch();
        }
    });

    // ---- Expose internal functions for NotebookManager / PackageLoader ----
    window._appInternals = {
        createInputCard: createInputCard,
        createOutputCard: createOutputCard,
        executeCode: executeCode,
        renderMarkdown: renderMarkdown,
        saveCellsToSession: saveCellsToSession,
        getRepl: getRepl,
        getCurrentLanguage: getCurrentLanguage,
        escapeHtml: escapeHtml,
        highlightCode: highlightCode,
        setPreHighlighted: setPreHighlighted,
        showCellCode: showCellCode,
        syncOpenEditor: syncOpenEditor,
        isSourceOnlyCell: isSourceOnlyCell,
        updateSourceOnlyIndicator: updateSourceOnlyIndicator
    };

    // ---- Start ----
    // App starts immediately — kernels load lazily on first use.
    // window._startApp is called by the inline script in index.html.
    window._startApp = function () {
        if (window.notebookManager) {
            window.notebookManager.init();
        }
        startApp();
    };

})();
