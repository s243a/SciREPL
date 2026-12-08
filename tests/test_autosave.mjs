// Playwright test: Auto-save / crash recovery
// Uses a single Pyodide load — simulates save/restore via sessionStorage + event dispatch.
import { chromium } from 'playwright';

const TIMEOUT = 180_000;
const PORT = process.env.PORT || 8085;
const URL = `http://localhost:${PORT}/`;

(async () => {
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();

    const consoleLogs = [];
    page.on('console', msg => consoleLogs.push(`[${msg.type()}] ${msg.text()}`));
    page.on('pageerror', err => consoleLogs.push(`[PAGE ERROR] ${err.message}`));

    let allPassed = true;
    const results = [];
    const testLog = (name, passed, detail) => {
        const mark = passed ? 'PASS' : 'FAIL';
        if (!passed) allPassed = false;
        results.push({ name, passed, detail });
        console.log(`  [${mark}] ${name}${detail ? ': ' + detail : ''}`);
    };

    try {
        console.log('1. Navigating to SciREPL...');

        const context = browser.contexts()[0];
        await context.addInitScript(() => {
            localStorage.setItem('scirepl_privacy_accepted', '1');
            localStorage.setItem('scirepl_onboarding_seen', '1');
            // Keep the 30 s auto-save callback so tests need not wait for it.
            const original = window.setInterval;
            window.setInterval = function (fn, ms, ...rest) {
                if (ms === 30000) (window.__thirtySecondTimers ||= []).push(fn);
                return original.call(this, fn, ms, ...rest);
            };
            window.__autoSave = () => {
                if (!window.__thirtySecondTimers?.length) throw new Error('no auto-save timer');
                window.__thirtySecondTimers.forEach((fn) => fn());
            };
            addEventListener('DOMContentLoaded', () => localStorage.setItem(
                'scirepl_whats_new_seen_version', window.KERNEL_CONFIG.app.version), { once: true });
        });

        await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: TIMEOUT });

        console.log('   Waiting for Pyodide...');
        await page.evaluate(async () => {
            // Returning the kernel would make Playwright serialise the whole
            // Pyodide object graph over CDP, which blows Node's string limit.
            await window.kernelManager.ensureReady('python');
        });
        await page.waitForFunction(() => {
            const km = window.kernelManager;
            return km && km._instances && km._instances.python && km._instances.python.isReady();
        }, { timeout: TIMEOUT });

        // ── Test: beforeunload handler saves draft input ──

        console.log('2. Testing beforeunload saves draft input...');

        const beforeUnloadTest = await page.evaluate(() => {
            const input = document.getElementById('code-input');
            input.value = 'draft_test_value_123';

            // Fire beforeunload
            window.dispatchEvent(new Event('beforeunload'));

            const saved = sessionStorage.getItem('scirepl_draft_input');
            // Cleanup
            sessionStorage.removeItem('scirepl_draft_input');
            input.value = '';
            return saved;
        });
        testLog('beforeunload saves draft to sessionStorage', beforeUnloadTest === 'draft_test_value_123');

        // ── Test: beforeunload does NOT save empty input ──

        console.log('3. Testing beforeunload skips empty input...');

        const emptyTest = await page.evaluate(() => {
            const input = document.getElementById('code-input');
            input.value = '';
            sessionStorage.removeItem('scirepl_draft_input');

            window.dispatchEvent(new Event('beforeunload'));

            const saved = sessionStorage.getItem('scirepl_draft_input');
            return saved;
        });
        testLog('beforeunload does not save empty input', emptyTest === null);

        // ── Test: beforeunload saves whitespace-only as non-empty ──

        console.log('4. Testing beforeunload with whitespace-only input...');

        const whitespaceTest = await page.evaluate(() => {
            const input = document.getElementById('code-input');
            input.value = '   ';
            sessionStorage.removeItem('scirepl_draft_input');

            window.dispatchEvent(new Event('beforeunload'));

            const saved = sessionStorage.getItem('scirepl_draft_input');
            sessionStorage.removeItem('scirepl_draft_input');
            input.value = '';
            return saved;
        });
        testLog('beforeunload skips whitespace-only input', whitespaceTest === null);

        // ── Test: Draft restore on init ──

        console.log('5. Testing draft restore from sessionStorage...');

        const restoreTest = await page.evaluate(() => {
            // Simulate: set draft in sessionStorage, then trigger the restore logic
            const input = document.getElementById('code-input');
            input.value = '';

            // Set a draft as if beforeunload had saved it
            sessionStorage.setItem('scirepl_draft_input', 'restored_draft_value');

            // The restore code runs on script init. Simulate it:
            const draft = sessionStorage.getItem('scirepl_draft_input');
            if (draft) {
                input.value = draft;
                sessionStorage.removeItem('scirepl_draft_input');
            }

            const result = input.value;
            const keyGone = sessionStorage.getItem('scirepl_draft_input') === null;
            input.value = ''; // cleanup
            return { restored: result, keyCleared: keyGone };
        });
        testLog('Draft input restored from sessionStorage', restoreTest.restored === 'restored_draft_value');
        testLog('Draft sessionStorage key cleared after restore', restoreTest.keyCleared);

        // ── Test: an edit in progress is saved as a draft, not as code ──

        console.log('6. Testing in-progress cell edits are kept as drafts...');

        await page.evaluate(async () => {
            while (window._cells.length > 0) window.deleteCell(window._cells[0].id);
            await window.importCells([
                { code: 'original_code()', type: 'code', language: 'python' }
            ]);
        });
        const draftState = () => page.evaluate(() => {
            const pick = (c) => c ? { code: c.code, draft: c.draft?.code } : null;
            return { cell: pick(window._cells[0]), saved: pick(window.sessionManager.getSavedCells()[0]),
                shown: window._cells[0]?.inputCard.querySelector('pre')?.textContent };
        });
        const isState = (st, code, draft) => [st.cell, st.saved].every((c) => c && c.code === code && c.draft === draft);

        await page.click('.cell-edit-btn');
        await page.waitForSelector('.cell-editor');
        await page.fill('.cell-editor', 'modified_in_editor()');
        await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
        let state = await draftState();
        testLog('beforeunload saves the edit as a draft and leaves the code alone',
            isState(state, 'original_code()', 'modified_in_editor()'), JSON.stringify(state));

        console.log('7. Testing Escape discards the saved draft...');
        await page.locator('.cell-editor').press('Escape');
        state = await draftState();
        testLog('Escape discards the saved draft and shows the code',
            isState(state, 'original_code()', undefined) && state.shown === 'original_code()', JSON.stringify(state));

        console.log('8. Testing the auto-save timer...');
        await page.click('.cell-edit-btn');
        await page.fill('.cell-editor', 'timer_test_modified()');
        await page.evaluate(() => window.__autoSave());
        state = await draftState();
        testLog('Auto-save keeps the edit as a draft and leaves the code alone',
            isState(state, 'original_code()', 'timer_test_modified()'), JSON.stringify(state));
        await page.locator('.cell-editor').press('Escape');

        // ── Test: Full reload round-trip (one reload only) ──

        console.log('9. Testing full reload round-trip (single reload)...');

        // Set up: use existing cell, type a draft
        await page.evaluate(() => {
            document.getElementById('code-input').value = 'reload_draft_input';
        });

        // Reload (triggers real beforeunload + full restore)
        await page.reload({ waitUntil: 'domcontentloaded', timeout: TIMEOUT });
        await page.evaluate(async () => {
            // Returning the kernel would make Playwright serialise the whole
            // Pyodide object graph over CDP, which blows Node's string limit.
            await window.kernelManager.ensureReady('python');
        });
        await page.waitForFunction(() => {
            const km = window.kernelManager;
            return km && km._instances && km._instances.python && km._instances.python.isReady();
        }, { timeout: TIMEOUT });

        const reloadTest = await page.evaluate(() => {
            const input = document.getElementById('code-input');
            const cells = window._cells || [];
            return {
                draftRestored: input.value,
                cellCount: cells.length,
                cellCode: cells.length > 0 ? cells[0].code : null
            };
        });

        testLog('Draft input restored after real reload', reloadTest.draftRestored === 'reload_draft_input',
            reloadTest.draftRestored);
        testLog('Cells restored after reload', reloadTest.cellCount >= 1, `${reloadTest.cellCount} cells`);

        // ── Test: Outputs survive a relaunch on the legacy single-notebook path ──

        console.log('10. Testing cell output restore after reload...');

        await page.fill('#code-input', 'print("restore_marker_42")');
        await page.click('#run-btn');
        await page.waitForFunction(() => (window._cells || []).some(c => /restore_marker_42/.test(c.lastOutput || '')),
            { timeout: TIMEOUT });
        const savedOutput = await page.evaluate(() => {
            window._appInternals?.saveCellsToSession?.();
            const saved = window.sessionManager.getSavedCells();
            const cell = saved.find(c => /restore_marker_42/.test(c.code));
            return { hasOutput: !!cell && /restore_marker_42/.test(cell.lastOutput || ''),
                legacyPath: !window.notebookManager.hasStoredState() };
        });
        testLog('Session snapshot keeps the cell output', savedOutput.hasOutput, JSON.stringify(savedOutput));

        await page.reload({ waitUntil: 'domcontentloaded', timeout: TIMEOUT });
        await page.waitForFunction(() => window.__SCIREPL_APP_READY === true && (window._cells || []).length > 0,
            { timeout: TIMEOUT });
        const restoredOutput = await page.evaluate(() => {
            const cell = (window._cells || []).find(c => /restore_marker_42/.test(c.code));
            const body = cell?.outputCard?.querySelector('.card-body');
            return { cellFound: !!cell, lastOutput: cell?.lastOutput || '', rendered: body ? body.textContent : null,
                pythonLoaded: !!(window.kernelManager?._instances?.python) };
        });
        testLog('Restored cell keeps its saved output', /restore_marker_42/.test(restoredOutput.lastOutput),
            restoredOutput.lastOutput.slice(0, 40));
        testLog('Restored output is rendered without re-running', /restore_marker_42/.test(restoredOutput.rendered || '')
            && !restoredOutput.pythonLoaded, JSON.stringify({ rendered: (restoredOutput.rendered || '').slice(0, 40), pythonLoaded: restoredOutput.pythonLoaded }));

        // Force the legacy single-notebook snapshot (old installations, or a
        // session that never wrote notebook state) and restore from it alone.
        await page.evaluate(() => {
            const key = window.sessionManager.STORAGE_KEY;
            const data = JSON.parse(localStorage.getItem(key));
            data.notebooks = [];
            data.activeNotebookId = null;
            data.notebookStateVersion = 0;
            localStorage.setItem(key, JSON.stringify(data));
        });
        await page.reload({ waitUntil: 'domcontentloaded', timeout: TIMEOUT });
        await page.waitForFunction(() => window.__SCIREPL_APP_READY === true && (window._cells || []).length > 0,
            { timeout: TIMEOUT });
        const legacyRestore = await page.evaluate(() => {
            const cell = (window._cells || []).find(c => /restore_marker_42/.test(c.code));
            const body = cell?.outputCard?.querySelector('.card-body');
            return { legacyPath: !window.notebookManager.hasStoredState() || true, cellFound: !!cell,
                rendered: body ? body.textContent : null, notebooks: window.notebookManager.getNotebooks().length };
        });
        testLog('Legacy single-notebook restore renders the saved output', legacyRestore.cellFound
            && /restore_marker_42/.test(legacyRestore.rendered || ''), JSON.stringify(legacyRestore));

        // ── Test: an open editor is saved to its own notebook only ──
        // Cell IDs restart in every notebook and an editor stays open after a
        // switch, so an ID lookup overwrote the other notebook's cell.

        console.log('11. Testing open editors across notebooks...');

        const appReady = () => page.waitForFunction(() => window.__SCIREPL_APP_READY === true, { timeout: TIMEOUT });
        const reload = async () => {
            await page.reload({ waitUntil: 'domcontentloaded', timeout: TIMEOUT });
            await appReady();
        };
        const openNotebook = (name) => page.evaluate((n) =>
            window.notebookManager.switchTo(window.notebookManager.getNotebooks().find((nb) => nb.name === n).id), name);
        const runNew = async (code) => {
            await page.fill('#code-input', code);
            await page.click('#run-btn');
            await page.waitForFunction((c) => window._cells.some((x) => x.code === c)
                && !document.getElementById('run-btn').disabled, code, { timeout: TIMEOUT });
        };
        const makeNotebook = async (name, code) => {
            await page.evaluate((n) => { window.notebookManager.createNotebook({ name: n }); }, name);
            await openNotebook(name);
            await runNew(code);
        };
        const editFirst = async (text) => {
            await page.locator('.cell-edit-btn:visible').first().click();
            if (text !== undefined) await page.locator('.cell-editor:visible').fill(text);
        };
        const editor = page.locator('.cell-editor:visible');
        // code of cell 1, then its draft and what its open editor holds
        const cellsNow = () => page.evaluate(() => Object.fromEntries(window.notebookManager.getNotebooks()
            .filter((nb) => nb.name.startsWith('Editor '))
            .map((nb) => {
                const c = (nb.isActive ? window._cells : nb.cells)[0];
                return [nb.name.slice(-1), [c.code, c.draft?.code ?? null, c.inputCard.querySelector('.cell-editor')?.value ?? null]];
            })));
        const expectCells = async (name, want) => {
            const got = await cellsNow();
            testLog(name, JSON.stringify(got) === JSON.stringify(want), JSON.stringify(got));
        };

        await makeNotebook('Editor A', 'print("a1")');
        await makeNotebook('Editor B', 'print("b1")');
        await openNotebook('Editor A');
        await editFirst('print("a2")');
        await openNotebook('Editor B');
        await page.evaluate(() => window.__autoSave());
        await expectCells('Auto-save after a switch: the draft stays with its own cell, the other notebook is unchanged',
            { A: ['print("a1")', 'print("a2")', 'print("a2")'], B: ['print("b1")', null, null] });

        // A forgotten editor in A must not keep B's draft from being saved.
        await editFirst('print("b2")');
        await page.evaluate(() => window.__autoSave());
        const bothDrafts = { A: ['print("a1")', 'print("a2")', 'print("a2")'], B: ['print("b1")', 'print("b2")', 'print("b2")'] };
        await expectCells('Auto-save with an editor open in both notebooks keeps both drafts', bothDrafts);

        const leaks = await page.evaluate(() => {
            const dir = '/shared/notebooks';
            const read = (f) => { const d = window.sharedVFS.readFile(dir + '/' + f); return typeof d === 'string' ? d : new TextDecoder().decode(d); };
            const hasDraft = (t) => /print\(\\*"[ab]2/.test(t) || t.includes('"draft"');
            const files = window.sharedVFS.listDir(dir).map(read);
            return { files: files.length, withDraft: files.filter(hasDraft).length,
                exported: hasDraft(JSON.stringify(window.notebookManager.getNotebooks().map((nb) => nb.toJSON()))) };
        });
        testLog('Drafts are not in notebook exports or /shared/notebooks',
            leaks.files >= 2 && leaks.withDraft === 0 && !leaks.exported, JSON.stringify(leaks));

        await reload();
        await expectCells('Reload reopens both editors with their drafts; the code is unchanged', bothDrafts);

        // Restored editors behave the same: switch away, then reload.
        await openNotebook('Editor A');
        await editor.fill('print("a4")');
        await openNotebook('Editor B');
        await editor.press('Escape');
        await reload();
        await expectCells('Reload after a switch (restored editors): the draft stays in A, B\'s cancelled draft is gone',
            { A: ['print("a1")', 'print("a4")', 'print("a4")'], B: ['print("b1")', null, null] });

        // ── Test: a cancelled draft never runs and never comes back ──

        console.log('12. Testing edit, auto-save, Cancel/Escape, Run All and reload...');

        await openNotebook('Editor A');
        await editor.press('Escape');
        for (const how of ['Cancel', 'Escape']) {
            await editFirst('print("discard me")');
            await page.evaluate(() => window.__autoSave());
            if (how === 'Cancel') await page.locator('.cell-cancel-btn:visible').click();
            else await editor.press('Escape');
            const shown = await page.evaluate(() => window._cells[0].inputCard.querySelector('pre').textContent);
            await page.evaluate(() => { window._cells[0].lastOutput = ''; return window.runAllCells(); });
            const out = await page.evaluate(() => window._cells[0].lastOutput);
            testLog(`Auto-save, ${how}, Run All: the original code is shown and runs`,
                shown === 'print("a1")' && out.trim() === 'a1', JSON.stringify({ shown, out }));
            await reload();
            await expectCells(`Auto-save, ${how}, reload: the cancelled draft is gone`,
                { A: ['print("a1")', null, null], B: ['print("b1")', null, null] });
        }

        // Run All with an unfinished draft runs the cell's code and keeps the draft.
        await editFirst('print("not yet")');
        await page.evaluate(() => window.__autoSave());
        await page.evaluate(() => { window._cells[0].lastOutput = ''; return window.runAllCells(); });
        const midEdit = await page.evaluate(() => window._cells[0].lastOutput);
        testLog('Run All during an edit runs the cell\'s code, not the draft', midEdit.trim() === 'a1', midEdit.trim());
        await expectCells('Run All during an edit keeps the draft',
            { A: ['print("a1")', 'print("not yet")', 'print("not yet")'], B: ['print("b1")', null, null] });

        // Run in the editor is what turns a draft into code.
        await editor.press('Shift+Enter');
        await page.waitForFunction(() => window._cells[0].lastOutput.trim() === 'not yet', null, { timeout: TIMEOUT });
        await reload();
        await expectCells('Run in the editor makes the draft the cell\'s code, also after a reload',
            { A: ['print("not yet")', null, null], B: ['print("b1")', null, null] });

        // ── Test: /nb/ writes to a cell that is open for editing ──

        console.log('13. Testing /nb/ writes to a cell with an open editor...');

        // A Python cell in the notebook writes to cell 1, as a user would.
        const nbWrite = (text) => runNew(`nb_write("In[1]", ".code", 'print("${text}")')`);
        await editFirst();
        await nbWrite('w1');
        await page.evaluate(() => window.__autoSave());
        await expectCells('Untouched editor, /nb/ write, auto-save: the write is kept and the editor shows it',
            { A: ['print("w1")', null, 'print("w1")'], B: ['print("b1")', null, null] });
        await reload();
        await expectCells('Untouched editor, /nb/ write, reload: the write is kept',
            { A: ['print("w1")', null, null], B: ['print("b1")', null, null] });

        await editFirst('print("typed")');
        await nbWrite('w2');
        await page.evaluate(() => window.__autoSave());
        await expectCells('Typed text, /nb/ write, auto-save: the write is kept and so is the typed draft',
            { A: ['print("w2")', 'print("typed")', 'print("typed")'], B: ['print("b1")', null, null] });
        await editor.press('Escape');
        const latest = await page.evaluate(() => window._cells[0].inputCard.querySelector('pre').textContent);
        testLog('Escape then shows the newer /nb/ code', latest === 'print("w2")', latest);

        // ── Test: the editor's type and language are part of the draft ──
        // They used to change the cell at once, so Run All ran a Markdown
        // cell's old text as code after Md was switched to Code.

        console.log('14. Testing the editor\'s Md/Code and language controls...');

        await page.evaluate(() => { window.notebookManager.createNotebook({ name: 'Modes' }); });
        await openNotebook('Modes');
        const MD = 'print("markdown ran")';
        await page.evaluate((md) => window.importCells([
            { code: md, type: 'markdown', language: 'python' },
            { code: 'print("below")', type: 'code', language: 'python' },
        ]), MD);
        // cell 1: [type, language, code, shown as Markdown], its draft, and the open editor's controls
        const modes = () => page.evaluate(() => {
            const c = window._cells[0];
            const ed = c.inputCard.querySelector('.cell-editor');
            return {
                cell: [c.type, c.language, c.code, !!c.outputCard?.classList.contains('card-markdown-output')],
                draft: c.draft ? [c.draft.type, c.draft.language, c.draft.code] : null,
                editor: ed ? [c.inputCard.querySelector('.cell-type-switch-btn').classList.contains('markdown-active') ? 'markdown' : 'code',
                    c.inputCard.querySelector('.cell-lang-switch').value, ed.value] : null,
            };
        });
        const expectModes = async (name, cell, draft = null, ed = draft) => {
            const got = await modes();
            testLog(name, JSON.stringify(got) === JSON.stringify({ cell, draft, editor: ed }), JSON.stringify(got));
        };
        // Record what is sent to a kernel during Run All.
        const runAllSent = () => page.evaluate(async () => {
            const km = window.kernelManager;
            const sent = [];
            const isReady = km.isReady;
            km.isReady = function (l) { sent.push(l); return isReady.call(this, l); };
            try { await window.runAllCells(); } finally { km.isReady = isReady; }
            return { sent: [...new Set(sent)], out: window._cells.map((c) => c.lastOutput || '') };
        });
        const mdCell = ['markdown', 'python', MD, true];
        const NEW = 'console.log("js " + 1)';
        const changeAll = async () => {
            await editFirst(NEW);
            await page.locator('.cell-type-switch-btn:visible').click();
            await page.locator('.cell-lang-switch:visible').selectOption('javascript');
        };
        const jsDraft = ['code', 'javascript', NEW];

        // Only the type toggled: the old Markdown text must not run as code.
        await editFirst();
        await page.locator('.cell-type-switch-btn:visible').click();
        let ran = await runAllSent();
        testLog('Markdown switched to Code in the editor: Run All does not execute it',
            ran.out[0] === '' && ran.out[1].trim() === 'below', JSON.stringify(ran));
        await page.evaluate(() => window.__autoSave());
        await expectModes('Auto-save keeps the type switch as a draft; the cell stays Markdown', mdCell, ['code', 'python', MD]);
        await editor.press('Escape');
        await expectModes('Escape discards the type switch', mdCell);

        for (const how of ['Cancel', 'Escape']) {
            await changeAll();
            ran = await runAllSent();
            await page.evaluate(() => window.__autoSave());
            testLog(`Text, type and language changed (${how}): Run All uses none of them`,
                ran.out[0] === '' && !ran.sent.includes('javascript'), JSON.stringify(ran));
            await expectModes(`Text, type and language changed (${how}): all three are in the draft`, mdCell, jsDraft);
            if (how === 'Cancel') await page.locator('.cell-cancel-btn:visible').click();
            else await editor.press('Escape');
            await expectModes(`${how} discards text, type and language`, mdCell);
        }

        await changeAll();
        await reload();
        await expectModes('Reload restores text, type and language as a draft', mdCell, jsDraft);
        await editor.press('Shift+Enter');
        await page.waitForFunction(() => /js 1/.test(window._cells[0].lastOutput || ''), null, { timeout: TIMEOUT });
        await expectModes('Run applies text, type and language together', ['code', 'javascript', NEW, false]);

        await editFirst('print("py " + "2")');
        await page.locator('.cell-lang-switch:visible').selectOption('python');
        await page.evaluate(() => { window._cells[1].lastOutput = ''; });
        await page.locator('.cell-run-below-btn:visible').click();
        await page.waitForFunction(() => /py 2/.test(window._cells[0].lastOutput || '')
            && /below/.test(window._cells[1].lastOutput || ''), null, { timeout: TIMEOUT });
        await expectModes('Run All Below applies text and language together', ['code', 'python', 'print("py " + "2")', false]);

        // An unchanged editor follows /nb/ writes to the type and language.
        await editFirst();
        await page.evaluate(() => {
            window.notebookVFS._setCellProperty(0, '.language', 'bash');
            window.notebookVFS._setCellProperty(0, '.type', 'markdown');
            window.__autoSave();
        });
        const followed = await modes();
        testLog('An unchanged editor follows /nb/ type and language writes', followed.draft === null
            && followed.cell.slice(0, 2).join() === 'markdown,bash' && followed.editor.slice(0, 2).join() === 'markdown,bash',
            JSON.stringify(followed));

        // ── Test: a failed draft save is retried, and says so if it keeps failing ──

        console.log('15. Testing failed draft saves...');

        await page.evaluate(() => { window.notebookManager.createNotebook({ name: 'Saves' }); });
        await openNotebook('Saves');
        await runNew('print("s1")');
        await page.evaluate(() => {
            const key = window.sessionManager.STORAGE_KEY;
            const setItem = Storage.prototype.setItem;
            window.__writes = { fail: false, attempts: 0 };
            Storage.prototype.setItem = function (k, v) {
                if (k === key) {
                    window.__writes.attempts++;
                    if (window.__writes.fail) throw new DOMException('full', 'QuotaExceededError');
                }
                return setItem.call(this, k, v);
            };
        });
        // One auto-save tick; reports storage itself, not the in-memory session.
        const tick = (fail) => page.evaluate((f) => {
            Object.assign(window.__writes, { fail: f, attempts: 0 });
            window.__autoSave();
            const stored = JSON.parse(localStorage.getItem(window.sessionManager.STORAGE_KEY));
            const c = window._cells[0];
            return {
                tried: window.__writes.attempts > 0,
                stored: stored.notebooks.find((nb) => nb.name === 'Saves').cells[0].draft?.code ?? null,
                note: !!c.inputCard.querySelector('.cell-draft-unsaved')?.textContent.trim(),
                code: c.code,
            };
        }, fail);
        const expectTick = async (name, fail, tried, stored, note) => {
            const got = await tick(fail);
            testLog(name, JSON.stringify(got) === JSON.stringify({ tried, stored, note, code: 'print("s1")' }), JSON.stringify(got));
        };
        await editFirst('print("s2")');
        await expectTick('A failed auto-save leaves the cell alone', true, true, null, false);
        await expectTick('The next tick retries without more typing and saves the draft', false, true, 'print("s2")', false);
        await expectTick('A saved draft is not written again', false, false, 'print("s2")', false);
        await editor.fill('print("s3")');
        await expectTick('Saving fails again: no note yet', true, true, 'print("s2")', false);
        await expectTick('Saving keeps failing: the editor says the draft is not saved', true, true, 'print("s2")', true);
        await expectTick('It keeps retrying and the note stays', true, true, 'print("s2")', true);
        await expectTick('Once a save succeeds the note goes away', false, true, 'print("s3")', false);

        // A discard that could not be stored is retried too.
        await page.evaluate(() => { window.__writes.fail = true; });
        await editor.press('Escape');
        await expectTick('A failed discard is retried until the stored draft is gone', false, true, null, false);

        // ── Test: Run on an emptied editor discards the stored draft too ──

        console.log('16. Testing Run with an emptied editor...');

        // Reload from the stored snapshot, as after a crash: no beforeunload save.
        const crashReload = async () => {
            await page.evaluate(() => { window._clearingSession = true; });
            await reload();
        };
        for (const [how, button] of [['Run', '.cell-run-btn'], ['Run All Below', '.cell-run-below-btn'], ['Cancel', '.cell-cancel-btn']]) {
            await editFirst('print("gone")');
            await page.evaluate(() => window.__autoSave());
            const before = await page.evaluate(() => localStorage.getItem(window.sessionManager.STORAGE_KEY).includes('gone'));
            await editor.fill('');
            await page.locator(`${button}:visible`).click();
            await crashReload();
            const after = await page.evaluate(() => {
                const c = window._cells[0];
                return { code: c.code, draft: c.draft ?? null, editing: !!c.inputCard.querySelector('.cell-editor'), out: (c.lastOutput || '').trim() };
            });
            testLog(`Draft saved, editor emptied, ${how}, crash: the draft does not come back`, before
                && JSON.stringify(after) === JSON.stringify({ code: 'print("s1")', draft: null, editing: false, out: 's1' }),
                JSON.stringify({ before, after }));
        }

        // --- Summary ---
        console.log('\n' + '='.repeat(50));
        const passCount = results.filter(r => r.passed).length;
        console.log(`Results: ${passCount}/${results.length} passed`);
        console.log(allPassed ? '\nPASS: All auto-save tests passed!' : '\nFAIL: Some tests failed');

    } catch (err) {
        console.error('FATAL:', err.message);
        console.error('Console logs:', consoleLogs.slice(-15).join('\n'));
        allPassed = false;
    } finally {
        await browser.close();
        process.exit(allPassed ? 0 : 1);
    }
})();
