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
 *
 * SciSections makes the page a few Tab stops (notebooks → cells → math
 * palette → composer → header buttons, wrapping; Shift+Tab back); SciRoving
 * moves within one with the arrow keys; SciActions opens the focused item's
 * actions (Shift+F10 or the Menu key) for the controls that are not Tab stops.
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
    const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), '
        + 'summary, iframe, audio[controls], video[controls], [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"])';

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
     *              only in the current item (never, with innerTabbable: false:
     *              then the item's actions menu reaches them)
     *   axis       'vertical' (Up/Down) or 'horizontal' (Left/Right, flipped
     *              in right-to-left)
     *   activate   Enter/Space on an item (keys inside an item's controls or
     *              its editor are never taken)
     *   keys       optional (item, event) => true when it handled the key
     *   actions    optional item => [{ label, run, disabled?, checked? }]:
     *              Shift+F10 or the Menu key opens them as a menu; hasActions
     *              (item => bool) marks which items have one; actionsLabel
     *              (string or () => string) names the menu
     */
    function rovingGroup(container, options) {
        if (!container) return null;
        if (container.__sciRoving) return container.__sciRoving;
        const {
            items: itemSel, current: currentSel, inner: innerSel = 'button', innerTabbable = true,
            axis = 'vertical', activate, keys, actions, actionsLabel, hasActions = () => true,
        } = options;
        let lastItem = null;
        let restoreFocus = false;
        let activated = null; // the item Enter was pressed on
        let scheduled = false;

        const list = () => [...container.querySelectorAll(itemSel)].filter(visible);
        const currentItem = (all) => {
            if (lastItem && all.includes(lastItem)) return lastItem;
            // A group can span several containers (one per notebook): keep
            // each one's own current item when it is shown again.
            // (Set here: a button is tabIndex 0 without the attribute.)
            const kept = all.find((el) => el.getAttribute('tabindex') === '0');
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
                // Only items that have a menu say so (not + New notebook).
                if (actions && hasActions(el)) {
                    el.dataset.sciActions = '1';
                    el.setAttribute('aria-keyshortcuts', 'Shift+F10');
                }
                if (!innerSel) continue;
                for (const control of el.querySelectorAll(innerSel)) {
                    if (el === item && innerTabbable) {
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
            if (actions && isActionsKey(e)) {
                const acts = actions(item);
                if (acts && acts.length) {
                    e.preventDefault();
                    openActionsMenu(item, acts, typeof actionsLabel === 'function' ? actionsLabel() : actionsLabel, () => {
                        // Like Enter: if the action re-renders the group
                        // later (Open notebook loads it first), follow it.
                        restoreFocus = Date.now() + 5000;
                        activated = item;
                        schedule();
                    });
                }
                return;
            }
            if ((e.key === 'Enter' || e.key === ' ') && item.tagName === 'BUTTON') {
                // A real button clicks itself; only follow it if it re-renders.
                restoreFocus = Date.now() + 5000;
                activated = item;
                schedule();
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

        const handle = {
            sync: schedule,
            focusCurrent: () => { restoreFocus = Date.now() + 5000; activated = null; schedule(); },
            /** The item that holds the group's Tab stop (null when none is shown). */
            entry: () => {
                const all = list();
                if (!all.length) return null;
                const item = currentItem(all);
                setCurrent(item, all);
                return item;
            },
        };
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

    // ---- Actions menu (Shift+F10 or the Menu key) ----------------------

    /** Shift+F10, or the Menu key: the Windows keys for a context menu. */
    function isActionsKey(e) {
        if (e.ctrlKey || e.altKey || e.metaKey) return false;
        return e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey);
    }

    let menuEl = null;
    let suppressContextMenu = 0;
    // The same keys also fire the browser's own context menu: not this time.
    document.addEventListener('contextmenu', (e) => {
        if (Date.now() < suppressContextMenu) { e.preventDefault(); suppressContextMenu = 0; }
    }, true);

    function closeActionsMenu(returnFocus) {
        if (!menuEl) return;
        const { anchor } = menuEl.__sci;
        const el = menuEl;
        menuEl = null;
        el.remove();
        if (returnFocus && anchor && anchor.isConnected) anchor.focus();
    }

    /**
     * A small menu of actions for `anchor` (a cell, a notebook, the composer):
     * Up/Down/Home/End move, Enter or Space runs one, Escape or Tab closes;
     * focus returns to the anchor before the action runs.
     */
    function openActionsMenu(anchor, actions, label, onRun) {
        closeActionsMenu(false);
        suppressContextMenu = Date.now() + 1000;
        const m = document.createElement('div');
        m.className = 'sci-actions-menu';
        m.setAttribute('role', 'menu');
        m.setAttribute('aria-label', label || tr('keyboard.actionsMenu', 'Actions'));
        m.dir = document.documentElement.dir || 'ltr';
        const buttons = [];
        for (const a of actions) {
            const b = document.createElement('button');
            b.type = 'button';
            b.tabIndex = -1;
            b.textContent = a.label;
            if (a.checked !== undefined) {
                b.setAttribute('role', 'menuitemradio');
                b.setAttribute('aria-checked', a.checked ? 'true' : 'false');
            } else {
                b.setAttribute('role', 'menuitem');
            }
            if (a.disabled) b.setAttribute('aria-disabled', 'true');
            if (a.separatorBefore) b.classList.add('sci-actions-separator');
            b.addEventListener('click', (e) => {
                e.preventDefault();
                if (a.disabled) return;
                closeActionsMenu(true);
                if (onRun) onRun(a);
                a.run();
                // Moving or re-rendering the anchor can drop focus: put it back.
                requestAnimationFrame(() => {
                    const f = document.activeElement;
                    if ((!f || f === document.body) && anchor.isConnected) anchor.focus();
                });
            });
            m.appendChild(b);
            buttons.push(b);
        }
        m.addEventListener('keydown', (e) => {
            const i = buttons.indexOf(document.activeElement);
            let to = null;
            if (e.key === 'ArrowDown') to = buttons[(i + 1) % buttons.length];
            else if (e.key === 'ArrowUp') to = buttons[(i - 1 + buttons.length) % buttons.length];
            else if (e.key === 'Home') to = buttons[0];
            else if (e.key === 'End') to = buttons[buttons.length - 1];
            if (to) { e.preventDefault(); to.focus(); return; }
            if (e.key === 'Escape' || e.key === 'Tab' || isActionsKey(e)) {
                e.preventDefault();
                e.stopPropagation();
                closeActionsMenu(true);
            } else if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                if (i >= 0) buttons[i].click();
            }
        });
        m.addEventListener('focusout', (e) => {
            if (!m.contains(e.relatedTarget)) requestAnimationFrame(() => {
                if (menuEl === m && !m.contains(document.activeElement)) closeActionsMenu(false);
            });
        });
        document.body.appendChild(m);
        m.__sci = { anchor };
        menuEl = m;
        // Next to the anchor; above it when there is no room below.
        const r = anchor.getBoundingClientRect();
        const h = m.offsetHeight, w = m.offsetWidth;
        const rtl = getComputedStyle(anchor).direction === 'rtl';
        let top = Math.min(r.bottom, r.top + 36);
        if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h);
        let left = rtl ? r.right - w : r.left + 8;
        left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
        m.style.top = `${Math.round(top)}px`;
        m.style.left = `${Math.round(left)}px`;
        hideActionsHint();
        (buttons.find((b) => !b.hasAttribute('aria-disabled')) || buttons[0])?.focus();
    }

    // A visible "Actions: Shift+F10" next to the item that has keyboard focus,
    // so the shortcut is not only in Help.
    let hintEl = null;
    let hintAnchor = null;
    let enteredBySection = false;
    function placeHint() {
        if (!hintEl || !hintAnchor) return;
        const r = hintAnchor.getBoundingClientRect();
        const h = hintEl.offsetHeight, w = hintEl.offsetWidth;
        const rtl = getComputedStyle(hintAnchor).direction === 'rtl';
        // Above a tall item (a cell, the composer); below a short one (a tab,
        // a notebook in the list) so its own name stays readable.
        let top = r.height < 48 ? r.bottom + 2 : r.top - h - 2;
        if (top < 4) top = r.top + 2;
        if (top + h > window.innerHeight - 4) top = r.top - h - 2;
        top = Math.max(4, Math.min(top, window.innerHeight - h - 4));
        let left = rtl ? r.left : r.right - w;
        left = Math.max(4, Math.min(left, window.innerWidth - w - 4));
        hintEl.style.top = `${Math.round(top)}px`;
        hintEl.style.left = `${Math.round(left)}px`;
    }
    function showActionsHint(el) {
        if (!hintEl) {
            hintEl = document.createElement('div');
            hintEl.id = 'sci-actions-hint';
            hintEl.className = 'sci-actions-hint';
            hintEl.setAttribute('aria-hidden', 'true'); // aria-keyshortcuts says it
            document.body.appendChild(hintEl);
        }
        hintEl.textContent = tr('keyboard.actionsHint', 'Actions: Shift+F10');
        hintAnchor = el;
        hintEl.classList.add('visible');
        placeHint();
    }
    function hideActionsHint() {
        hintAnchor = null;
        if (hintEl) hintEl.classList.remove('visible');
    }
    document.addEventListener('focusin', (e) => {
        const el = e.target;
        const keyboard = el && el.matches && el.matches(':focus-visible');
        // A text field always matches :focus-visible: only when Tab brought focus there.
        const show = el && el.dataset && el.dataset.sciActions && keyboard
            && (el.tagName !== 'TEXTAREA' || enteredBySection);
        if (show) showActionsHint(el); else hideActionsHint();
    });
    document.addEventListener('focusout', () => hideActionsHint());
    document.addEventListener('scroll', placeHint, true);
    window.addEventListener('resize', placeHint);

    // ---- Sections: Tab moves between them, arrows within ---------------

    /**
     * Sections of the page in Tab order (notebooks, cells, composer, header):
     * Tab and Shift+Tab move from anywhere in one section to the next one's
     * entry (its current item), wrapping around; sections with nothing shown
     * are skipped. Each section: { name, regions(): [Element], entry():
     * Element|null, local?(activeEl): Element|(el => bool)|null }. `local`
     * names a part of the section (a cell with its editor and its output)
     * where Tab moves normally until it would leave that part. Dialogs, and Tab already taken (indenting), are
     * left alone.
     */
    const sections = [];
    let sectionsWired = false;

    function sectionOf(el) {
        let best = -1, bestRegion = null;
        sections.forEach((s, i) => {
            for (const r of s.regions()) {
                if (r && r.contains(el) && (!bestRegion || bestRegion.contains(r))) { best = i; bestRegion = r; }
            }
        });
        return best;
    }

    function onSectionTab(e) {
        if (e.key !== 'Tab' || e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
        if (menuEl || document.querySelector('.modal:not(.hidden)')) return;
        const a = document.activeElement;
        if (!a || a === document.body) return;
        const i = sectionOf(a);
        if (i < 0) return;
        const scope = sections[i].local ? sections[i].local(a) : null;
        if (scope) {
            const order = [...document.querySelectorAll(FOCUSABLE)].filter((el) => visible(el) && el.tabIndex >= 0);
            const k = order.indexOf(a);
            const next = k >= 0 ? order[k + (e.shiftKey ? -1 : 1)] : null;
            const inScope = typeof scope === 'function' ? scope : (el) => scope.contains(el);
            if (next && inScope(next)) return; // the browser moves within the part
        }
        const n = sections.length;
        for (let step = 1; step < n; step++) {
            const s = sections[((i + (e.shiftKey ? -step : step)) % n + n) % n];
            const target = s.entry();
            if (target && visible(target)) {
                e.preventDefault();
                enteredBySection = true;
                target.focus();
                enteredBySection = false;
                if (target.scrollIntoView) target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                return;
            }
        }
    }

    function addSection(def) {
        sections.push(def);
        if (!sectionsWired) {
            sectionsWired = true;
            document.addEventListener('keydown', onSectionTab);
        }
    }

    window.SciTabIndent = { attach, isTabMovingFocus: () => tabMovesFocus };
    window.SciModalKeys = { wire: wireModal };
    window.SciRoving = { group: rovingGroup, list: arrowList, visible: (el) => visible(el) };
    window.SciSections = { add: addSection };
    window.SciActions = { open: openActionsMenu, close: closeActionsMenu, isKey: isActionsKey };
    window.SciAnnounce = announce;
})();
