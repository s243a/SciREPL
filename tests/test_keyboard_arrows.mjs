// Playwright test: arrow keys within groups of controls, and keyboard focus
// that can be seen (Windows pilot run 10).
//
//   - Cells: one Tab stop; Up/Down/Home/End move between cells; the focused
//     cell shows its buttons and "Actions: Shift+F10"; its buttons are in the
//     actions menu, not the Tab order; Enter edits; arrows inside the editor
//     stay in the editor; leaving the editor returns focus to the cell;
//     deleting the focused cell leaves focus on a neighbour.
//   - Notebooks (sidebar and tabs): reachable by keyboard; arrows move;
//     Enter switches and focus follows the new active notebook.
//   - Notebook 2 (its cells live in their own container): switch to it by
//     keyboard, Tab to its cells, Down, Enter to edit, Escape back to the
//     cell; again after a reload, and in notebook 1 (hidden at load).
//   - Menu: Up/Down between its buttons (Tab still works).
//   - Sections: Tab moves notebooks → cells → composer → header (and the
//     math palette in Math Mode), Shift+Tab back, wrapping; in the sidebar,
//     tab and dropdown layouts. Shift+F10 / the Menu key opens actions for a
//     cell, a notebook or the composer; every control stays reachable.
//   - The Tab notice stays long enough to read and sits above the input bar.
//
// Real key presses; every check reads document.activeElement.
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
            addEventListener('DOMContentLoaded', () => {
                const v = window.KERNEL_CONFIG?.app?.version;
                if (v) localStorage.setItem('scirepl_whats_new_seen_version', v);
            }, { once: true });
        });
        const page = await ctx.newPage();
        page.on('pageerror', (e) => console.log('  [pageerror]', e.message));
        page.on('dialog', (d) => d.accept());
        await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: TIMEOUT });
        await page.waitForFunction(() => window.__SCIREPL_APP_READY === true, null, { timeout: TIMEOUT });
        await page.waitForFunction(() => document.getElementById('status-badge')?.className === 'ready', null, { timeout: TIMEOUT });

        const activeCell = () => page.evaluate(() => {
            const a = document.activeElement;
            return a && a.classList.contains('card-input') ? a.dataset.cellId : null;
        });
        const frame = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const menuState = () => page.evaluate(() => {
            const m = document.querySelector('.sci-actions-menu');
            if (!m) return null;
            return {
                role: m.getAttribute('role'),
                focusIn: m.contains(document.activeElement),
                items: [...m.querySelectorAll('button')].map((b) => b.textContent),
                checked: [...m.querySelectorAll('[aria-checked="true"]')].map((b) => b.textContent),
            };
        });
        // In an open actions menu: arrow to the item, then Enter.
        const menuChoose = async (label) => {
            for (let i = 0; i < 20; i++) {
                if ((await page.evaluate(() => document.activeElement?.textContent)) === label) break;
                await page.keyboard.press('ArrowDown');
            }
            await page.keyboard.press('Enter');
            await frame();
        };

        // --- Cells ---
        for (const code of ['a = 1', 'b = 2', 'c = 3']) {
            // One at a time: Shift+Enter while a cell is still running can drop it.
            await page.waitForFunction(() => document.getElementById('status-badge')?.className === 'ready', null, { timeout: TIMEOUT });
            await page.locator('#code-input').fill(code);
            await page.locator('#code-input').focus();
            await page.keyboard.press('Shift+Enter');
            await page.waitForFunction((c) => (window._cells || []).some((x) => x.code === c), code, { timeout: TIMEOUT });
        }
        await page.waitForFunction(() => document.getElementById('status-badge')?.className === 'ready', null, { timeout: TIMEOUT });
        await frame();
        const ids = await page.evaluate(() => window._cells.map((c) => String(c.id)));

        const stops = await page.evaluate(() => [...document.querySelectorAll('#repl .card-input')]
            .filter((c) => c.tabIndex === 0).length);
        check('cells: the cell list is one Tab stop', stops === 1, String(stops));
        const hiddenButtons = await page.evaluate(() => [...document.querySelectorAll('#repl .card-input')]
            .filter((c) => c.tabIndex !== 0)
            .every((c) => [...c.querySelectorAll('button')].every((b) => b.tabIndex === -1)));
        check('cells: other cells\' buttons are out of the Tab order', hiddenButtons);

        await page.locator(`#repl .card-input[data-cell-id="${ids[0]}"]`).focus();
        await page.keyboard.press('ArrowDown');
        check('cells: Down moves to the next cell', (await activeCell()) === ids[1], String(await activeCell()));
        await page.keyboard.press('End');
        check('cells: End moves to the last cell', (await activeCell()) === ids[2], String(await activeCell()));
        await page.keyboard.press('Home');
        check('cells: Home moves to the first cell', (await activeCell()) === ids[0], String(await activeCell()));
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('ArrowUp');
        check('cells: Up moves to the previous cell', (await activeCell()) === ids[0], String(await activeCell()));

        await page.keyboard.press('ArrowDown');
        await page.waitForTimeout(400); // the buttons fade in (0.2 s)
        const visibleButtons = await page.evaluate((id) => {
            const card = document.querySelector(`#repl .card-input[data-cell-id="${id}"]`);
            return ['.cell-edit-btn', '.cell-delete-btn', '.cell-move-up'].map((s) => getComputedStyle(card.querySelector(s)).opacity);
        }, ids[1]);
        check('cells: the focused cell shows its buttons (no hover)', visibleButtons.every((o) => o === '1'), visibleButtons.join());
        const innerStops = await page.evaluate(() => [...document.querySelectorAll('#repl .card-input .card-label button')]
            .filter((b) => b.tabIndex !== -1).length);
        check('cells: no cell\'s buttons are Tab stops (they are in its actions menu)', innerStops === 0, String(innerStops));
        const hint = await page.evaluate(() => {
            const h = document.getElementById('sci-actions-hint');
            return h && h.classList.contains('visible') ? h.textContent : null;
        });
        check('cells: the focused cell shows "Actions: Shift+F10"', hint === 'Actions: Shift+F10', String(hint));
        const keyshortcuts = await page.evaluate(() => document.activeElement.getAttribute('aria-keyshortcuts'));
        check('cells: screen readers are told the shortcut (aria-keyshortcuts)', keyshortcuts === 'Shift+F10', String(keyshortcuts));
        await page.keyboard.press('Shift+F10');
        let menu = await menuState();
        check('cells: Shift+F10 opens the cell\'s actions menu, focus in it',
            !!menu && menu.role === 'menu' && menu.focusIn
            && ['Edit & re-run', 'Move up', 'Move down', 'Delete cell'].every((l) => menu.items.includes(l)), JSON.stringify(menu));
        await page.keyboard.press('Escape');
        check('cells: Escape closes the menu and focus returns to the cell',
            !(await menuState()) && (await activeCell()) === ids[1], String(await activeCell()));
        await page.keyboard.press('Shift+F10');
        await menuChoose('Move down');
        const order = () => page.evaluate(() => window._cells.map((c) => String(c.id)));
        check('cells: Move down from the menu moves the cell; focus stays on it',
            JSON.stringify(await order()) === JSON.stringify([ids[0], ids[2], ids[1]]) && (await activeCell()) === ids[1],
            `${JSON.stringify(await order())} ${await activeCell()}`);
        await page.keyboard.press('ContextMenu');
        menu = await menuState();
        check('cells: the Menu key opens the same menu', !!menu && menu.items.includes('Move up'), JSON.stringify(menu));
        await menuChoose('Move up');
        check('cells: Move up from the menu moves it back',
            JSON.stringify(await order()) === JSON.stringify(ids) && (await activeCell()) === ids[1],
            `${JSON.stringify(await order())} ${await activeCell()}`);

        await page.locator(`#repl .card-input[data-cell-id="${ids[1]}"]`).focus();
        await page.keyboard.press('Enter');
        const editor = page.locator(`#repl .card-input[data-cell-id="${ids[1]}"] .cell-editor`);
        await editor.waitFor({ timeout: 5000 });
        check('cells: Enter on a cell opens its editor with focus in it',
            await editor.evaluate((el) => el === document.activeElement));
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('ArrowDown');
        check('cells: arrows inside the editor stay in the editor',
            await editor.evaluate((el) => el === document.activeElement));
        await page.keyboard.press('Escape');
        await frame();
        check('cells: Escape cancels and focus returns to the cell', (await activeCell()) === ids[1], String(await activeCell()));

        await page.keyboard.press('Shift+F10');
        await menuChoose('Delete cell');
        await page.waitForFunction((id) => !window._cells.some((c) => String(c.id) === id), ids[1], { timeout: 5000 });
        await frame();
        check('cells: deleting the focused cell moves focus to the next cell', (await activeCell()) === ids[2], String(await activeCell()));
        const stopsAfter = await page.evaluate(() => [...document.querySelectorAll('#repl .card-input')]
            .filter((c) => c.tabIndex === 0).length);
        check('cells: still one Tab stop after a delete', stopsAfter === 1, String(stopsAfter));

        // --- Menu ---
        await page.focus('#menu-btn');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.getElementById('menu-modal').contains(document.activeElement), null, { timeout: 2000 });
        const menuIds = await page.evaluate(() => [...document.querySelectorAll('#menu-modal .menu-grid button')]
            .filter((b) => b.getClientRects().length && !b.disabled).map((b) => b.id));
        await page.focus(`#${menuIds[0]}`);
        await page.keyboard.press('ArrowDown');
        check('menu: Down moves to the next item', (await page.evaluate(() => document.activeElement.id)) === menuIds[1]);
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('ArrowUp');
        check('menu: Up from the first item wraps to the last',
            (await page.evaluate(() => document.activeElement.id)) === menuIds[menuIds.length - 1]);
        await page.keyboard.press('Home');
        check('menu: Home moves to the first item', (await page.evaluate(() => document.activeElement.id)) === menuIds[0]);

        // --- Notebooks: sidebar ---
        await page.focus('#btn-new-notebook');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.querySelectorAll('#sidebar-notebook-list .sidebar-notebook-item').length >= 2, null, { timeout: 10_000 });
        await frame();
        const sidebar = () => page.evaluate(() => [...document.querySelectorAll('#sidebar-notebook-list .sidebar-notebook-item')]
            .map((el) => ({ id: el.dataset.notebookId, tab: el.tabIndex, active: el.classList.contains('active'), focused: el === document.activeElement })));
        let items = await sidebar();
        check('notebooks: the sidebar list is one Tab stop, on the active notebook',
            items.filter((i) => i.tab === 0).length === 1 && items.find((i) => i.tab === 0).active, JSON.stringify(items));
        const activeIdx = items.findIndex((i) => i.active);
        await page.focus(`#sidebar-notebook-list .sidebar-notebook-item[data-notebook-id="${items[activeIdx].id}"]`);
        const otherKey = activeIdx === 0 ? 'ArrowDown' : 'ArrowUp';
        const otherIdx = activeIdx === 0 ? 1 : activeIdx - 1;
        await page.keyboard.press(otherKey);
        items = await sidebar();
        check('notebooks: an arrow moves focus to the next notebook', items[otherIdx].focused, JSON.stringify(items));
        await page.keyboard.press('Enter');
        await page.waitForFunction((id) => document.querySelector(`#sidebar-notebook-list .sidebar-notebook-item.active[data-notebook-id="${id}"]`),
            items[otherIdx].id, { timeout: 10_000 });
        await page.waitForFunction(() => document.activeElement?.classList.contains('sidebar-notebook-item'), null, { timeout: 5000 })
            .catch(() => {});
        items = await sidebar();
        const focusNow = await page.evaluate(() => { const a = document.activeElement; return a ? `${a.tagName}#${a.id}.${a.className}` : null; });
        check('notebooks: Enter switches notebook and focus stays on it',
            items.find((i) => i.focused)?.active === true && items.find((i) => i.focused)?.id === items[otherIdx].id, JSON.stringify({ items, focusNow }));

        await page.keyboard.press('End');
        const onAdd = await page.evaluate(() => document.activeElement?.classList.contains('sidebar-add-btn'));
        check('notebooks: + New notebook is the last item of the list (End), not its own Tab stop', onAdd);
        const addHint = await page.evaluate(() => ({
            hint: document.getElementById('sci-actions-hint')?.classList.contains('visible') || false,
            keys: document.activeElement.getAttribute('aria-keyshortcuts'),
        }));
        check('notebooks: + New notebook does not advertise an actions menu', !addHint.hint && !addHint.keys, JSON.stringify(addHint));
        await page.keyboard.press('Home');
        await page.keyboard.press('Shift+F10');
        menu = await menuState();
        check('notebooks: Shift+F10 opens Open / Rename / Close',
            !!menu && ['Open notebook', 'Rename notebook', 'Close notebook'].every((l) => menu.items.includes(l)), JSON.stringify(menu));
        await page.keyboard.press('Escape');
        check('notebooks: Escape returns to the notebook',
            await page.evaluate(() => document.activeElement?.classList.contains('sidebar-notebook-item')));
        const closeStops = await page.evaluate(() => [...document.querySelectorAll('.sidebar-nb-close')].filter((b) => b.tabIndex !== -1).length);
        check('notebooks: the close buttons are not Tab stops', closeStops === 0, String(closeStops));

        // --- Notebooks: tabs ---
        await page.evaluate(() => window.notebookManager.setUIMode('tabs'));
        await frame();
        const tabs = () => page.evaluate(() => [...document.querySelectorAll('#notebook-selector-container .notebook-tab:not(.notebook-tab-add)')]
            .map((el) => ({ id: el.dataset.notebookId, tab: el.tabIndex, active: el.classList.contains('active'), focused: el === document.activeElement })));
        let t = await tabs();
        check('notebooks (tabs): one Tab stop, on the active tab',
            t.filter((i) => i.tab === 0).length === 1 && t.find((i) => i.tab === 0).active, JSON.stringify(t));
        const ta = t.findIndex((i) => i.active);
        await page.focus(`#notebook-selector-container .notebook-tab[data-notebook-id="${t[ta].id}"]`);
        await page.keyboard.press(ta === 0 ? 'ArrowRight' : 'ArrowLeft');
        t = await tabs();
        check('notebooks (tabs): Left/Right move between tabs', t[ta === 0 ? 1 : ta - 1].focused, JSON.stringify(t));
        await page.keyboard.press('End');
        const addTabFocused = await page.evaluate(() => {
            const el = document.activeElement;
            return !!el && el.classList.contains('notebook-tab-add') && el.getAttribute('role') === 'button';
        });
        check('notebooks (tabs): the + tab is the last tab (End), a keyboard button', addTabFocused);
        await page.evaluate(() => window.notebookManager.setUIMode('auto'));

        // --- Cells in notebook 2 (switched to by keyboard), and after reload ---
        // Each notebook has its own cell container: the arrows must work in
        // whichever one is shown, not only the first.
        const shownCells = () => page.evaluate(() => [...document.querySelectorAll('#repl-wrapper .card-input')]
            .filter((c) => c.getClientRects().length).map((c) => c.dataset.cellId));
        const focusedCell = () => page.evaluate(() => {
            const a = document.activeElement;
            if (!a || !a.classList.contains('card-input')) return null;
            return { id: a.dataset.cellId, shown: a.getClientRects().length > 0, nb: a.closest('#repl-wrapper > *')?.id };
        });
        const activeNb = () => page.evaluate(() => window.notebookManager.getActiveNotebook().id);
        const nbIds = await page.evaluate(() => window.notebookManager.getNotebooks().map((n) => n.id));
        const nb2 = nbIds[1];
        console.log('  … notebook 2: adding cells');
        await page.evaluate((id) => window.notebookManager.switchTo(id), nb2);
        await page.waitForFunction(() => document.getElementById('status-badge')?.className === 'ready', null, { timeout: 60_000 });
        for (const code of ['x = 10', 'y = 20']) {
            await page.waitForFunction(() => document.getElementById('status-badge')?.className === 'ready', null, { timeout: TIMEOUT });
            await page.locator('#code-input').fill(code);
            await page.locator('#code-input').focus();
            await page.keyboard.press('Shift+Enter');
            await page.waitForFunction((c) => (window._cells || []).some((x) => x.code === c), code, { timeout: 60_000 })
                .catch(async (e) => {
                    console.log('  … state:', JSON.stringify(await page.evaluate(() => ({
                        cells: (window._cells || []).map((c) => c.code), value: document.getElementById('code-input').value,
                        active: document.activeElement?.id || document.activeElement?.className, status: document.getElementById('status-badge')?.className,
                        type: document.getElementById('cell-type-toggle')?.textContent, run: document.getElementById('run-btn')?.disabled,
                    }))));
                    throw e;
                });
        }
        await page.waitForFunction(() => document.getElementById('status-badge')?.className === 'ready', null, { timeout: TIMEOUT });
        await page.evaluate((id) => window.notebookManager.switchTo(id), nbIds[0]);
        await frame();

        // Sidebar: focus the active notebook, arrow to the target, Enter.
        const switchByKeyboard = async (targetId) => {
            await page.waitForFunction(() => document.querySelector('#sidebar-notebook-list .sidebar-notebook-item.active'), null, { timeout: 10_000 });
            const order = await page.evaluate(() => [...document.querySelectorAll('#sidebar-notebook-list .sidebar-notebook-item')]
                .map((el) => ({ id: el.dataset.notebookId, active: el.classList.contains('active') })));
            const from = order.findIndex((o) => o.active), to = order.findIndex((o) => o.id === targetId);
            await page.focus('#sidebar-notebook-list .sidebar-notebook-item.active');
            for (let i = from; i !== to; i += (to > from ? 1 : -1)) await page.keyboard.press(to > from ? 'ArrowDown' : 'ArrowUp');
            await page.keyboard.press('Enter');
            await page.waitForFunction((id) => window.notebookManager.getActiveNotebook().id === id, targetId, { timeout: 10_000 });
            await frame();
        };
        // From the focused notebook item, Tab until a cell has focus.
        const tabToCell = async () => {
            for (let i = 0; i < 20; i++) {
                await page.keyboard.press('Tab');
                if (await focusedCell()) return focusedCell();
            }
            return null;
        };
        const cellPath = async (label) => {
            const shown = await shownCells();
            const first = await tabToCell();
            check(`${label}: Tab from the notebook list reaches this notebook's first cell`,
                first && first.shown && first.id === shown[0], JSON.stringify({ first, shown }));
            await page.keyboard.press('ArrowDown');
            const second = await focusedCell();
            check(`${label}: Down moves to the next cell`, second && second.shown && second.id === shown[1], JSON.stringify(second));
            await page.keyboard.press('Enter');
            const editing = await page.waitForFunction(() => document.activeElement?.classList.contains('cell-editor')
                && document.activeElement.getClientRects().length > 0, null, { timeout: 5000 }).then(() => true, () => false);
            check(`${label}: Enter edits that cell`, editing);
            await page.keyboard.press('Escape');
            await frame();
            const back = await focusedCell();
            check(`${label}: Escape returns focus to the cell`, back && back.id === shown[1] && back.shown, JSON.stringify(back));
        };

        await switchByKeyboard(nb2);
        check('notebook 2: switched by keyboard', (await activeNb()) === nb2);
        await cellPath('notebook 2');

        await page.reload({ waitUntil: 'domcontentloaded', timeout: TIMEOUT });
        await page.waitForFunction(() => window.__SCIREPL_APP_READY === true, null, { timeout: TIMEOUT });
        await page.waitForFunction(() => document.getElementById('status-badge')?.className === 'ready', null, { timeout: TIMEOUT });
        await page.waitForFunction(() => (window._cells || []).length >= 2, null, { timeout: TIMEOUT });
        await frame();
        check('notebook 2 after reload: still the active notebook', (await activeNb()) === nb2, await activeNb());
        await page.focus('#sidebar-notebook-list .sidebar-notebook-item.active');
        await cellPath('notebook 2 after reload');

        // Notebook 1 was hidden when the page loaded: its cells too.
        await switchByKeyboard(nbIds[0]);
        await cellPath('notebook 1 after reload');

        // Shift+F10 -> Open notebook: the list re-renders once the notebook
        // has loaded; focus must follow to the opened notebook, not drop.
        const openByMenu = async (layout, itemSel, targetId) => {
            await page.focus(`${itemSel}.active`);
            await page.keyboard.press('End');
            for (let i = 0; i < 10; i++) {
                if (await page.evaluate((id) => document.activeElement?.dataset.notebookId === id, targetId)) break;
                await page.keyboard.press(layout === 'tabs' ? 'ArrowLeft' : 'ArrowUp');
            }
            await page.keyboard.press('Shift+F10');
            await menuChoose('Open notebook');
            await page.waitForFunction((id) => window.notebookManager.getActiveNotebook().id === id, targetId, { timeout: 10_000 });
            const landed = await page.waitForFunction((sel) => {
                const a = document.activeElement;
                return a && a.isConnected && a.matches(sel + '.active') ? a.dataset.notebookId : false;
            }, itemSel, { timeout: 5000 }).then((h) => h.jsonValue(), () => page.evaluate(() => {
                const a = document.activeElement;
                return { lost: true, tag: a?.tagName, id: a?.id, cls: a?.className };
            }));
            check(`notebooks (${layout}): Shift+F10 > Open notebook keeps focus on the opened notebook`,
                landed === targetId, JSON.stringify(landed));
            await page.keyboard.press('Tab');
            const cell = await focusedCell();
            check(`notebooks (${layout}): then Tab reaches the opened notebook's cells`, !!cell && cell.shown, JSON.stringify(cell));
        };
        await openByMenu('sidebar', '#sidebar-notebook-list .sidebar-notebook-item', nb2);
        await page.evaluate(() => window.notebookManager.setUIMode('tabs'));
        await frame();
        await openByMenu('tabs', '#notebook-selector-container .notebook-tab', nbIds[0]);
        await page.evaluate(() => window.notebookManager.setUIMode('auto'));
        await frame();

        // --- Sections: one Tab per section (in "Tab moves focus" mode) ---
        const where = () => page.evaluate(() => {
            const a = document.activeElement;
            if (!a || a === document.body) return 'body';
            if (a.closest('#notebook-sidebar, #notebook-selector-container')) return 'notebooks';
            if (a.closest('#math-palette')) return 'palette';
            if (a.closest('#repl-wrapper')) {
                if (!a.classList.contains('card-input')) return `cells:${a.tagName}`;
                return a.getClientRects().length ? 'cells' : 'cells(hidden)';
            }
            if (a.id === 'code-input') return 'composer';
            if (a.closest('#app-header .header-right')) return 'header';
            return `${a.tagName}#${a.id}.${a.className}`;
        });
        const focusNotebooks = () => page.evaluate(() => {
            const shown = (el) => !!el && el.getClientRects().length > 0;
            const el = [document.querySelector('#sidebar-notebook-list .sidebar-notebook-item.active'),
                document.getElementById('notebook-dropdown'),
                document.querySelector('#notebook-selector-container .notebook-tab.active')].find(shown);
            el.focus();
            return el.className || el.id;
        });
        const walk = async (key, n) => {
            const seen = [];
            for (let i = 0; i < n; i++) { await page.keyboard.press(key); seen.push(await where()); }
            return seen.join(' → ');
        };
        // Ctrl+M in the composer: Tab moves focus instead of indenting.
        await page.locator('#code-input').fill('');
        await page.locator('#code-input').focus();
        await page.keyboard.press('Control+m');
        for (const mode of ['sidebar', 'tabs', 'dropdown']) {
            await page.evaluate((m) => window.notebookManager.setUIMode(m), mode);
            await frame();
            await focusNotebooks();
            const w = await walk('Tab', 3);
            check(`sections (${mode}): from the notebooks, Tab ×3 reaches the header`, w === 'cells → composer → header', w);
            const fwd = await walk('Tab', 1);
            check(`sections (${mode}): Tab from the header wraps to the notebooks`, fwd === 'notebooks', fwd);
            const back = await walk('Shift+Tab', 4);
            check(`sections (${mode}): Shift+Tab walks back`, back === 'header → composer → cells → notebooks', back);
            if (mode === 'dropdown') continue;
            // Switch notebook by keyboard, then walk again: the new notebook's
            // cells are the cells stop.
            const before = await activeNb();
            await focusNotebooks();
            const step = await page.evaluate(() => {
                const items = [...document.querySelectorAll('#sidebar-notebook-list .sidebar-notebook-item, #notebook-selector-container .notebook-tab:not(.notebook-tab-add)')]
                    .filter((el) => el.getClientRects().length);
                return items.findIndex((el) => el.classList.contains('active')) === 0 ? 1 : -1;
            });
            await page.keyboard.press(mode === 'sidebar' ? (step > 0 ? 'ArrowDown' : 'ArrowUp') : (step > 0 ? 'ArrowRight' : 'ArrowLeft'));
            await page.keyboard.press('Enter');
            await page.waitForFunction((id) => window.notebookManager.getActiveNotebook().id !== id, before, { timeout: 10_000 });
            await frame();
            const w2 = await walk('Tab', 3);
            check(`sections (${mode}): after switching notebook by keyboard, Tab ×3 still reaches the header via its cells`,
                w2 === 'cells → composer → header' && (await activeNb()) !== before, `${w2} (${before} → ${await activeNb()})`);
        }
        await page.evaluate(() => window.notebookManager.setUIMode('auto'));
        await frame();

        // Math Mode adds the palette as one more section (Python has one).
        const langBefore = await page.evaluate(() => document.getElementById('lang-selector').value);
        await page.evaluate(() => {
            const sel = document.getElementById('lang-selector');
            sel.value = 'python';
            sel.dispatchEvent(new Event('change', { bubbles: true }));
        });
        // (Its header button is hidden by default: open the palette directly.)
        await page.evaluate(() => window.mathMode.setOpen(true));
        await page.waitForFunction(() => window.SciRoving.visible(document.getElementById('math-palette')), null, { timeout: 5000 });
        await focusNotebooks();
        const withPalette = await walk('Tab', 4);
        check('sections (Math Mode): the palette is one stop', withPalette === 'cells → palette → composer → header', withPalette);
        await page.keyboard.press('Shift+Tab'); // composer
        await page.keyboard.press('Shift+Tab'); // palette
        await page.keyboard.press('ArrowRight');
        const paletteArrow = await page.evaluate(() => {
            const b = [...document.querySelectorAll('#math-palette button')].filter((x) => x.getClientRects().length);
            return b.indexOf(document.activeElement);
        });
        check('sections (Math Mode): arrows move within the palette', paletteArrow >= 1, String(paletteArrow));
        await page.evaluate(() => window.mathMode.setOpen(false));
        await frame();
        await page.evaluate((l) => {
            const sel = document.getElementById('lang-selector');
            sel.value = l;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
        }, langBefore);

        // Header: one stop; Left/Right between its buttons.
        await focusNotebooks();
        await walk('Tab', 3);
        const h0 = await page.evaluate(() => document.activeElement.id);
        await page.keyboard.press('ArrowRight');
        const h1 = await page.evaluate(() => document.activeElement.id);
        check('header: Right moves to the next button', h0 !== h1 && (await where()) === 'header', `${h0} → ${h1}`);
        const headerStops = await page.evaluate(() => [...document.querySelectorAll('#app-header .header-right button')]
            .filter((b) => b.getClientRects().length && b.tabIndex === 0).length);
        check('header: one Tab stop', headerStops === 1, String(headerStops));
        check('header: a toolbar for screen readers',
            await page.evaluate(() => document.querySelector('#app-header .header-right').getAttribute('role') === 'toolbar'));

        // Back to Tab indenting: Esc then Tab leaves with the draft kept.
        await page.locator('#code-input').focus();
        await page.keyboard.press('Control+m');
        await page.keyboard.type('z');
        await page.keyboard.press('Tab');
        const indented = await page.locator('#code-input').inputValue();
        check('composer: Tab indents by default', indented === 'z    ' && (await where()) === 'composer', JSON.stringify(indented));
        await page.keyboard.press('Escape');
        await page.keyboard.press('Tab');
        check('composer: Esc, Tab moves to the next section and keeps the draft',
            (await where()) === 'header' && (await page.locator('#code-input').inputValue()) === 'z    ', await where());

        // The composer's other controls are in its actions menu.
        await page.locator('#code-input').focus();
        await page.keyboard.press('Shift+F10');
        menu = await menuState();
        check('composer: Shift+F10 lists Run, cell type and the languages (current one checked)',
            !!menu && menu.items.some((l) => /Run/.test(l)) && menu.items.some((l) => /Toggle cell type/.test(l))
            && menu.checked.length === 1, JSON.stringify(menu));
        const typeBefore = await page.locator('#cell-type-toggle').textContent();
        await menuChoose(menu.items.find((l) => /Toggle cell type/.test(l)));
        const typeAfter = await page.locator('#cell-type-toggle').textContent();
        check('composer: choosing the cell type toggles it; focus back in the composer',
            typeBefore !== typeAfter && (await where()) === 'composer', `${typeBefore} → ${typeAfter}`);
        await page.keyboard.press('Shift+F10');
        await menuChoose((await menuState()).items.find((l) => /Toggle cell type/.test(l)));
        await page.locator('#code-input').fill('');

        // Within one cell, Tab moves through its output's links, then leaves.
        await page.locator('#code-input').focus();
        await page.keyboard.press('Control+m'); // Tab moves focus
        await page.locator('#cell-type-toggle').click();
        await page.waitForFunction(() => document.getElementById('cell-type-toggle').textContent.trim() !== 'Code', null, { timeout: 5000 });
        await page.waitForFunction(() => document.getElementById('status-badge')?.className === 'ready', null, { timeout: TIMEOUT });
        await page.locator('#code-input').fill('See [the link](https://example.com/) here.');
        await page.locator('#code-input').focus();
        await page.keyboard.press('Shift+Enter');
        await page.waitForFunction(() => [...document.querySelectorAll('#repl-wrapper .card-output a[href="https://example.com/"]')]
            .some((a) => a.getClientRects().length), null, { timeout: 30_000 });
        await page.locator('#cell-type-toggle').click();
        const mdId = await page.evaluate(() => {
            const a = [...document.querySelectorAll('#repl-wrapper .card-output a[href="https://example.com/"]')].find((x) => x.getClientRects().length);
            return a.closest('.card-output').dataset.cellId;
        });
        await page.evaluate((id) => [...document.querySelectorAll(`#repl-wrapper .card-input[data-cell-id="${id}"]`)]
            .find((c) => c.getClientRects().length).focus(), mdId);
        // Tab: the link; Shift+Tab: back to the cell; Tab, Tab: the link, then
        // the composer; Shift+Tab from there lands on the cell (the section's stop).
        const linkPath = [await walk('Tab', 1), await walk('Shift+Tab', 1), await walk('Tab', 2), await walk('Shift+Tab', 2)].join(' | ');
        check('cells: Tab from a cell visits its output\'s link, then the next section; Shift+Tab back',
            linkPath === 'cells:A | cells | cells:A → composer | cells → notebooks', linkPath);

        // An open editor: Tab visits its own controls (Run, Cancel…), never
        // the cell's ▲ ▼ ✎ ✕, then the next section.
        await page.evaluate((id) => [...document.querySelectorAll('#repl-wrapper .card-input')]
            .find((c) => c.getClientRects().length && c.dataset.cellId !== id).focus(), mdId);
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.activeElement?.classList.contains('cell-editor'), null, { timeout: 5000 });
        const editorStops = [];
        for (let i = 0; i < 12; i++) {
            await page.keyboard.press('Tab');
            const stop = await page.evaluate(() => {
                const a = document.activeElement;
                if (a.closest('.card-label')) return `label:${a.className}`;
                if (a.closest('.cell-edit-actions')) return a.className.split(' ')[0];
                return null;
            });
            if (!stop) break;
            editorStops.push(stop);
        }
        check('cells: in an open editor Tab visits Run and Cancel, not ▲ ▼ ✎ ✕, then leaves',
            editorStops.includes('cell-run-btn') && editorStops.includes('cell-cancel-btn')
            && !editorStops.some((x) => x.startsWith('label:')) && (await where()) === 'composer',
            `${editorStops.join(', ')} → ${await where()}`);
        await page.keyboard.press('Control+m'); // back to Tab indenting
        await page.evaluate(() => document.querySelector('#repl-wrapper .cell-cancel-btn')?.click());
        await frame();

        // Every control on the page can be reached: a section's stop or
        // arrows, a cell's own Tab scope, or an actions menu.
        const unreached = await page.evaluate(() => {
            const sel = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), '
                + 'summary, iframe, audio[controls], video[controls], [contenteditable]:not([contenteditable="false"]), [tabindex]';
            const shown = (el) => el.getClientRects().length > 0;
            const covered = (el) => el.closest('.modal, #search-bar, #loading-overlay')
                || el.closest('#app-header .header-right, #math-palette, #notebook-sidebar, #notebook-selector-container')
                || el.closest('.card-output')
                || el.matches('.card-input, .card-label button, #code-input, #run-btn, #cell-type-toggle, #lang-selector');
            return [...document.querySelectorAll(sel)].filter(shown).filter((el) => !covered(el))
                .map((el) => `${el.tagName}#${el.id}.${el.className}`);
        });
        check('reachability: every control is in a section, a cell or an actions menu', unreached.length === 0, JSON.stringify(unreached));

        // --- The Tab notice ---
        // A fresh focus: the notice shows on the first indent after focus.
        await page.evaluate(() => document.activeElement?.blur());
        await page.locator('#code-input').fill('');
        await page.locator('#code-input').click();
        await page.keyboard.press('Tab');
        await page.waitForTimeout(4000);
        const notice = await page.evaluate(() => {
            const el = document.getElementById('keyboard-focus-status');
            const bar = document.getElementById('input-bar').getBoundingClientRect();
            const r = el.getBoundingClientRect();
            return { visible: el.classList.contains('visible'), clear: r.bottom <= bar.top, text: el.textContent };
        });
        check('notice: still showing after 4 seconds', notice.visible, JSON.stringify(notice));
        check('notice: sits above the input bar, not over the text', notice.clear, JSON.stringify(notice));

        await ctx.close();
    } catch (e) {
        check('test ran to completion', false, `${e.message.split('\n')[0]} ${e.stack.split('\n').find((l) => l.includes('test_keyboard_arrows')) || ''}`);
        try {
            const pages = browser.contexts().flatMap((c) => c.pages());
            if (pages[0]) console.log('  … state:', JSON.stringify(await pages[0].evaluate(() => ({
                cells: (window._cells || []).map((c) => c.code), value: document.getElementById('code-input')?.value,
                active: document.activeElement?.id || document.activeElement?.className, status: document.getElementById('status-badge')?.className,
                modals: [...document.querySelectorAll('.modal:not(.hidden)')].map((m) => m.id), menu: !!document.querySelector('.sci-actions-menu'),
            }))));
        } catch { /* page gone */ }
    } finally {
        await browser.close();
    }
    console.log(`\n${allPassed ? 'All' : 'NOT all'} ${count} keyboard-arrow checks passed.`);
    process.exit(allPassed ? 0 : 1);
})();
