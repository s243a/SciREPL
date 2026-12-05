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
            const g = window.__gates = { exec: false, init: false, waiting: [], fakeNotReady: false };
            const hold = () => new Promise((r) => g.waiting.push(r));
            // Python runs through pyodide.runPythonAsync (app.js
            // executePythonLegacy); other languages through km.execute.
            const exec = km.execute.bind(km);
            km.execute = async (code, lang) => { if (g.exec) await hold(); return exec(code, lang); };
            const py = km.getKernel('python').getPyodide();
            const runAsync = py.runPythonAsync.bind(py);
            py.runPythonAsync = async (...args) => { if (g.exec) await hold(); return runAsync(...args); };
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
        await page.evaluate(() => window.__release());
        await ready();
        b = await nbCells(nbB); a = await nbCells(nbA);
        check('switch while running: no cell or output in notebook B',
            !b.codes.includes('print(4242)') && b.dom === 0 && !b.has4242, JSON.stringify(b));
        check('switch while running: the cell and its output stay in notebook A',
            a.codes.includes('print(4242)') && a.outputs.some((o) => o.includes('4242')), JSON.stringify(a));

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
