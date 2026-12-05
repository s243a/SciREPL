// Playwright test: the composer must not lose code or put a cell in the
// wrong notebook when a run overlaps with typing or a notebook switch.
//
// The kernel is paused from the test (a gate on pyodide.runPythonAsync, and
// on ensureReady for "the language is loading"), so every race is exact:
//   1. Type a new draft while a run is paused, then let it finish: the new
//      draft stays in the box.
//   2. Run (Shift+Enter or Ctrl+Enter) while another run is busy: nothing
//      runs, the draft stays, a notice says why.
//   3. Submit in notebook A while the language loads, switch to B, let it
//      load: no cell, output or history in B (or in A); the code is still in
//      the box with a notice. Checked again after a reload.
//   4. Submit in A, switch to B while it runs: the cell and its output stay
//      in A, B gets nothing. Checked again after a reload.
//   5. An existing cell's Run, Shift+Enter or Run All Below while the
//      composer run is busy: refused before the editor closes, so the draft
//      stays editable. Auto-running imports and Run All Below wait their turn
//      for the shared output card: every cell gets only its own output.
//   6. Switch the composer to Markdown while the language loads: the Python
//      submission still runs as Python.
//   7. Completion does not pull focus back to the composer if the user moved
//      on (or switched notebook); it does if focus was still there.
//   8. Run All and Run All Below in notebook C, switch to D while C's first
//      cell runs: that cell finishes in C, the batch stops, no D cell runs
//      (C and D share cell IDs, so following window._cells would run D's).
//   9. A run in notebook E reads and writes /nb/./.code and /nb/In[1]/.code
//      after the user switched to F (cross-notebook writes off): both are
//      refused with a message, F and E are unchanged. Back in E, /nb/ works.
import { chromium } from 'playwright';

const TIMEOUT = 180_000;
const APP_URL = process.env.SCIREPL_TEST_BASE || 'http://localhost:8085/';

(async () => {
    const browser = await chromium.launch({ headless: true });
    let allPassed = true, count = 0;
    const check = (name, passed, detail) => {
        count++;
        if (!passed) allPassed = false;
        console.log(`  [${passed ? 'PASS' : 'FAIL'}] ${name}${detail !== undefined ? ': ' + detail : ''}`);
    };

    try {
        const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        await ctx.addInitScript(() => {
            localStorage.setItem('scirepl_privacy_accepted', '1');
            localStorage.setItem('scirepl_onboarding_seen', '1');
            localStorage.setItem('scirepl_auto_download', '1'); // no runtime download dialog
            addEventListener('DOMContentLoaded', () => {
                const v = window.KERNEL_CONFIG?.app?.version;
                if (v) localStorage.setItem('scirepl_whats_new_seen_version', v);
            }, { once: true });
        });
        const page = await ctx.newPage();
        page.on('pageerror', (e) => console.log('  [pageerror]', e.message));
        page.on('dialog', (d) => { console.log('  [dialog]', d.message()); d.dismiss(); });

        const ready = () => page.waitForFunction(() => window.__SCIREPL_APP_READY === true
            && document.getElementById('status-badge')?.className === 'ready', null, { timeout: TIMEOUT });
        await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: TIMEOUT });
        await ready();

        // Gates: while armed, the next execute / ensureReady waits for release().
        const installGates = () => page.evaluate(() => {
            const km = window.kernelManager;
            const g = window.__gates = { exec: false, init: false, waiting: [], fakeNotReady: false, log: [] };
            const hold = () => new Promise((r) => g.waiting.push(r));
            // Python runs through pyodide.runPythonAsync (app.js
            // executePythonLegacy); other languages through km.execute.
            const exec = km.execute.bind(km);
            km.execute = async (code, lang) => { if (g.exec) await hold(); return exec(code, lang); };
            const py = km.getKernel('python').getPyodide();
            const runAsync = py.runPythonAsync.bind(py);
            py.runPythonAsync = async (...args) => { g.log.push(String(args[0])); if (g.exec) await hold(); return runAsync(...args); };
            const isReady = km.isReady.bind(km);
            km.isReady = (lang) => (g.fakeNotReady ? false : isReady(lang));
            const ensure = km.ensureReady.bind(km);
            km.ensureReady = async (lang) => {
                if (g.init) { g.init = false; g.fakeNotReady = false; await hold(); }
                return ensure(lang);
            };
            window.__release = () => { const w = g.waiting.splice(0); g.exec = false; w.forEach((r) => r()); return w.length; };
        });
        // Python loads on the first run: warm it up, then install the gates.
        await page.locator('#code-input').fill('race_warm = 0');
        await page.locator('#code-input').focus();
        await page.keyboard.press('Shift+Enter');
        await page.waitForFunction(() => (window._cells || []).some((c) => c.code === 'race_warm = 0'), null, { timeout: TIMEOUT });
        await ready();
        await installGates();

        const value = () => page.$eval('#code-input', (el) => el.value);
        const cellsHere = () => page.evaluate(() => (window._cells || []).map((c) => c.code));
        const notice = () => page.$eval('#keyboard-focus-status', (el) => el.textContent).catch(() => '');
        const waiting = (n) => page.waitForFunction((k) => window.__gates.waiting.length >= k, n, { timeout: 30_000 });
        const submit = async (code, key = 'Shift+Enter') => {
            await page.locator('#code-input').fill(code);
            await page.locator('#code-input').focus();
            await page.keyboard.press(key);
        };

        // --- 1 and 2: a new draft while a run is paused; a busy Run shortcut ---
        await page.evaluate(() => { window.__gates.exec = true; });
        await submit('race_a = 1');
        await waiting(1);
        check('paused run: the cell exists and the box is empty for the next draft',
            (await cellsHere()).includes('race_a = 1') && (await value()) === '', JSON.stringify(await value()));
        await page.locator('#code-input').focus();
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.type('race_b = 2');
        const before = (await cellsHere()).length;
        await page.keyboard.press('Shift+Enter');
        await page.keyboard.press('Control+Enter');
        await page.waitForTimeout(300);
        check('busy: Shift+Enter / Ctrl+Enter do not start a second run',
            (await cellsHere()).length === before && (await page.evaluate(() => window.__gates.waiting.length)) === 1,
            JSON.stringify(await cellsHere()));
        check('busy: the draft is left as typed', (await value()) === 'race_b = 2', JSON.stringify(await value()));
        check('busy: a notice says to wait', /wait/i.test(await notice()), await notice());
        await page.evaluate(() => window.__release());
        await ready();
        check('after the run finishes: the new draft is still in the box', (await value()) === 'race_b = 2', JSON.stringify(await value()));
        check('after the run finishes: the new draft was not run', !(await cellsHere()).includes('race_b = 2'));

        // Cell helpers: by code, in the active notebook.
        const cellOf = (code) => page.evaluate((c) => {
            const cell = (window._cells || []).find((x) => x.code === c);
            if (!cell) return null;
            const out = cell.outputCard ? cell.outputCard.querySelector('.card-body')?.textContent || '' : '';
            return { id: String(cell.id), type: cell.type, out: out.trim(), last: (cell.lastOutput || '').trim() };
        }, code);
        const editCell = async (code) => {
            const c = await cellOf(code);
            await page.locator(`#repl-wrapper .card-input[data-cell-id="${c.id}"] .cell-edit-btn`).evaluate((b) => b.click());
            await page.waitForSelector(`#repl-wrapper .card-input[data-cell-id="${c.id}"] .cell-editor`, { timeout: 5000 });
            return c.id;
        };
        const editorState = (id) => page.evaluate((cid) => {
            const ed = document.querySelector(`#repl-wrapper .card-input[data-cell-id="${cid}"] .cell-editor`);
            return ed ? { open: true, value: ed.value, focused: document.activeElement === ed } : { open: false };
        }, id);

        // --- 5: an existing cell's Run while the composer run is busy ---
        await page.evaluate(() => { window.__gates.exec = true; });
        await submit('print(1111)');
        await waiting(1);
        const editId = await editCell('race_a = 1');
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.type('print(2222)');
        await page.keyboard.press('Shift+Enter');
        let ed = await editorState(editId);
        check('busy: Shift+Enter in a cell editor keeps the editor open with the draft',
            ed.open && ed.value === 'print(2222)' && ed.focused, JSON.stringify(ed));
        check('busy: the cell editor shows the wait notice', /wait/i.test(await notice()), await notice());
        await page.locator(`#repl-wrapper .card-input[data-cell-id="${editId}"] .cell-run-btn`).click();
        ed = await editorState(editId);
        check('busy: the editor Run button keeps the editor open with the draft', ed.open && ed.value === 'print(2222)', JSON.stringify(ed));
        await page.locator(`#repl-wrapper .card-input[data-cell-id="${editId}"] .cell-run-below-btn`).click();
        ed = await editorState(editId);
        check('busy: Run All Below keeps the editor open with the draft', ed.open && ed.value === 'print(2222)', JSON.stringify(ed));
        check('busy: no second execution started', (await page.evaluate(() => window.__gates.waiting.length)) === 1);

        // An import that runs its cells waits for the composer's run.
        const imported = page.evaluate(() => window.importCells([{ code: 'print(3333)', type: 'code', language: 'python' }], { autoExecute: true }));
        await page.waitForTimeout(400);
        check('overlap: an auto-running import waits for the run in progress',
            (await page.evaluate(() => window.__gates.waiting.length)) === 1);
        await page.evaluate(() => window.__release());
        await imported;
        await ready();
        let c1 = await cellOf('print(1111)'), c3 = await cellOf('print(3333)');
        check('overlap: the composer cell has only its own output', c1 && c1.out === '1111', JSON.stringify(c1));
        check('overlap: the imported cell has only its own output', c3 && c3.out === '3333', JSON.stringify(c3));
        ed = await editorState(editId);
        check('after the run: the cell editor still has the draft, and its Run works now', ed.open && ed.value === 'print(2222)');
        await page.locator(`#repl-wrapper .card-input[data-cell-id="${editId}"] .cell-run-btn`).click();
        await ready();
        const c2 = await cellOf('print(2222)');
        check('after the run: the edited cell ran with its own output', c2 && c2.out === '2222', JSON.stringify(c2));

        // Run All Below (paused on its first cell) with an import alongside.
        await page.evaluate(() => { window.__gates.exec = true; });
        const belowId = await editCell('print(1111)');
        await page.locator(`#repl-wrapper .card-input[data-cell-id="${belowId}"] .cell-run-below-btn`).click();
        await waiting(1);
        const imported2 = page.evaluate(() => window.importCells([{ code: 'print(4444)', type: 'code', language: 'python' }], { autoExecute: true }));
        await page.waitForTimeout(300);
        await page.evaluate(() => window.__release());
        await imported2;
        await ready();
        await page.waitForTimeout(500);
        await ready();
        const outs = {};
        for (const code of ['print(1111)', 'print(3333)', 'print(4444)']) outs[code] = (await cellOf(code))?.out;
        check('Run All Below + import: every cell has only its own output',
            outs['print(1111)'] === '1111' && outs['print(3333)'] === '3333' && outs['print(4444)'] === '4444', JSON.stringify(outs));

        // --- 6: the composer's type changes while the language loads ---
        await page.evaluate(() => { window.__gates.init = true; window.__gates.fakeNotReady = true; });
        await submit('print(5151)');
        await waiting(1);
        await page.locator('#cell-type-toggle').click(); // Code -> Md
        const toggled = await page.locator('#cell-type-toggle').textContent();
        await page.evaluate(() => window.__release());
        await ready();
        const c5 = await cellOf('print(5151)');
        check('type changed while loading: the submission still runs as Python code',
            toggled === 'Md' && c5 && c5.type === 'code' && c5.out === '5151', JSON.stringify({ toggled, c5 }));
        await page.locator('#cell-type-toggle').click(); // back to Code

        // --- 7: completion does not pull focus back to the composer ---
        await page.evaluate(() => { window.__gates.exec = true; });
        await submit('print(6161)');
        await waiting(1);
        await page.locator('#menu-btn').focus();
        await page.evaluate(() => window.__release());
        await ready();
        await page.waitForTimeout(200);
        check('focus moved on during the run: it stays where the user put it',
            await page.evaluate(() => document.activeElement?.id === 'menu-btn'),
            await page.evaluate(() => document.activeElement?.id || document.activeElement?.className));
        await page.evaluate(() => { window.__gates.exec = true; });
        await submit('print(6262)');
        await waiting(1);
        await page.evaluate(() => window.__release());
        await ready();
        await page.waitForTimeout(200);
        check('focus left in the composer: it is still there after the run',
            await page.evaluate(() => document.activeElement?.id === 'code-input'));

        // --- 3: switch notebook while the language loads ---
        const nbA = await page.evaluate(() => window.notebookManager.getActiveNotebook().id);
        const nbB = await page.evaluate(() => window.notebookManager.createNotebook({ name: 'Race B' }).id);
        await page.evaluate(() => window.notebookManager.renderSelector());
        const nbCells = (id) => page.evaluate((nid) => {
            const nm = window.notebookManager;
            const nb = nm.getNotebook(nid);
            const cells = nb.isActive ? window._cells : nb.cells;
            const dom = nb.replContainer ? [...nb.replContainer.querySelectorAll('.card-input')].length : 0;
            return { codes: (cells || []).map((c) => c.code), outputs: (cells || []).map((c) => c.lastOutput || ''), dom,
                has4242: !!nb.replContainer && nb.replContainer.textContent.includes('4242') };
        }, id);
        const history = () => page.evaluate(() => window.sessionManager.session.history.slice());
        const aBefore = (await nbCells(nbA)).codes.length;
        await page.evaluate(() => { window.__gates.init = true; window.__gates.fakeNotReady = true; });
        await submit('race_init = 42');
        await waiting(1);
        await page.evaluate((id) => window.notebookManager.switchTo(id), nbB);
        await page.evaluate(() => window.__release());
        await ready();
        let b = await nbCells(nbB), a = await nbCells(nbA);
        check('switch while loading: no cell in notebook B', !b.codes.includes('race_init = 42') && b.dom === 0, JSON.stringify(b));
        check('switch while loading: no cell added to notebook A either', a.codes.length === aBefore, JSON.stringify(a.codes));
        check('switch while loading: not added to the history', !(await history()).includes('race_init = 42'));
        check('switch while loading: the code is still in the box', (await value()) === 'race_init = 42', JSON.stringify(await value()));
        check('switch while loading: a notice says it was not run', /notebook/i.test(await notice()), await notice());

        // --- 4: switch notebook while the cell runs ---
        await page.evaluate((id) => window.notebookManager.switchTo(id), nbA);
        await ready();
        await page.evaluate(() => { window.__gates.exec = true; });
        await submit('print(4242)');
        await waiting(1);
        await page.evaluate((id) => window.notebookManager.switchTo(id), nbB);
        await page.evaluate(() => document.activeElement?.blur());
        await page.evaluate(() => window.__release());
        await ready();
        b = await nbCells(nbB); a = await nbCells(nbA);
        check('switch while running: no cell or output in notebook B',
            !b.codes.includes('print(4242)') && b.dom === 0 && !b.has4242, JSON.stringify(b));
        check('switch while running: completion does not pull focus to the composer',
            await page.evaluate(() => document.activeElement?.id !== 'code-input'),
            await page.evaluate(() => document.activeElement?.id || document.activeElement?.className));
        check('switch while running: the cell and its output stay in notebook A',
            a.codes.includes('print(4242)') && a.outputs.some((o) => o.includes('4242')), JSON.stringify(a));

        // --- 8: switch notebook while Run All / Run All Below is running ---
        const makeNotebook = async (name, codes) => {
            const id = await page.evaluate((n) => window.notebookManager.createNotebook({ name: n }).id, name);
            await page.evaluate((nid) => window.notebookManager.switchTo(nid), id);
            await page.evaluate((cs) => window.importCells(cs.map((code) => ({ code, type: 'code', language: 'python' }))), codes);
            return id;
        };
        const outputsIn = (id) => page.evaluate((nid) => {
            const nb = window.notebookManager.getNotebook(nid);
            const cells = nb.isActive ? window._cells : nb.cells;
            const out = {};
            for (const c of cells) {
                const card = c.outputCard ? c.outputCard.querySelector('.card-body')?.textContent || '' : '';
                out[c.code] = { id: String(c.id), out: card.trim(), last: (c.lastOutput || '').trim() };
            }
            return out;
        }, id);
        const batchCase = async (label, start) => {
            const nbC = await makeNotebook(`${label} C`, ['print(7101)', 'print(7102)']);
            const nbD = await makeNotebook(`${label} D`, ['print(7201)', 'print(7202)']);
            await page.evaluate((id) => window.notebookManager.switchTo(id), nbC);
            await ready();
            await page.evaluate(() => { window.__gates.log = []; window.__gates.exec = true; });
            await start(nbC);
            await waiting(1);
            await page.evaluate((id) => window.notebookManager.switchTo(id), nbD);
            await page.evaluate(() => window.__release());
            await ready();
            await page.waitForTimeout(500);
            await ready();
            const ran = await page.evaluate(() => window.__gates.log.slice());
            const c = await outputsIn(nbC), d = await outputsIn(nbD);
            const dDom = await page.evaluate((nid) => window.notebookManager.getNotebook(nid).replContainer?.textContent || '', nbD);
            check(`${label}: the notebooks share cell IDs (the case that went wrong)`,
                c['print(7101)'].id === d['print(7201)'].id, JSON.stringify({ c: c['print(7101)'].id, d: d['print(7201)'].id }));
            check(`${label}: the running cell finished in its own notebook`,
                c['print(7101)'].out === '7101' && c['print(7101)'].last === '7101', JSON.stringify(c['print(7101)']));
            check(`${label}: no cell in the other notebook ran`,
                !ran.some((x) => /72\d\d/.test(x)) && !d['print(7201)'].out && !d['print(7202)'].out
                && !/7101|7201|7202/.test(dDom.replace(/print\(\d+\)/g, '')),
                JSON.stringify({ ran, d }));
            check(`${label}: the rest of the batch stopped`,
                !ran.some((x) => x.includes('7102')) && !c['print(7102)'].out, JSON.stringify({ ran, c }));
            check(`${label}: a notice says the run stopped`, /stopped/i.test(await notice()), await notice());
            return { nbC, nbD };
        };
        await batchCase('Run All', async () => {
            await page.evaluate(() => { window.__batch = window.runAllCells(); });
        });
        const lastCase = await batchCase('Run All Below', async (nbC) => {
            await page.evaluate((nid) => {
                const box = window.notebookManager.getNotebook(nid).replContainer;
                const id = window._cells.find((x) => x.code === 'print(7101)').id;
                box.querySelector(`.card-input[data-cell-id="${id}"] .cell-edit-btn`).click();
            }, nbC);
            await page.evaluate((nid) => {
                const box = window.notebookManager.getNotebook(nid).replContainer;
                const id = window._cells.find((x) => x.code === 'print(7101)').id;
                box.querySelector(`.card-input[data-cell-id="${id}"] .cell-run-below-btn`).click();
            }, nbC);
        });
        // Without a switch, Run All still runs every cell of its notebook.
        await page.evaluate((id) => window.notebookManager.switchTo(id), lastCase.nbC);
        await page.evaluate(() => window.runAllCells());
        await ready();
        const full = await outputsIn(lastCase.nbC);
        check('Run All without a switch runs every cell',
            full['print(7101)'].out === '7101' && full['print(7102)'].out === '7102', JSON.stringify(full));

        // --- 9: /nb/ access from a run whose notebook is no longer active ---
        await page.evaluate(() => {
            const v = window.notebookVFS;
            v._saveSettings({ ...v._getSettings(), crossNotebookWrite: false, crossNotebookRead: false });
        });
        const nbProbe = [
            'r = []',
            "for path in ('.', 'In[1]'):",
            '    try:',
            "        nb_read(path, '.code'); r.append('read-ok')",
            '    except Exception as e:',
            "        r.append('read-refused' if 'switched away' in str(e) else 'read-error:' + str(e)[:60])",
            '    try:',
            "        nb_write(path, '.code', 'print(9999)'); r.append('write-ok')",
            '    except Exception as e:',
            "        r.append('write-refused' if 'switched away' in str(e) else 'write-error:' + str(e)[:60])",
            "print(' '.join(r))",
        ].join('\n');
        const nbE = await page.evaluate(() => window.notebookManager.createNotebook({ name: 'Pin E' }).id);
        const nbF = await makeNotebook('Pin F', ['print(8101)']);
        await page.evaluate((id) => window.notebookManager.switchTo(id), nbE);
        await ready();
        await page.evaluate(() => { window.__gates.exec = true; });
        await submit(nbProbe);
        await waiting(1);
        await page.evaluate((id) => window.notebookManager.switchTo(id), nbF);
        await page.evaluate(() => window.__release());
        await ready();
        await page.waitForTimeout(300);
        const codesIn = (id) => page.evaluate((nid) => {
            const nb = window.notebookManager.getNotebook(nid);
            return (nb.isActive ? window._cells : nb.cells).map((c) => c.code);
        }, id);
        const eOut = await outputsIn(nbE);
        const probe = eOut[nbProbe] || {};
        check('/nb/ after a switch: the run\'s relative and In[1] reads and writes are refused',
            probe.out === 'read-refused write-refused read-refused write-refused', JSON.stringify(probe));
        check('/nb/ after a switch: the active notebook F is untouched',
            JSON.stringify(await codesIn(nbF)) === JSON.stringify(['print(8101)']), JSON.stringify(await codesIn(nbF)));
        check('/nb/ after a switch: the run\'s own notebook E is unchanged too',
            JSON.stringify(await codesIn(nbE)) === JSON.stringify([nbProbe]), JSON.stringify(await codesIn(nbE)));
        // Back in E, a run's /nb/ works as before (and the pin was released).
        await page.evaluate((id) => window.notebookManager.switchTo(id), nbE);
        await ready();
        await page.evaluate(() => window.runAllCells());
        await ready();
        const again = (await outputsIn(nbE))[nbProbe] || (await outputsIn(nbE))['print(9999)'] || {};
        check('/nb/ in its own notebook still reads and writes',
            again.out === 'read-ok write-ok read-ok write-ok' && JSON.stringify(await codesIn(nbE)) === JSON.stringify(['print(9999)']),
            JSON.stringify({ again, codes: await codesIn(nbE) }));
        check('/nb/ outside a run is not pinned', await page.evaluate(() => window.notebookVFS.runNotebookActive()
            && window.notebookVFS._run === null));

        // --- Persisted state: reload ---
        await page.evaluate(() => window.notebookManager.saveState());
        await page.reload({ waitUntil: 'domcontentloaded', timeout: TIMEOUT });
        await ready();
        b = await nbCells(nbB); a = await nbCells(nbA);
        check('after reload: notebook B is still empty', b.codes.length === 0 && !b.has4242, JSON.stringify(b));
        check('after reload: notebook A has the run cell with its output and not the cancelled one',
            a.codes.includes('print(4242)') && a.outputs.some((o) => o.includes('4242')) && !a.codes.includes('race_init = 42'),
            JSON.stringify(a));
    } catch (e) {
        check('test ran to completion', false, e.message);
    } finally {
        await browser.close();
    }
    console.log(allPassed ? `\nAll ${count} composer-race checks passed.` : `\nNOT all ${count} composer-race checks passed.`);
    process.exit(allPassed ? 0 : 1);
})();
