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
        announcer.classList.add('visible');
        clearTimeout(announceTimer);
        announceTimer = setTimeout(() => announcer.classList.remove('visible'), 3000);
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
        let hinted = false;
        textarea.addEventListener('focus', () => {
            hinted = false;
            textarea.setAttribute('aria-description', hint());
        });

        textarea.addEventListener('keydown', (e) => {
            if (e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && isKeyM(e)) {
                e.preventDefault();
                armed = false;
                setTabMovesFocus(!tabMovesFocus);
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

    /**
     * Keyboard for a .modal dialog: when it is shown, focus moves to its
     * first control; Escape hides it and focuses the opener (or `fallback`).
     * Other ways of closing are left to the dialog's own code.
     */
    function wireModal(modal, fallback) {
        if (!modal || modal.__sciModalKeys) return;
        modal.__sciModalKeys = true;
        let opener = null;
        let wasHidden = modal.classList.contains('hidden');

        new MutationObserver(() => {
            const hidden = modal.classList.contains('hidden');
            if (hidden === wasHidden) return;
            wasHidden = hidden;
            if (hidden) return;
            const active = document.activeElement;
            opener = (active && active !== document.body && !modal.contains(active)) ? active : null;
            // After this frame: a focus() in the same task as the opening
            // click did not stick when tested in Chromium.
            requestAnimationFrame(() => {
                if (modal.classList.contains('hidden') || modal.contains(document.activeElement)) return;
                const first = [...modal.querySelectorAll(FOCUSABLE)].find(visible);
                if (first) first.focus();
            });
        }).observe(modal, { attributes: true, attributeFilter: ['class'] });

        // On the document, so an Escape pressed before focus has moved in
        // (straight after Enter on the opener) still closes it.
        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || e.defaultPrevented || modal.classList.contains('hidden')) return;
            const a = document.activeElement;
            if (!(modal.contains(a) || a === opener || !a || a === document.body)) return;
            e.preventDefault();
            e.stopPropagation();
            modal.classList.add('hidden');
            const target = visible(opener) ? opener : fallback;
            opener = null;
            if (target) target.focus();
        });
    }

    window.SciTabIndent = { attach, isTabMovingFocus: () => tabMovesFocus };
    window.SciModalKeys = { wire: wireModal };
})();
