/**
 * keyboard_focus.js — keyboard ways out of the code editors and dialogs.
 *
 * A textarea that turns every Tab into an indent is a keyboard trap: focus
 * can never leave it, so the header (menu, settings) is unreachable without a
 * mouse (Windows pilot run 4). Two ways out, neither of which changes, runs
 * or discards the draft:
 *
 *   - Escape, then Tab (or Shift+Tab): the browser moves focus as it normally
 *     would. Any other key, a click, or leaving the field disarms it. In the
 *     existing-cell editor Escape keeps its old meaning (cancel the edit), so
 *     this applies to the new-cell composer and the file editor.
 *   - Ctrl+M, in any code editor: Tab moves focus instead of indenting, until
 *     Ctrl+M again (the same toggle as VS Code). It lasts for the session.
 *
 * Tab with Ctrl, Alt or Meta, and Tab during IME composition, are never
 * taken: those belong to the browser and the input method.
 *
 * The first indent after the editor gets focus shows a short notice naming
 * the way out, so someone stuck in the editor need not find Help first.
 *
 * SciModalKeys gives a dialog Escape-to-close, moves focus into it when it
 * opens, and returns focus to the control that opened it when Escape closes it.
 */
(function () {
    'use strict';

    const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock']);
    let tabMovesFocus = false;
    let announcer = null;
    let announceTimer = null;

    function tr(key, fallback) {
        const value = (typeof window.t === 'function') ? window.t(key) : key;
        return (!value || value === key) ? fallback : value;
    }

    function announce(text) {
        if (!announcer) {
            announcer = document.createElement('div');
            announcer.id = 'keyboard-focus-status';
            announcer.className = 'keyboard-focus-status';
            announcer.setAttribute('role', 'status');
            announcer.setAttribute('aria-live', 'polite');
            document.body.appendChild(announcer);
        }
        announcer.textContent = text;
        // Above the input bar, so it doesn't sit on the text being typed.
        const bar = document.getElementById('input-bar');
        const top = bar ? bar.getBoundingClientRect().top : window.innerHeight;
        announcer.style.bottom = `${Math.max(16, Math.round(window.innerHeight - top + 12))}px`;
        announcer.classList.add('visible');
        clearTimeout(announceTimer);
        announceTimer = setTimeout(() => announcer.classList.remove('visible'), 6000);
    }

    function setTabMovesFocus(on) {
        tabMovesFocus = !!on;
        announce(tabMovesFocus
            ? tr('keyboard.tabMovesFocusOn', 'Tab now moves focus. Ctrl+M: Tab indents again.')
            : tr('keyboard.tabMovesFocusOff', 'Tab now inserts 4 spaces. Ctrl+M: Tab moves focus.'));
    }

    // The key labelled M: by e.key on Latin layouts (AZERTY's M is not at
    // KeyM), by position only where the layout has no Latin letters.
    function isKeyM(e) {
        const k = String(e.key || '').toLowerCase();
        if (k === 'm') return true;
        if (/^[a-z]$/.test(k)) return false;
        return e.code === 'KeyM';
    }

    function insertIndent(textarea) {
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        textarea.value = textarea.value.substring(0, start) + '    ' + textarea.value.substring(end);
        textarea.selectionStart = textarea.selectionEnd = start + 4;
    }

    /**
     * Tab indents in `textarea`. options.escapeThenTab (default true): Escape
     * arms the next Tab to move focus; false where Escape means something else.
     */
    function attach(textarea, options = {}) {
        if (!textarea || textarea.__sciTabIndent) return;
        textarea.__sciTabIndent = true;
        const escapeThenTab = options.escapeThenTab !== false;
        let armed = false;
        // The way out is told from the editor itself: in a short notice on
        // the first indent after each focus, and to screen readers on focus.
        const hint = () => escapeThenTab
            ? tr('keyboard.leaveHint', 'Tab indents. To leave: Esc, then Tab (or Ctrl+M).')
            : tr('keyboard.leaveHintCtrlM', 'Tab indents. To leave and keep your edit: Ctrl+M, then Tab.');
        // The description follows the current mode.
        const describe = () => textarea.setAttribute('aria-description', tabMovesFocus
            ? tr('keyboard.tabMovesFocusOn', 'Tab now moves focus. Ctrl+M: Tab indents again.')
            : hint());
        let hinted = false;
        textarea.addEventListener('focus', () => {
            hinted = false;
            describe();
        });

        textarea.addEventListener('keydown', (e) => {
            if (e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && isKeyM(e)) {
                if (e.isComposing) return;
                e.preventDefault();
                armed = false;
                // Holding the keys auto-repeats keydown: toggle once per press,
                // or a held Ctrl+M flips the mode back and Tab indents again.
                if (e.repeat) return;
                setTabMovesFocus(!tabMovesFocus);
                describe();
                return;
            }
            if (e.key === 'Escape') { armed = escapeThenTab; return; }
            if (e.key === 'Tab') {
                if (armed || tabMovesFocus || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) {
                    armed = false;
                    return; // let the browser move focus
                }
                e.preventDefault();
                insertIndent(textarea);
                if (!hinted) { hinted = true; announce(hint()); }
                return;
            }
            // Pressing Shift on the way to Shift+Tab must not disarm.
            if (!MODIFIER_KEYS.has(e.key)) armed = false;
        });
        textarea.addEventListener('blur', () => { armed = false; });
        textarea.addEventListener('mousedown', () => { armed = false; });
    }

    const visible = (el) => !!el && el.isConnected && el.getClientRects().length > 0;
    const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

    /** Wired dialogs that are open, most recent last. */
    const openStack = [];
    const topModal = () => {
        for (let i = openStack.length - 1; i >= 0; i--) {
            if (!openStack[i].modal.classList.contains('hidden')) return openStack[i];
        }
        return null;
    };
    const focusables = (modal) => [...modal.querySelectorAll(FOCUSABLE)].filter(visible);
    const otherModalOpen = (modal) => [...document.querySelectorAll('.modal')]
        .some((m) => m !== modal && !m.classList.contains('hidden'));
    let documentKeysWired = false;

    function wireDocumentKeys() {
        if (documentKeysWired) return;
        documentKeysWired = true;
        // On the document: an Escape or Tab pressed before focus has moved in
        // (straight after Enter on the opener) still belongs to the dialog.
        document.addEventListener('keydown', (e) => {
            if (e.defaultPrevented || (e.key !== 'Escape' && e.key !== 'Tab')) return;
            const top = topModal();
            if (!top) return;
            const { modal } = top;
            const a = document.activeElement;
            // Another dialog (one not wired here) on top owns its keys.
            const owner = a && a.closest ? a.closest('.modal') : null;
            if (owner && owner !== modal) return;
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                modal.classList.add('hidden');
                return; // the observer returns focus
            }
            // Tab and Shift+Tab stay inside the open dialog.
            const items = focusables(modal);
            if (!items.length) { e.preventDefault(); return; }
            const first = items[0];
            const last = items[items.length - 1];
            const inside = modal.contains(a);
            if (e.shiftKey && (!inside || a === first)) {
                e.preventDefault();
                last.focus();
            } else if (!e.shiftKey && (!inside || a === last)) {
                e.preventDefault();
                first.focus();
            }
        });
    }

    let dialogIds = 0;

    /**
     * Keyboard for a .modal dialog: named dialog semantics; when it is shown,
     * focus moves to its first control and Tab / Shift+Tab stay inside; when
     * it closes (Escape, its Close button, or its own code) focus returns to
     * the control that opened it, or `fallback`, unless another dialog is
     * open or focus has already gone elsewhere.
     */
    function wireModal(modal, fallback) {
        if (!modal || modal.__sciModalKeys) return;
        modal.__sciModalKeys = true;
        wireDocumentKeys();

        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
        const heading = modal.querySelector('h2, h1, h3');
        if (heading) {
            if (!heading.id) heading.id = `sci-dialog-title-${++dialogIds}`;
            modal.setAttribute('aria-labelledby', heading.id);
        }

        const entry = { modal, opener: null };
        let wasHidden = modal.classList.contains('hidden');

        new MutationObserver(() => {
            const hidden = modal.classList.contains('hidden');
            if (hidden === wasHidden) return;
            wasHidden = hidden;
            const active = document.activeElement;
            if (!hidden) {
                entry.opener = (active && active !== document.body && !modal.contains(active)) ? active : null;
                const at = openStack.indexOf(entry);
                if (at >= 0) openStack.splice(at, 1);
                openStack.push(entry);
                // After this frame: a focus() in the same task as the opening
                // click did not stick when tested in Chromium.
                requestAnimationFrame(() => {
                    if (modal.classList.contains('hidden') || modal.contains(document.activeElement)) return;
                    const first = focusables(modal)[0];
                    if (first) first.focus();
                });
                return;
            }
            const at = openStack.indexOf(entry);
            if (at >= 0) openStack.splice(at, 1);
            const opener = entry.opener;
            entry.opener = null;
            // Another dialog took over (Menu → Settings): it moves focus itself.
            if (otherModalOpen(modal)) return;
            const lost = !active || active === document.body || modal.contains(active);
            if (!lost) return;
            const target = visible(opener) ? opener : fallback;
            if (target) target.focus();
        }).observe(modal, { attributes: true, attributeFilter: ['class'] });
    }

    /**
     * Arrow keys within a group of controls (the notebook list, the cells):
     * the group is one Tab stop, and arrows move between its items.
     *
     *   container  stays in the DOM; items may be re-rendered inside it
     *   items      selector for the items (made focusable here)
     *   current    optional selector for the item that should hold the Tab
     *              stop (the active notebook); otherwise the last one focused
     *   inner      selector for controls inside an item; they are tabbable
     *              only in the current item
     *   axis       'vertical' (Up/Down) or 'horizontal' (Left/Right, flipped
     *              in right-to-left)
     *   activate   Enter/Space on an item (keys inside an item's controls or
     *              its editor are never taken)
     *   keys       optional (item, event) => true when it handled the key
     */
    function rovingGroup(container, options) {
        if (!container) return null;
        if (container.__sciRoving) return container.__sciRoving;
        const { items: itemSel, current: currentSel, inner: innerSel = 'button', axis = 'vertical', activate, keys } = options;
        let lastItem = null;
        let restoreFocus = false;
        let activated = null; // the item Enter was pressed on
        let scheduled = false;

        const list = () => [...container.querySelectorAll(itemSel)].filter(visible);
        const currentItem = (all) => {
            if (lastItem && all.includes(lastItem)) return lastItem;
            // A group can span several containers (one per notebook): keep
            // each one's own current item when it is shown again.
            const kept = all.find((el) => el.tabIndex === 0);
            if (kept) return kept;
            if (currentSel) {
                const c = all.find((el) => el.matches(currentSel));
                if (c) return c;
            }
            return all[0] || null;
        };
        const setCurrent = (item, all = list()) => {
            for (const el of all) {
                el.tabIndex = el === item ? 0 : -1;
                for (const control of el.querySelectorAll(innerSel)) {
                    if (el === item) {
                        if (control.dataset.sciRovingInner) {
                            control.removeAttribute('tabindex');
                            delete control.dataset.sciRovingInner;
                        }
                    } else if (control.getAttribute('tabindex') !== '-1') {
                        control.tabIndex = -1;
                        control.dataset.sciRovingInner = '1';
                    }
                }
            }
            lastItem = item;
        };
        const sync = () => {
            scheduled = false;
            const all = list();
            if (!all.length) return;
            const item = currentItem(all);
            setCurrent(item, all);
            if (!restoreFocus) return;
            // After Enter the group may re-render later (switching notebook
            // loads it first): wait until the focused item has gone, then
            // focus the new current one. Give up if focus went elsewhere.
            const a = document.activeElement;
            const lost = !a || a === document.body || !a.isConnected;
            if (Date.now() > restoreFocus) restoreFocus = false;
            else if (lost && !(activated && activated.isConnected)) { item.focus(); restoreFocus = false; }
            else if (!lost && a !== activated) restoreFocus = false; // focus went on (an editor, elsewhere)
        };
        const schedule = () => {
            if (scheduled) return;
            scheduled = true;
            requestAnimationFrame(sync);
        };
        new MutationObserver(schedule).observe(container, { childList: true, subtree: true });
        sync();

        container.addEventListener('focusin', (e) => {
            const item = e.target.closest ? e.target.closest(itemSel) : null;
            if (item && container.contains(item) && item !== lastItem) setCurrent(item);
        });

        container.addEventListener('keydown', (e) => {
            const item = e.target.closest ? e.target.closest(itemSel) : null;
            // Only keys on the item itself: never from its buttons or editor.
            if (!item || e.target !== item || e.altKey || e.ctrlKey || e.metaKey) return;
            const all = list();
            const i = all.indexOf(item);
            const rtl = getComputedStyle(container).direction === 'rtl';
            const prevKey = axis === 'vertical' ? 'ArrowUp' : (rtl ? 'ArrowRight' : 'ArrowLeft');
            const nextKey = axis === 'vertical' ? 'ArrowDown' : (rtl ? 'ArrowLeft' : 'ArrowRight');
            let to = null;
            if (e.key === prevKey) to = all[Math.max(0, i - 1)];
            else if (e.key === nextKey) to = all[Math.min(all.length - 1, i + 1)];
            else if (e.key === 'Home') to = all[0];
            else if (e.key === 'End') to = all[all.length - 1];
            if (to) {
                e.preventDefault();
                setCurrent(to, all);
                to.focus();
                to.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                return;
            }
            if ((e.key === 'Enter' || e.key === ' ') && activate && !e.shiftKey) {
                e.preventDefault();
                // The item may be re-rendered: put focus back on the new one.
                restoreFocus = Date.now() + 5000;
                activated = item;
                activate(item, e);
                schedule();
                return;
            }
            if (keys && keys(item, e)) e.preventDefault();
        });

        const handle = { sync: schedule, focusCurrent: () => { restoreFocus = Date.now() + 5000; activated = null; schedule(); } };
        container.__sciRoving = handle;
        return handle;
    }

    /** Up/Down/Home/End between the buttons of a list (the Menu); Tab unchanged. */
    function arrowList(container, selector = 'button') {
        if (!container || container.__sciArrowList) return;
        container.__sciArrowList = true;
        container.addEventListener('keydown', (e) => {
            if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
            const all = [...container.querySelectorAll(selector)].filter((el) => visible(el) && !el.disabled);
            const i = all.indexOf(e.target);
            if (i < 0) return;
            let to = null;
            if (e.key === 'ArrowUp') to = all[(i - 1 + all.length) % all.length];
            else if (e.key === 'ArrowDown') to = all[(i + 1) % all.length];
            else if (e.key === 'Home') to = all[0];
            else if (e.key === 'End') to = all[all.length - 1];
            if (!to) return;
            e.preventDefault();
            to.focus();
        });
    }

    window.SciTabIndent = { attach, isTabMovingFocus: () => tabMovesFocus };
    window.SciModalKeys = { wire: wireModal };
    window.SciRoving = { group: rovingGroup, list: arrowList };
})();
