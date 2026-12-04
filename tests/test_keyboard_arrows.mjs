// Playwright test: arrow keys within groups of controls, and keyboard focus
// that can be seen (Windows pilot run 10).
//
//   - Cells: one Tab stop; Up/Down/Home/End move between cells; the focused
//     cell shows its buttons; Enter edits; arrows inside the editor stay in
//     the editor; leaving the editor returns focus to the cell; deleting the
//     focused cell leaves focus on a neighbour.
//   - Notebooks (sidebar and tabs): reachable by keyboard; arrows move;
//     Enter switches and focus follows the new active notebook.
//   - Menu: Up/Down between its buttons (Tab still works).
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

        // --- Cells ---
        for (const code of ['a = 1', 'b = 2', 'c = 3']) {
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
        await page.keyboard.press('Tab');
        const tabbedInto = await page.evaluate(() => {
            const a = document.activeElement;
            return { tag: a.tagName, cell: a.closest('.card-input')?.dataset.cellId };
        });
        check('cells: Tab from a cell goes into that cell\'s own buttons',
            tabbedInto.tag === 'BUTTON' && tabbedInto.cell === ids[1], JSON.stringify(tabbedInto));
        await page.keyboard.press('Shift+Tab');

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

        await page.keyboard.press('Tab'); // ▲ of this cell
        let onDelete = false;
        for (let i = 0; i < 6 && !onDelete; i++) {
            onDelete = await page.evaluate(() => document.activeElement.classList.contains('cell-delete-btn'));
            if (!onDelete) await page.keyboard.press('Tab');
        }
        await page.keyboard.press('Enter');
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
        check('notebooks: Enter switches notebook and focus stays on it',
            items.find((i) => i.focused)?.active === true && items.find((i) => i.focused)?.id === items[otherIdx].id, JSON.stringify(items));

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
        const addTabFocusable = await page.evaluate(() => {
            const el = document.querySelector('.notebook-tab-add');
            return el && el.tabIndex === 0 && el.getAttribute('role') === 'button';
        });
        check('notebooks (tabs): the + tab is a keyboard button', addTabFocusable);
        await page.evaluate(() => window.notebookManager.setUIMode('auto'));

        // --- The Tab notice ---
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
        check('test ran to completion', false, e.message);
    } finally {
        await browser.close();
    }
    console.log(`\n${allPassed ? 'All' : 'NOT all'} ${count} keyboard-arrow checks passed.`);
    process.exit(allPassed ? 0 : 1);
})();
