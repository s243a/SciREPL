// Playwright test: keyboard users can leave the code editors and reach the
// header (Windows pilot run 4 found Tab trapped in the composer).
//
// Real key presses only; every check reads document.activeElement. The draft
// in an editor must survive leaving it: not changed, not run, not discarded.
// The existing-cell editor keeps Escape = cancel.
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
        await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: TIMEOUT });
        await page.waitForFunction(() => window.__SCIREPL_APP_READY === true, null, { timeout: TIMEOUT });
        await page.waitForFunction(() => document.getElementById('status-badge')?.className === 'ready', null, { timeout: TIMEOUT });

        const active = () => page.evaluate(() => {
            const a = document.activeElement;
            return a ? (a.id || a.className || a.tagName) : null;
        });
        const value = () => page.$eval('#code-input', (el) => el.value);
        const composer = page.locator('#code-input');

        // --- New-cell composer ---
        await composer.click();
        await page.keyboard.type('x');
        await page.keyboard.press('Tab');
        check('composer: Tab indents and keeps focus',
            (await value()) === 'x    ' && (await active()) === 'code-input', JSON.stringify(await value()));
        const notice = () => page.$eval('#keyboard-focus-status', (el) => el.textContent).catch(() => '');
        const composerHint = await notice();
        check('composer: the first indent names the way out (Esc, then Tab; Ctrl+M)',
            /Esc/.test(composerHint) && /Ctrl\+M/.test(composerHint), composerHint);
        check('composer: the way out is in its screen-reader description',
            /Ctrl\+M/.test(await composer.getAttribute('aria-description') || ''));

        await page.keyboard.press('Escape');
        await page.keyboard.press('Tab');
        check('composer: Escape then Tab leaves without changing the draft',
            (await active()) !== 'code-input' && (await value()) === 'x    ', `${await active()} ${JSON.stringify(await value())}`);

        await composer.focus();
        await page.keyboard.press('Escape');
        await page.keyboard.type('y');
        await page.keyboard.press('Tab');
        check('composer: a key after Escape disarms it (Tab indents again)',
            (await active()) === 'code-input' && (await value()) === 'x    y    ', JSON.stringify(await value()));

        await page.keyboard.press('Escape');
        await page.keyboard.press('Shift+Tab');
        check('composer: Escape then Shift+Tab leaves backwards',
            (await active()) !== 'code-input' && (await value()) === 'x    y    ', String(await active()));

        await composer.focus();
        await page.keyboard.press('Control+m');
        await page.keyboard.press('Tab');
        const toggled = await notice();
        check('composer: Ctrl+M makes Tab move focus, with a notice',
            (await active()) !== 'code-input' && (await value()) === 'x    y    ' && /Tab/.test(toggled) && toggled !== composerHint, toggled);
        await composer.focus();
        await page.keyboard.press('Control+m');
        await page.keyboard.press('Tab');
        check('composer: Ctrl+M again restores indenting',
            (await active()) === 'code-input' && (await value()) === 'x    y        ', JSON.stringify(await value()));

        // Holding Ctrl+M auto-repeats keydown (repeat: true): one toggle only.
        const draft = await value();
        await page.keyboard.down('Control');
        await page.keyboard.down('m');
        // One auto-repeat: an even number of toggles would land back on
        // indenting, which is the bug (an odd number would hide it).
        await page.keyboard.down('m');   // auto-repeat
        await page.keyboard.up('m');
        await page.keyboard.up('Control');
        const described = await composer.getAttribute('aria-description') || '';
        await page.keyboard.press('Tab');
        check('composer: a held (auto-repeating) Ctrl+M toggles once; Tab then leaves, text unchanged',
            (await active()) !== 'code-input' && (await value()) === draft, `${await active()} ${JSON.stringify(await value())}`);
        check('composer: the screen-reader description follows the mode (Tab moves focus)',
            /moves focus/.test(described) && !/^Tab indents/.test(described), described);
        await composer.focus();
        await page.keyboard.press('Control+m');
        check('composer: the description returns to "Tab indents" after Ctrl+M again',
            /^Tab indents/.test(await composer.getAttribute('aria-description') || ''),
            await composer.getAttribute('aria-description'));

        // --- Keyboard-only: composer → header ☰ → Settings → Escape ---
        // Esc, Tab: the next section is the header buttons; arrows reach ☰.
        await page.keyboard.press('Escape');
        await page.keyboard.press('Tab');
        let reached = (await active()) === 'menu-btn';
        for (let i = 0; i < 8 && !reached; i++) {
            await page.keyboard.press('ArrowRight');
            reached = (await active()) === 'menu-btn';
        }
        check('keyboard alone reaches the header menu button from the composer', reached, String(await active()));
        await page.keyboard.press('Enter');
        const menuOpen = await page.waitForFunction(() => {
            const m = document.getElementById('menu-modal');
            return !m.classList.contains('hidden') && m.contains(document.activeElement);
        }, null, { timeout: 2000 }).then(() => true, () => false);
        check('Enter opens the menu and focus moves into it', menuOpen, String(await active()));

        let onSettings = false;
        for (let i = 0; i < 60 && !onSettings; i++) {
            await page.keyboard.press('Tab');
            onSettings = (await active()) === 'btn-settings';
        }
        check('Tab reaches Settings in the menu', onSettings, String(await active()));
        await page.keyboard.press('Enter');
        const settingsOpen = await page.waitForFunction(() => {
            const m = document.getElementById('settings-modal');
            return !m.classList.contains('hidden') && m.contains(document.activeElement);
        }, null, { timeout: 2000 }).then(() => true, () => false);
        check('Enter opens Settings and focus moves into it', settingsOpen, String(await active()));
        await page.keyboard.press('Escape');
        const settingsClosed = await page.evaluate(() => document.getElementById('settings-modal').classList.contains('hidden')
            && document.getElementById('menu-modal').classList.contains('hidden'));
        check('Escape closes Settings and returns focus to the header menu button',
            settingsClosed && (await active()) === 'menu-btn', String(await active()));

        await page.keyboard.press('Enter');
        await page.keyboard.press('Escape');
        check('Escape closes the menu and returns focus to the menu button',
            (await page.$eval('#menu-modal', (m) => m.classList.contains('hidden'))) && (await active()) === 'menu-btn',
            String(await active()));

        // --- Dialogs: named, Tab stays inside, both close paths return focus ---
        for (const id of ['menu-modal', 'settings-modal', 'help-modal']) {
            const sem = await page.evaluate((mid) => {
                const m = document.getElementById(mid);
                const label = document.getElementById(m.getAttribute('aria-labelledby') || '');
                return { role: m.getAttribute('role'), modal: m.getAttribute('aria-modal'), name: label ? label.textContent.trim() : '' };
            }, id);
            check(`${id}: a named modal dialog`, sem.role === 'dialog' && sem.modal === 'true' && !!sem.name, JSON.stringify(sem));
        }
        const inModal = (mid) => page.evaluate((m) => document.getElementById(m).contains(document.activeElement), mid);
        const boundaries = async (mid) => {
            const ends = await page.evaluate((m) => {
                const vis = (el) => el.getClientRects().length > 0;
                const items = [...document.getElementById(m).querySelectorAll(
                    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter(vis);
                items[items.length - 1].setAttribute('data-kbd-last', '1');
                items[0].setAttribute('data-kbd-first', '1');
                return items.length;
            }, mid);
            await page.focus(`#${mid} [data-kbd-last]`);
            await page.keyboard.press('Tab');
            const wrapsToFirst = await page.evaluate(() => document.activeElement.hasAttribute('data-kbd-first'));
            await page.keyboard.press('Shift+Tab');
            const wrapsToLast = await page.evaluate(() => document.activeElement.hasAttribute('data-kbd-last'));
            await page.evaluate(() => document.querySelectorAll('[data-kbd-first],[data-kbd-last]')
                .forEach((el) => { el.removeAttribute('data-kbd-first'); el.removeAttribute('data-kbd-last'); }));
            return { ends, wrapsToFirst, wrapsToLast };
        };
        const openFromHeader = async (btn, mid) => {
            await page.focus(`#${btn}`);
            await page.keyboard.press('Enter');
            return page.waitForFunction((m) => document.getElementById(m).contains(document.activeElement), mid,
                { timeout: 2000 }).then(() => true, () => false);
        };

        // Menu: both Tab boundaries; Close by keyboard returns to ☰.
        await openFromHeader('menu-btn', 'menu-modal');
        let b = await boundaries('menu-modal');
        check('menu: Tab from the last control wraps to the first, Shift+Tab back to the last',
            b.wrapsToFirst && b.wrapsToLast && (await inModal('menu-modal')), JSON.stringify(b));
        await page.focus('#menu-modal .modal-close');
        await page.keyboard.press('Enter');
        check('menu: Enter on Close returns focus to ☰',
            (await page.$eval('#menu-modal', (m) => m.classList.contains('hidden'))) && (await active()) === 'menu-btn', String(await active()));

        // Menu → Settings: boundaries; Close by keyboard lands on ☰ (header).
        await openFromHeader('menu-btn', 'menu-modal');
        await page.focus('#btn-settings');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.getElementById('settings-modal').contains(document.activeElement), null, { timeout: 2000 }).catch(() => {});
        b = await boundaries('settings-modal');
        check('settings: Tab and Shift+Tab stay inside at both ends',
            b.wrapsToFirst && b.wrapsToLast && (await inModal('settings-modal')), JSON.stringify(b));
        await page.focus('#settings-modal .modal-close');
        await page.keyboard.press('Enter');
        check('Menu → Settings → Enter on Close returns focus to ☰',
            (await page.$eval('#settings-modal', (m) => m.classList.contains('hidden'))) && (await active()) === 'menu-btn', String(await active()));

        // Help: boundaries; Escape and Close each return to ?.
        await openFromHeader('help-btn', 'help-modal');
        b = await boundaries('help-modal');
        check('help: Tab and Shift+Tab stay inside at both ends',
            b.wrapsToFirst && b.wrapsToLast && (await inModal('help-modal')), JSON.stringify(b));
        await page.keyboard.press('Escape');
        check('help: Escape returns focus to the Help button',
            (await page.$eval('#help-modal', (m) => m.classList.contains('hidden'))) && (await active()) === 'help-btn', String(await active()));
        await openFromHeader('help-btn', 'help-modal');
        await page.focus('#help-modal .modal-close');
        await page.keyboard.press('Enter');
        check('help: Enter on Close returns focus to the Help button',
            (await page.$eval('#help-modal', (m) => m.classList.contains('hidden'))) && (await active()) === 'help-btn', String(await active()));
        check('the composer draft survived the trip', (await value()) === 'x    y        ', JSON.stringify(await value()));

        // --- Existing-cell editor ---
        await composer.fill('1 + 1');
        await composer.focus();
        await page.keyboard.press('Shift+Enter');
        await page.waitForFunction(() => (window._cells || []).some((c) => c.code === '1 + 1'), null, { timeout: TIMEOUT });
        // Snapshot only after the run has finished, so the cell is not still changing.
        await page.waitForFunction(() => document.getElementById('status-badge')?.className === 'ready', null, { timeout: TIMEOUT });
        await page.waitForTimeout(500);
        const cellId = await page.evaluate(() => window._cells.find((c) => c.code === '1 + 1').id);
        const card = page.locator(`[data-cell-id="${cellId}"]`).first();
        const runsBefore = await page.evaluate((id) => JSON.stringify(window._cells.find((c) => c.id === id)), cellId);

        await card.locator('.cell-edit-btn').first().click();
        const editor = card.locator('textarea').first();
        await editor.waitFor({ timeout: 10_000 });
        await editor.focus();
        await page.keyboard.press('End');
        await page.keyboard.type(' + 2');
        await page.keyboard.press('Tab');
        check('cell editor: Tab indents',
            (await editor.inputValue()) === '1 + 1 + 2    ', JSON.stringify(await editor.inputValue()));
        const cellHint = await notice();
        check('cell editor: the first indent names Ctrl+M (Escape would cancel here)',
            /Ctrl\+M/.test(cellHint) && !/Esc/.test(cellHint), cellHint);
        await page.keyboard.press('Control+m');
        await page.keyboard.press('Tab');
        const editing = await card.evaluate((el) => el.classList.contains('editing') || !!el.querySelector('.editing'));
        const cellAfter = await page.evaluate((id) => JSON.stringify(window._cells.find((c) => c.id === id)), cellId);
        check('cell editor: Ctrl+M then Tab leaves; the draft is kept, not run or saved',
            (await active()) !== 'TEXTAREA' && !(await editor.evaluate((el) => el === document.activeElement))
            && editing && (await editor.inputValue()) === '1 + 1 + 2    ' && cellAfter === runsBefore,
            `${await active()} editing=${editing}`);
        await editor.focus();
        await page.keyboard.press('Control+m');
        await page.keyboard.press('Escape');
        const cancelled = await page.evaluate((id) => window._cells.find((c) => c.id === id).code, cellId);
        check('cell editor: Escape still cancels the edit',
            cancelled === '1 + 1' && (await card.locator('textarea').count()) === 0, cancelled);

        // --- Files & Storage file editor (shares the helper) ---
        await page.evaluate(() => {
            window.__vfsWrites = 0;
            document.getElementById('prolog-settings-modal').classList.remove('hidden');
            window.prologSettings._showFilePreview('/kbd-test.pl', {
                readFile: () => 'fact(a).',
                writeFile: () => { window.__vfsWrites++; },
            });
        });
        await page.locator('.vfs-preview-edit').click();
        const fileEditor = page.locator('.vfs-preview-editor');
        await fileEditor.waitFor({ timeout: 10_000 });
        const isFileEditor = () => fileEditor.evaluate((el) => el === document.activeElement);
        await page.keyboard.press('End');
        await page.keyboard.press('Tab');
        check('file editor: Tab indents', (await fileEditor.inputValue()) === 'fact(a).    ' && await isFileEditor(),
            JSON.stringify(await fileEditor.inputValue()));
        await page.keyboard.press('Escape');
        await page.keyboard.press('Tab');
        check('file editor: Escape then Tab leaves; the draft is kept, not saved',
            !(await isFileEditor()) && (await fileEditor.inputValue()) === 'fact(a).    '
            && (await page.evaluate(() => window.__vfsWrites)) === 0, String(await active()));
        await fileEditor.focus();
        await page.keyboard.press('Control+m');
        await page.keyboard.press('Shift+Tab');
        check('file editor: Ctrl+M then Shift+Tab leaves; the draft is kept, not saved',
            !(await isFileEditor()) && (await fileEditor.inputValue()) === 'fact(a).    '
            && (await page.evaluate(() => window.__vfsWrites)) === 0, String(await active()));
        await fileEditor.focus();
        await page.keyboard.press('Control+m');

        await ctx.close();
    } catch (e) {
        check('test ran to completion', false, e.message);
    } finally {
        await browser.close();
    }
    console.log(`\n${allPassed ? 'All' : 'NOT all'} ${count} keyboard-focus checks passed.`);
    process.exit(allPassed ? 0 : 1);
})();
