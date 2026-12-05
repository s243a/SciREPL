/**
 * appearance.js — Menu → Appearance: top margin, button scale, theme.
 *
 * Everything here works by setting CSS custom properties on <html>. The app's
 * colours and the two sizing knobs already come from custom properties
 * (css/style.css), so appearance changes need no per-element styling and apply
 * instantly without a reload.
 *
 * Settings persist in localStorage, so they survive restarts on every platform
 * and follow the same pattern as the rest of the app's preferences.
 */

(function () {
    'use strict';

    /** The optional header buttons, in DEFAULT priority order (highest
     *  first). Browse outranks Formula because it is on by default and used
     *  on every visit; Tour is last because it is mostly a first-run aid. */
    const SHORTCUTS = [
        { name: 'browse',  key: 'showBrowseShortcut',  id: 'browse-shortcut-btn', fallback: 'auto',  labelKey: 'appearance.showBrowseShortcut' },
        { name: 'formula', key: 'showFormulaShortcut', id: 'math-mode-btn',       fallback: 'never', labelKey: 'appearance.showFormulaShortcut' },
        { name: 'tour',    key: 'showTourShortcut',    id: 'tour-shortcut-btn',   fallback: 'auto',  labelKey: 'appearance.showTourShortcut' },
    ];
    const MODES = ['always', 'auto', 'never'];

    /** How long a status bar the user revealed (a swipe from the top) stays
     *  up before SciREPL hides it again under a hide mode: long enough to
     *  read the clock and notifications. */
    const STATUS_BAR_REVEAL_HOLD_MS = 5000;
    /** A hold may be restarted by later reveals at most this many times, so
     *  a reveal hold always ends within (1 + this) holds. */
    const STATUS_BAR_REVEAL_MAX_RESTARTS = 2;

    const KEYS = {
        topMargin: 'scirepl_appearance_top_margin',   // '' = auto, else integer px
        btnScale: 'scirepl_appearance_btn_scale',
        theme: 'scirepl_appearance_theme',
        customTheme: 'scirepl_appearance_custom_theme',
        customCss: 'scirepl_appearance_custom_css',
        showTourShortcut: 'scirepl_appearance_show_tour_shortcut',
        showBrowseShortcut: 'scirepl_appearance_show_browse_shortcut',
        showFormulaShortcut: 'scirepl_appearance_show_formula_shortcut',
        shortcutPriority: 'scirepl_appearance_shortcut_priority',
        statusBarMode: 'scirepl_appearance_status_bar_mode', // never | landscape | always
        notebookWidth: 'scirepl_appearance_notebook_width',  // standard | wide | full
        // CSS that was rolled back for hiding the way out of Appearance. Kept
        // rather than deleted: it is the user's work and may be one typo away
        // from what they wanted.
        quarantinedCss: 'scirepl_appearance_quarantined_css',
    };

    /**
     * `auto` deliberately resolves through env(), not to a fixed number.
     *
     * Where the platform reports a real safe-area inset (edge-to-edge Android,
     * notched iOS) that value is exactly right and no guess can beat it. The
     * 28px fallback only applies on engines with no env() support at all, and
     * matches the icon-button height so the header clears a typical status bar.
     *
     * On desktop the inset is 0, so `auto` costs nothing there — which is why
     * this is not simply a constant.
     */
    const AUTO_TOP_MARGIN = 'var(--safe-area-inset-top, env(safe-area-inset-top, 28px))';
    const STATUS_BAR_MODES = ['never', 'landscape', 'always'];

    /** Bounds for the button scale. 1 is the historical 28px button. */
    const SCALE = { min: 0.75, max: 2.5, step: 0.05, default: 1 };

    /** Theme variables a custom theme is allowed to set. */
    const THEMEABLE = [
        '--bg-primary', '--bg-secondary', '--bg-card', '--bg-input', '--border',
        '--text-primary', '--text-secondary', '--text-muted',
        '--accent', '--accent-glow', '--green', '--orange', '--red',
    ];

    const BUILTIN_THEMES = ['auto', 'dark', 'light'];

    /**
     * How wide the notebook column may grow on a large window (css/style.css,
     * "Notebook width"). Below 1000px every choice is the historical 720px
     * column, so this only changes desktop-sized windows. Standard is that
     * 720px column everywhere; Wide (the default) caps it at 1200px; Full
     * removes the cap. Wide is also what CSS does with no attribute at all,
     * so the default needs nothing from this script to avoid a flash.
     */
    const NOTEBOOK_WIDTHS = ['standard', 'wide', 'full'];
    const DEFAULT_NOTEBOOK_WIDTH = 'wide';

    /**
     * Dark is SciREPL's default, and it is a product decision rather than a
     * fallback value: the app looked dark before this menu existed and must
     * still look dark after it.
     *
     * Defaulting to 'auto' would have quietly handed that decision to the
     * device — a user on a light-mode phone who never opened Appearance would
     * have seen the app change appearance on upgrade, having chosen nothing.
     * 'auto' stays available as an explicit choice; it is just not the one made
     * on the user's behalf. This also covers a corrupt or hand-edited value in
     * storage, which must land on the product default rather than the device's.
     */
    const DEFAULT_THEME = 'dark';

    class Appearance {
        constructor() {
            this._mediaQuery = null;
            this._landscapeQuery = null;
            this._systemBarTarget = null;
            this._systemBarRevision = 0;
            // A dispatched hide may already have changed native state even if
            // its bridge promise has not settled. Remember that ownership so
            // disabling the preference can restore the bar without issuing a
            // gratuitous show() on every default-off startup.
            this._systemBarMayBeHidden = false;
            // Native visibility calls are serialized. Revisions discard work
            // made stale while it was waiting, and each queue slot is bounded
            // so a broken native promise cannot prevent a newer rotation or
            // preference change from being reconciled.
            this._systemBarQueue = Promise.resolve();
            this._systemBarCallTimeoutMs = 750;
            // Re-hide fallback (see _watchStatusBarReshow): trailing debounce,
            // how long a user-revealed bar is held up, and the window in which
            // a hide SciREPL just requested (or a prompt signal) already
            // covers an event. Instance fields so tests can shorten them.
            this._statusBarRehideDebounceMs = 250;
            this._statusBarRevealHoldMs = STATUS_BAR_REVEAL_HOLD_MS;
            this._statusBarRehideCoverMs = 1000;
            this._revealHoldTimer = null;
            this._revealHoldStartedAt = 0;
            this._revealHoldRestarts = 0;
            this._lastPromptSignalAt = -Infinity;
            this._statusBarScrim = null;
            this._statusBarScrimTimer = null;
            this._revealHoldCertain = false;
            this._systemBarStyle = null;
            this._lastStatusBarHideAt = -Infinity; // performance.now() timeline
            this._lastStatusBarHideDeferred = false;
            this._reshowDeferTimer = null;
        }

        /* ---------------------------- reading ---------------------------- */

        /** Top margin: null means auto. */
        getTopMargin() {
            const raw = localStorage.getItem(KEYS.topMargin);
            if (raw === null || raw === '') return null;
            const n = parseInt(raw, 10);
            // 0 is a legitimate value and must not be mistaken for "unset",
            // which is why auto is stored as an empty string rather than 0.
            return Number.isFinite(n) && n >= 0 ? n : null;
        }

        getButtonScale() {
            const n = parseFloat(localStorage.getItem(KEYS.btnScale));
            if (!Number.isFinite(n)) return SCALE.default;
            return Math.min(SCALE.max, Math.max(SCALE.min, n));
        }

        getTheme() {
            const t = localStorage.getItem(KEYS.theme);
            if (t === 'custom' && this.getCustomTheme()) return 'custom';
            // Absent, unrecognised, or 'custom' with no stored custom theme all
            // land here, and all resolve to the product default rather than the
            // device preference. See DEFAULT_THEME.
            return BUILTIN_THEMES.includes(t) ? t : DEFAULT_THEME;
        }

        getCustomTheme() {
            try {
                const raw = localStorage.getItem(KEYS.customTheme);
                return raw ? JSON.parse(raw) : null;
            } catch {
                return null;
            }
        }

        getCustomCss() {
            return localStorage.getItem(KEYS.customCss) || '';
        }

        /** When SciREPL hides Android's status bar: 'never' (the default),
         *  'landscape', or 'always'. */
        getStatusBarMode() {
            const mode = localStorage.getItem(KEYS.statusBarMode);
            return STATUS_BAR_MODES.includes(mode) ? mode : 'never';
        }

        setStatusBarMode(mode) {
            const next = STATUS_BAR_MODES.includes(mode) ? mode : 'never';
            localStorage.setItem(KEYS.statusBarMode, next);
            this._syncLandscapeStatusBar(true);
        }


        supportsLandscapeStatusBar() {
            const cap = window.Capacitor;
            const platform = cap && typeof cap.getPlatform === 'function'
                ? cap.getPlatform() : null;
            const native = cap && typeof cap.isNativePlatform === 'function'
                ? cap.isNativePlatform() : platform === 'android';
            const bars = cap && cap.Plugins && cap.Plugins.SystemBars;
            return !!(native && platform === 'android' && bars
                && typeof bars.hide === 'function' && typeof bars.show === 'function');
        }

        /* ------------------------ header shortcuts ------------------------
         * Each optional header button has THREE states, not two:
         *
         *   always  — keep it, even if the header has to wrap to two rows
         *   auto    — keep it only while it fits on one row (the default)
         *   never   — hide it
         *
         * `auto` exists because "does it fit" is a property of the viewport,
         * not of the user's preference: the same phone has room in landscape
         * and not in portrait. Measuring beats guessing from an orientation
         * media query, because the real constraint is the width left over
         * after the title, the notebook selector, the mandatory buttons and
         * the status badge — and that changes with button scale and locale.
         *
         * When they do not all fit, the LOWEST priority `auto` button drops
         * first, so the user decides what survives rather than the DOM order.
         */
        getShortcutMode(name) {
            const spec = SHORTCUTS.find(s => s.name === name);
            if (!spec) return 'never';
            const raw = localStorage.getItem(KEYS[spec.key]);
            if (raw === null) return spec.fallback;
            // Legacy booleans predate the third state and must keep meaning
            // what the user chose: an explicit on/off stays explicit.
            if (raw === '1') return 'always';
            if (raw === '0') return 'never';
            return MODES.includes(raw) ? raw : spec.fallback;
        }

        /** The registry entries whose button actually exists in this build.
         *  The two editions do not ship the same header: Pro has no Browse
         *  button yet, so its list is Formula and Tour. Filtering here keeps
         *  one implementation honest in both rather than forking it. */
        presentShortcuts() {
            return SHORTCUTS.filter(s => document.getElementById(s.id));
        }

        /** The catalogue key naming this shortcut, so the settings UI does not
         *  have to hard-code a key for a button this edition may not ship. */
        shortcutLabelKey(name) {
            const spec = SHORTCUTS.find(s => s.name === name);
            return spec ? spec.labelKey : null;
        }

        /** Priority order, highest first. Unknown/missing names fall back to
         *  the registry order, so a stored list can never strand a shortcut. */
        getShortcutPriority() {
            let stored = [];
            try { stored = JSON.parse(localStorage.getItem(KEYS.shortcutPriority) || '[]'); }
            catch (_) { stored = []; }
            const known = this.presentShortcuts().map(s => s.name);
            const order = stored.filter(n => known.includes(n));
            for (const n of known) if (!order.includes(n)) order.push(n);
            return order;
        }

        /* Back-compat: callers and tests that predate the third state still
         * ask a yes/no question, which now means "is it enabled at all". */
        getShowTourShortcut() { return this.getShortcutMode('tour') !== 'never'; }
        getShowBrowseShortcut() { return this.getShortcutMode('browse') !== 'never'; }
        getShowFormulaShortcut() { return this.getShortcutMode('formula') !== 'never'; }

        /** 'standard' | 'wide' | 'full'; anything else is the default. */
        getNotebookWidth() {
            const w = localStorage.getItem(KEYS.notebookWidth);
            return NOTEBOOK_WIDTHS.includes(w) ? w : DEFAULT_NOTEBOOK_WIDTH;
        }

        /* ---------------------------- writing ---------------------------- */

        /** @param {number|null} px null (or '') restores auto. */
        setTopMargin(px) {
            if (px === null || px === '') localStorage.removeItem(KEYS.topMargin);
            else localStorage.setItem(KEYS.topMargin, String(Math.max(0, Math.round(px))));
            this.apply();
        }

        setButtonScale(scale) {
            localStorage.setItem(KEYS.btnScale, String(
                Math.min(SCALE.max, Math.max(SCALE.min, Number(scale) || SCALE.default))
            ));
            this.apply();
        }

        setTheme(theme) {
            localStorage.setItem(KEYS.theme, theme);
            this.apply();
        }

        setNotebookWidth(width) {
            const next = NOTEBOOK_WIDTHS.includes(width) ? width : DEFAULT_NOTEBOOK_WIDTH;
            localStorage.setItem(KEYS.notebookWidth, next);
            this.apply();
            // The column changed size without the window changing size. Plotly
            // (responsive: true) and the other width-dependent fits listen for
            // window resize, so tell them.
            window.dispatchEvent(new Event('resize'));
        }

        setCustomCss(css) {
            localStorage.setItem(KEYS.customCss, css || '');
            this.apply();
        }

        setShowTourShortcut(show) {
            localStorage.setItem(KEYS.showTourShortcut, show ? '1' : '0');
            this.apply();
        }

        setShowBrowseShortcut(show) {
            localStorage.setItem(KEYS.showBrowseShortcut, show ? '1' : '0');
            this.apply();
        }

        /** @param {'always'|'auto'|'never'} mode */
        setShortcutMode(name, mode) {
            const spec = SHORTCUTS.find(s => s.name === name);
            if (!spec || !MODES.includes(mode)) return;
            localStorage.setItem(KEYS[spec.key], mode);
            this.apply();
        }

        setShortcutPriority(order) {
            const known = SHORTCUTS.map(s => s.name);
            const clean = (order || []).filter(n => known.includes(n));
            for (const n of known) if (!clean.includes(n)) clean.push(n);
            localStorage.setItem(KEYS.shortcutPriority, JSON.stringify(clean));
            this.apply();
        }

        /** Move one shortcut up (-1) or down (+1) the priority order. */
        moveShortcutPriority(name, delta) {
            const order = this.getShortcutPriority();
            const i = order.indexOf(name);
            const j = i + delta;
            if (i === -1 || j < 0 || j >= order.length) return;
            order.splice(j, 0, order.splice(i, 1)[0]);
            this.setShortcutPriority(order);
        }

        setShowFormulaShortcut(show) {
            localStorage.setItem(KEYS.showFormulaShortcut, show ? '1' : '0');
            this.apply();
        }

        /* -------------------------- custom themes ------------------------- */

        /**
         * Validate a custom theme before it is stored.
         *
         * Unknown keys are rejected rather than ignored so a typo is reported
         * instead of silently doing nothing, and every value must parse as a
         * colour — a theme is data, and this keeps it that way. Arbitrary
         * declarations belong in the advanced CSS box, which is separate and
         * carries its own warning.
         *
         * @returns {{ ok: true, theme: object } | { ok: false, error: string }}
         */
        validateTheme(json) {
            let parsed;
            try {
                parsed = typeof json === 'string' ? JSON.parse(json) : json;
            } catch (e) {
                const errorKey = 'appearance.invalidJson';
                const errorVars = { error: e.message };
                return { ok: false, errorKey, errorVars, error: window.t(errorKey, errorVars) };
            }
            if (!parsed || typeof parsed !== 'object') {
                const errorKey = 'appearance.expectedJsonObject';
                return { ok: false, errorKey, error: window.t(errorKey) };
            }

            const vars = parsed.vars || parsed;
            if (!vars || typeof vars !== 'object') {
                const errorKey = 'appearance.expectedVarsObject';
                return { ok: false, errorKey, error: window.t(errorKey) };
            }

            const unknown = Object.keys(vars).filter((k) => !THEMEABLE.includes(k));
            if (unknown.length) {
                const errorKey = 'appearance.unknownVariables';
                const errorVars = {
                    variables: unknown.join(', '),
                    allowed: THEMEABLE.join('\n  '),
                };
                return {
                    ok: false,
                    errorKey,
                    errorVars,
                    error: window.t(errorKey, errorVars),
                };
            }

            const bad = Object.entries(vars).filter(([, v]) => !this._isColour(v));
            if (bad.length) {
                const errorKey = 'appearance.invalidColour';
                const errorVars = { values: bad.map(([k, v]) => `${k}: ${v}`).join(', ') };
                return {
                    ok: false,
                    errorKey,
                    errorVars,
                    error: window.t(errorKey, errorVars),
                };
            }

            return {
                ok: true,
                theme: { name: typeof parsed.name === 'string' ? parsed.name : window.t('appearance.customThemeName'), vars },
            };
        }

        /** Ask the browser: if it round-trips as a colour, it is one. */
        _isColour(value) {
            if (typeof value !== 'string' || !value.trim()) return false;
            // Reject anything that could terminate the declaration and inject more.
            if (/[;{}<>]/.test(value)) return false;
            const probe = new Option().style;
            probe.color = '';
            probe.color = value;
            return probe.color !== '';
        }

        saveCustomTheme(json) {
            const result = this.validateTheme(json);
            if (!result.ok) return result;
            localStorage.setItem(KEYS.customTheme, JSON.stringify(result.theme));
            this.setTheme('custom');
            return result;
        }

        /** The current effective theme as an editable JSON starting point. */
        exportCurrentTheme() {
            const custom = this.getCustomTheme();
            if (custom) return JSON.stringify(custom, null, 2);
            const computed = getComputedStyle(document.documentElement);
            const vars = {};
            for (const key of THEMEABLE) {
                const v = computed.getPropertyValue(key).trim();
                if (v) vars[key] = v;
            }
            return JSON.stringify({ name: window.t('appearance.myThemeName'), vars }, null, 2);
        }

        /* ---------------------------- applying ---------------------------- */

        /** Resolve `auto` to a concrete theme, following the OS preference. */
        _resolveTheme(theme) {
            if (theme !== 'auto') return theme;
            const prefersLight = window.matchMedia
                && window.matchMedia('(prefers-color-scheme: light)').matches;
            return prefersLight ? 'light' : 'dark';
        }

        /** Push every setting onto the document. Safe to call repeatedly. */
        apply() {
            const root = document.documentElement;

            // --- top margin ---
            const margin = this.getTopMargin();
            root.style.setProperty('--app-top-margin',
                margin === null ? AUTO_TOP_MARGIN : `${margin}px`);

            // --- button scale ---
            root.style.setProperty('--ui-btn-scale', String(this.getButtonScale()));

            // --- notebook column width (large windows only; see style.css) ---
            const notebookWidth = this.getNotebookWidth();
            if (notebookWidth === DEFAULT_NOTEBOOK_WIDTH) root.removeAttribute('data-notebook-width');
            else root.setAttribute('data-notebook-width', notebookWidth);

            // --- optional header shortcuts ---
            this._fitHeaderShortcuts();
            this._installHeaderFitObservers();

            // --- optional Android landscape fullscreen ---
            this._watchLandscapeStatusBar();
            this._syncLandscapeStatusBar();

            // --- theme ---
            const theme = this.safeMode() ? DEFAULT_THEME : this.getTheme();
            const custom = theme === 'custom' ? this.getCustomTheme() : null;

            // Clear any previously applied custom variables first, or switching
            // from a custom theme back to a built-in one would leave them behind.
            for (const key of THEMEABLE) root.style.removeProperty(key);

            if (custom) {
                // A custom theme sits on top of a built-in base, so a partial
                // theme overriding two colours still yields a coherent UI.
                root.setAttribute('data-theme', this._resolveTheme(
                    BUILTIN_THEMES.includes(custom.base) ? custom.base : 'dark'));
                for (const [k, v] of Object.entries(custom.vars || {})) {
                    if (THEMEABLE.includes(k) && this._isColour(v)) {
                        root.style.setProperty(k, v);
                    }
                }
            } else {
                root.setAttribute('data-theme', this._resolveTheme(theme));
            }

            this._applyCustomCss();
            this._syncStatusBarStyle();
            this._watchSystemTheme(theme === 'auto');
        }

        /**
         * Hide only Android's STATUS bar, never its navigation/gesture bar.
         * SystemBars is bundled with Capacitor 8 and needs no Android runtime
         * permission.  The preference is deliberately explicit: Never (the
         * default), In landscape (the bar returns in portrait) or Always.
         * With the bar hidden, the auto top allowance collapses on its own:
         * Capacitor's SystemBars re-injects --safe-area-inset-top from the
         * visible system bars (a display cutout still counts).
         */
        _landscapeStatusTarget() {
            const mode = this.getStatusBarMode();
            const enabled = mode !== 'never';
            // Read the viewport itself rather than trusting delivery timing of
            // the MediaQueryList change event. During a fast rotation Chromium
            // can update these dimensions before that event reaches us.
            const landscape = Number.isFinite(window.innerWidth)
                && Number.isFinite(window.innerHeight)
                ? window.innerWidth > window.innerHeight
                : !!(this._landscapeQuery && this._landscapeQuery.matches);
            const shouldHide = mode === 'always' || (mode === 'landscape' && landscape);
            // Portrait with the preference enabled must repair native state
            // left hidden by a prior landscape/activity instance. With the
            // preference off, however, SciREPL only restores a bar it may have
            // hidden itself; default-off startup therefore makes no native call.
            const shouldShow = !shouldHide && (enabled || this._systemBarMayBeHidden);
            return shouldHide ? 'hidden' : shouldShow ? 'shown' : null;
        }

        _syncLandscapeStatusBar(force = false) {
            if (!this.supportsLandscapeStatusBar()) return;
            if (!this._landscapeQuery && window.matchMedia) {
                this._landscapeQuery = window.matchMedia('(orientation: landscape)');
            }
            const target = this._landscapeStatusTarget();

            if (!target) {
                // Invalidate a hide/show that is still waiting in the queue.
                // An already-dispatched hide sets _systemBarMayBeHidden before
                // reaching here and therefore takes the restoration path above.
                this._endStatusBarRevealHold();
                if (this._systemBarTarget !== null) {
                    this._systemBarTarget = null;
                    this._systemBarRevision += 1;
                }
                return;
            }
            if (!force && target === this._systemBarTarget) return;
            // A forced sync (orientation, resume, preference change, the end
            // of a hold) or a new target settles the bar now: a reveal hold in
            // progress is over, and so is its scrim (a hide keeps a scrim that
            // is already waiting for the bar to go).
            this._endStatusBarRevealHold(target === 'hidden');

            this._systemBarTarget = target;
            if (target === 'hidden') {
                this._lastStatusBarHideAt = performance.now();
                this._lastStatusBarHideDeferred = false;
                // This hide is newer than any signal the echo guard dropped,
                // so it already covers that signal.
                clearTimeout(this._reshowDeferTimer);
                this._reshowDeferTimer = null;
            }
            const revision = ++this._systemBarRevision;
            this._systemBarQueue = this._systemBarQueue
                .catch(() => undefined)
                .then(async () => {
                    // A newer orientation/preference event superseded this
                    // request while it waited behind the previous native call.
                    if (revision !== this._systemBarRevision
                            || target !== this._systemBarTarget) return;

                    // Media-query notification can lag the viewport itself.
                    // Reconcile instead of dispatching an action computed for
                    // the orientation the device has already left.
                    if (target !== this._landscapeStatusTarget()) {
                        this._syncLandscapeStatusBar(true);
                        return;
                    }

                    let timer = null;
                    const call = Promise.resolve()
                        .then(() => {
                            // Resolve the plugin at dispatch time: a WebView
                            // teardown can remove the proxy after support was
                            // checked but before this queue slot runs.
                            const bars = window.Capacitor?.Plugins?.SystemBars;
                            const action = target === 'hidden' ? bars?.hide : bars?.show;
                            if (typeof action !== 'function') {
                                throw new Error('SystemBars plugin became unavailable');
                            }
                            if (target === 'hidden') this._systemBarMayBeHidden = true;
                            return action.call(bars, { bar: 'StatusBar' });
                        })
                        .then(
                            () => ({ ok: true }),
                            error => ({ ok: false, error })
                        );
                    const timeout = new Promise(resolve => {
                        timer = setTimeout(() => resolve({ timeout: true }),
                            this._systemBarCallTimeoutMs);
                    });
                    const result = await Promise.race([call, timeout]);
                    if (timer !== null) clearTimeout(timer);

                    if (result.timeout) {
                        // The native operation may still complete later, but
                        // this bounded queue slot lets the newest revision run.
                        // `call` already maps rejection, so a late result cannot
                        // become an unhandled promise rejection.
                        return;
                    }
                    if (!result.ok) {
                        if (revision === this._systemBarRevision) {
                            this._systemBarTarget = null;
                        }
                        console.warn('[appearance] Could not update Android status bar:',
                            result.error);
                        return;
                    }
                    // Only the currently desired successful show relinquishes
                    // ownership. A stale completion cannot erase knowledge of
                    // a newer hide that still needs a future restoration.
                    if (revision === this._systemBarRevision && target === 'shown') {
                        this._systemBarMayBeHidden = false;
                    }
                });
        }

        _watchLandscapeStatusBar() {
            if (!this.supportsLandscapeStatusBar() || this._landscapeStatusWatchInstalled) return;
            this._landscapeStatusWatchInstalled = true;
            if (!this._landscapeQuery && window.matchMedia) {
                this._landscapeQuery = window.matchMedia('(orientation: landscape)');
            }
            this._onLandscapeStatusChange = () => this._syncLandscapeStatusBar(true);
            if (this._landscapeQuery) {
                if (this._landscapeQuery.addEventListener) {
                    this._landscapeQuery.addEventListener('change', this._onLandscapeStatusChange);
                } else if (this._landscapeQuery.addListener) {
                    this._landscapeQuery.addListener(this._onLandscapeStatusChange);
                }
            }
            this._onStatusVisibility = () => {
                if (document.visibilityState !== 'visible') return;
                // Returning to SciREPL: prompt, like focus and resume.
                this._lastPromptSignalAt = performance.now();
                this._syncLandscapeStatusBar(true);
            };
            document.addEventListener('visibilitychange', this._onStatusVisibility);
            this._watchStatusBarReshow();
        }

        /**
         * A swipe from the top re-shows Android's status bar for good, not
         * for a moment: Capacitor 8's SystemBars.hide() calls
         * WindowInsetsControllerCompat.hide(statusBars()) and never sets
         * BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE (API 30+ keeps the default,
         * persistent reveal; below 30 androidx sets only
         * SYSTEM_UI_FLAG_FULLSCREEN, which a swipe clears). So while the mode
         * wants the bar hidden, SciREPL re-applies the hide on several cheap
         * signals, none of them sufficient alone. They come in two kinds.
         *
         * REVEAL signals mean the user brought the bar back on purpose, so
         * it is held up for STATUS_BAR_REVEAL_HOLD_MS (5 s) to be read
         * (_holdStatusBarReveal), with a scrim behind it on edge-to-edge:
         *   - --safe-area-inset-top grows (SystemBars injects it only on
         *     API 35+, and a cutout can keep it unchanged);
         *   - window resize / visualViewport resize (a non-edge-to-edge
         *     WebView shrinks when the bar returns);
         *   - a touch near the top edge.
         * PROMPT signals mean the user came back to SciREPL, so the bar is
         * hidden again after the short debounce and any hold is cut short:
         *   - window focus (pulling the shade blurs the window);
         *   - App 'resume' (visibilitychange and orientation already re-sync
         *     at once in _watchLandscapeStatusBar, as does the initial apply).
         * A reveal signal within a second of a prompt signal is part of that
         * return (the app switcher's resize), not a swipe, and stays prompt.
         *
         * No polling and no loop: each signal is an event; prompt signals
         * share one trailing-debounced timer, reveals share one hold timer
         * that later reveals restart at most STATUS_BAR_REVEAL_MAX_RESTARTS
         * times, and both end in the revisioned native queue. A signal other
         * than a grown inset is ignored when a hide was requested within the
         * last second (the resize that SciREPL's own hide causes, or the one
         * an orientation change's immediate re-sync already covers), except
         * for one deferred re-check after that second (_deferStatusBarRehide).
         * A hide of an already hidden bar is a no-op natively.
         */
        _watchStatusBarReshow() {
            if (this._reshowWatchInstalled) return;
            this._reshowWatchInstalled = true;
            this._lastInsetTop = this._statusBarInsetTop();
            const onInset = () => {
                const now = this._statusBarInsetTop();
                const grew = now > this._lastInsetTop + 0.5;
                this._lastInsetTop = now;
                if (this._statusBarScrim) this._sizeStatusBarScrim(now);
                // Only while SciREPL's own last request was a hide: the inset
                // SciREPL's own show raises is not a swipe. A grown inset is
                // never an echo of SciREPL's own hide (a hide lowers it), so
                // it bypasses the one-second cover, and it is the one signal
                // that proves the bar now draws over the app (the scrim).
                if (grew && this._systemBarTarget === 'hidden') {
                    this._holdStatusBarReveal(true);
                }
            };
            if (typeof MutationObserver === 'function') {
                new MutationObserver(onInset).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
            }
            const reveal = () => { onInset(); this._holdStatusBarReveal(false); };
            const prompt = () => {
                this._lastPromptSignalAt = performance.now();
                this._endStatusBarRevealHold();
                this._scheduleStatusBarRehide();
            };
            window.addEventListener('resize', reveal);
            window.visualViewport?.addEventListener?.('resize', reveal);
            window.addEventListener('focus', prompt);
            const app = window.Capacitor?.Plugins?.App;
            if (app && typeof app.addListener === 'function') {
                try {
                    Promise.resolve(app.addListener('resume', prompt)).catch(() => undefined);
                } catch (_) { /* resume is one signal among several */ }
            }
            window.addEventListener('pointerdown', (event) => {
                const edge = Math.max(48, this._lastInsetTop || 0);
                if (event.clientY <= edge) this._holdStatusBarReveal(false);
            }, { capture: true, passive: true });
        }

        _statusBarInsetTop() {
            return parseFloat(getComputedStyle(document.documentElement)
                .getPropertyValue('--safe-area-inset-top')) || 0;
        }

        /**
         * A reveal signal: keep the bar up for the hold, then hide it once.
         * `certain` (the inset grew) bypasses the echo guard and shows the
         * scrim. Bounded: signals within a second of the hold's start are the
         * same reveal, and later ones restart it at most
         * STATUS_BAR_REVEAL_MAX_RESTARTS times. No native call until it ends.
         */
        _holdStatusBarReveal(certain) {
            if (this._landscapeStatusTarget() !== 'hidden') return;
            const now = performance.now();
            // Returning to SciREPL (resume, focus) hides promptly; a resize
            // that comes with it is part of the return, not a swipe.
            if (now - this._lastPromptSignalAt < this._statusBarRehideCoverMs) {
                this._scheduleStatusBarRehide(this._statusBarRehideDebounceMs, certain);
                return;
            }
            // The resize SciREPL's own hide causes is not a reveal: the echo
            // guard drops it, with its one deferred re-check per hide.
            const sinceHide = now - this._lastStatusBarHideAt;
            if (!certain && !this._revealHoldTimer && sinceHide < this._statusBarRehideCoverMs) {
                this._deferStatusBarRehide(this._statusBarRehideCoverMs - sinceHide);
                return;
            }
            if (certain) this._showStatusBarScrim();
            if (this._revealHoldTimer) {
                if (!certain) {
                    // Uncertain signals (a header tap counts as a top-edge
                    // touch) restart the hold a bounded number of times.
                    if (now - this._revealHoldStartedAt < this._statusBarRehideCoverMs
                            || this._revealHoldRestarts >= STATUS_BAR_REVEAL_MAX_RESTARTS) return;
                    this._revealHoldRestarts += 1;
                } else if (!this._revealHoldCertain) {
                    // A real swipe (the inset grew) during a hold that taps
                    // started gets its full hold and a fresh budget.
                    this._revealHoldRestarts = 0;
                }
                // A grown inset always restarts the hold. Self-limiting: the
                // inset can grow at most once per hide.
                clearTimeout(this._revealHoldTimer);
                this._revealHoldCertain = this._revealHoldCertain || certain;
            } else {
                this._revealHoldRestarts = 0;
                this._revealHoldCertain = certain;
            }
            this._revealHoldStartedAt = now;
            this._revealHoldTimer = setTimeout(() => {
                this._revealHoldTimer = null;
                this._revealHoldCertain = false;
                if (this._landscapeStatusTarget() !== 'hidden') {
                    this._removeStatusBarScrim();
                    return;
                }
                // Keep the scrim until the bar has actually gone (the inset
                // drops), so the icons never sit over bare content.
                this._releaseStatusBarScrimOnHide();
                this._syncLandscapeStatusBar(true);
            }, this._statusBarRevealHoldMs);
        }

        /**
         * Cancel a reveal hold (the bar is being settled some other way).
         * With `hiding`, a scrim already waiting for the hold's hide stays
         * until the inset drops (or its fallback timer fires).
         */
        _endStatusBarRevealHold(hiding = false) {
            if (this._revealHoldTimer) {
                clearTimeout(this._revealHoldTimer);
                this._revealHoldTimer = null;
                this._revealHoldCertain = false;
            }
            if (hiding && this._statusBarScrimTimer) return;
            this._removeStatusBarScrim();
        }

        /**
         * While a revealed status bar draws over the app (edge-to-edge: the
         * WebView reports a top inset), a band in the header colour sits
         * behind it so the clock and icons stay readable. Where the bar has
         * its own background (no inset), nothing is drawn. The icons follow
         * the app theme too (_syncStatusBarStyle), so they contrast with it.
         */
        _showStatusBarScrim() {
            const inset = this._statusBarInsetTop();
            if (!(inset > 0) || !document.body) return;
            // The bar came back while a scrim was waiting for it to go.
            clearTimeout(this._statusBarScrimTimer);
            this._statusBarScrimTimer = null;
            if (!this._statusBarScrim) {
                const scrim = document.createElement('div');
                scrim.className = 'status-bar-scrim';
                scrim.setAttribute('aria-hidden', 'true');
                document.body.appendChild(scrim);
                this._statusBarScrim = scrim;
                // Next frame, so the opacity transition runs.
                requestAnimationFrame(() => {
                    if (this._statusBarScrim === scrim) scrim.classList.add('is-visible');
                });
            }
            this._sizeStatusBarScrim(inset);
        }

        /** The hold's hide is on its way: drop the scrim once the inset
         *  falls, or after one native-call timeout if it never does. */
        _releaseStatusBarScrimOnHide() {
            if (!this._statusBarScrim) return;
            clearTimeout(this._statusBarScrimTimer);
            this._statusBarScrimTimer = setTimeout(() => {
                this._statusBarScrimTimer = null;
                this._removeStatusBarScrim();
            }, this._systemBarCallTimeoutMs);
        }

        _sizeStatusBarScrim(inset) {
            if (!this._statusBarScrim) return;
            const prev = parseFloat(this._statusBarScrim.style.blockSize) || 0;
            // Waiting for the hide: any fall of the inset means it happened
            // (a display cutout can keep part of it).
            if (inset <= 0 || (this._statusBarScrimTimer && inset < prev)) {
                this._removeStatusBarScrim();
                return;
            }
            this._statusBarScrim.style.blockSize = `${inset}px`;
        }

        _removeStatusBarScrim() {
            clearTimeout(this._statusBarScrimTimer);
            this._statusBarScrimTimer = null;
            const scrim = this._statusBarScrim;
            if (!scrim) return;
            this._statusBarScrim = null;
            const reduce = window.matchMedia
                && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            if (reduce || !scrim.classList.contains('is-visible')) {
                scrim.remove();
                return;
            }
            // Fade out (the CSS transition), then leave the DOM.
            scrim.classList.remove('is-visible');
            scrim.classList.add('is-leaving');
            setTimeout(() => scrim.remove(), 140);
        }

        /**
         * Status-bar icons follow the app theme, not the system one: dark
         * app colours get light icons. SystemBars.setStyle 'DARK' means a
         * dark bar background, so light icons (setAppearanceLightStatusBars
         * false); 'LIGHT' means dark icons. The tone is read from the
         * resolved --bg-secondary (the header and scrim colour), so built-in,
         * auto and custom themes, and custom CSS, are all covered. Only on
         * Android, through the native queue, and only when it changes.
         */
        _syncStatusBarStyle() {
            if (!this.supportsLandscapeStatusBar()) return;
            const bars = window.Capacitor?.Plugins?.SystemBars;
            if (typeof bars?.setStyle !== 'function') return;
            const style = this._statusBarStyleForTheme();
            if (style === this._systemBarStyle) return;
            this._systemBarStyle = style;
            this._systemBarQueue = this._systemBarQueue
                .catch(() => undefined)
                .then(async () => {
                    if (style !== this._systemBarStyle) return; // superseded
                    let timer = null;
                    const call = Promise.resolve()
                        .then(() => {
                            const plugin = window.Capacitor?.Plugins?.SystemBars;
                            if (typeof plugin?.setStyle !== 'function') {
                                throw new Error('SystemBars plugin became unavailable');
                            }
                            return plugin.setStyle({ style, bar: 'StatusBar' });
                        })
                        .then(() => ({ ok: true }), error => ({ ok: false, error }));
                    const timeout = new Promise(resolve => {
                        timer = setTimeout(() => resolve({ timeout: true }),
                            this._systemBarCallTimeoutMs);
                    });
                    const result = await Promise.race([call, timeout]);
                    if (timer !== null) clearTimeout(timer);
                    if (!result.timeout && !result.ok) {
                        // Let the next apply() retry.
                        if (style === this._systemBarStyle) this._systemBarStyle = null;
                        console.warn('[appearance] Could not set Android status-bar style:',
                            result.error);
                    }
                });
        }

        _statusBarStyleForTheme() {
            const raw = getComputedStyle(document.documentElement)
                .getPropertyValue('--bg-secondary').trim();
            const rgb = this._parseRgb(raw);
            if (!rgb) {
                return document.documentElement.getAttribute('data-theme') === 'light' ? 'LIGHT' : 'DARK';
            }
            const lin = (c) => {
                const v = c / 255;
                return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
            };
            const luminance = 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
            // Above ~0.18, dark icons contrast better than white ones.
            return luminance > 0.179 ? 'LIGHT' : 'DARK';
        }

        /**
         * Any colour the CSS parser accepts → sRGB [r, g, b] (0–255), or null.
         *
         * Normalized by painting it: a 1×1 canvas filled with the colour and
         * read back gives sRGB bytes whatever the syntax (hex, named, rgb(),
         * hsl(), hwb(), lab(), lch(), oklab(), oklch(), color()), with wide
         * gamut clamped. Matching the fillStyle string instead missed every
         * syntax the canvas serializes as written, so color(srgb 1 1 1) or
         * oklch(100% 0 0) fell back to the dark-theme guess: white icons on
         * a white bar. An engine whose canvas rejects a syntax gets a second
         * try through a probe element's computed colour.
         */
        _parseRgb(value) {
            if (!value) return null;
            try {
                if (window.CSS && typeof CSS.supports === 'function'
                        && !CSS.supports('color', value)) return null;
                if (this._colourCtx === undefined) {
                    const canvas = document.createElement('canvas');
                    canvas.width = 1;
                    canvas.height = 1;
                    this._colourCtx = canvas.getContext('2d', { willReadFrequently: true }) || null;
                }
                const ctx = this._colourCtx;
                const paint = (colour) => {
                    if (!ctx || !colour) return null;
                    // Two different sentinels: an accepted colour replaces
                    // both identically; a rejected one leaves them unchanged.
                    ctx.fillStyle = '#000000';
                    ctx.fillStyle = colour;
                    const first = String(ctx.fillStyle);
                    ctx.fillStyle = '#ffffff';
                    ctx.fillStyle = colour;
                    if (String(ctx.fillStyle) !== first) return null;
                    ctx.clearRect(0, 0, 1, 1);
                    ctx.fillRect(0, 0, 1, 1);
                    const px = ctx.getImageData(0, 0, 1, 1).data;
                    return px[3] === 0 ? null : [px[0], px[1], px[2]];
                };
                let rgb = paint(value);
                if (!rgb && document.documentElement) {
                    const probe = document.createElement('span');
                    probe.style.color = value;
                    document.documentElement.appendChild(probe);
                    const resolved = getComputedStyle(probe).color;
                    probe.remove();
                    if (resolved && resolved !== value) rgb = paint(resolved);
                    if (!rgb) {
                        const m = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i.exec(resolved || '');
                        if (m) rgb = [m[1], m[2], m[3]].map((c) => Math.round(Math.min(1, Math.max(0, Number(c))) * 255));
                    }
                    if (!rgb) {
                        const m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(resolved || '');
                        if (m) rgb = [Number(m[1]), Number(m[2]), Number(m[3])];
                    }
                }
                return rgb;
            } catch (_) { /* fall back to data-theme */ }
            return null;
        }

        _scheduleStatusBarRehide(delay = this._statusBarRehideDebounceMs, certain = false) {
            if (this._landscapeStatusTarget() !== 'hidden') return;
            clearTimeout(this._reshowTimer);
            this._reshowCertain = !!(certain || (this._reshowTimer && this._reshowCertain));
            this._reshowTimer = setTimeout(() => {
                const sure = this._reshowCertain;
                this._reshowTimer = null;
                this._reshowCertain = false;
                if (this._landscapeStatusTarget() !== 'hidden') return;
                // A reveal hold that began meanwhile owns the timing.
                if (this._revealHoldTimer) return;
                const sinceHide = performance.now() - this._lastStatusBarHideAt;
                if (!sure && sinceHide < this._statusBarRehideCoverMs) {
                    this._deferStatusBarRehide(this._statusBarRehideCoverMs - sinceHide);
                    return;
                }
                this._syncLandscapeStatusBar(true);
            }, delay);
        }

        /**
         * The echo guard cannot tell the resize SciREPL's own hide causes
         * from a genuine re-show that lands inside the same second, so a
         * dropped signal gets one re-check just after the window. SystemBars
         * offers no visibility query, so the re-check hides once. Bounded:
         * at most one pending re-check; a newer hide request cancels it (it
         * already covers the signal); and a signal dropped in the window of a
         * deferred hide does not arm another, so it never chains.
         */
        _deferStatusBarRehide(remaining) {
            if (this._reshowDeferTimer || this._lastStatusBarHideDeferred) return;
            this._reshowDeferTimer = setTimeout(() => {
                this._reshowDeferTimer = null;
                if (this._landscapeStatusTarget() !== 'hidden') return;
                // A reveal hold that began meanwhile owns the timing.
                if (this._revealHoldTimer) return;
                this._syncLandscapeStatusBar(true);
                this._lastStatusBarHideDeferred = true;
            }, Math.max(0, remaining) + 50);
        }

        /**
         * Decide which optional buttons are on screen right now.
         *
         * `always` and `never` are settings; `auto` is a measurement. Show
         * every candidate first, then drop `auto` ones from the lowest
         * priority up until the header stops wrapping. Two or three reflows
         * at most, and only when something actually changed.
         */
        _fitHeaderShortcuts() {
            const bar = document.querySelector('.header-right');
            if (!bar || this._fittingShortcuts) return;
            this._fittingShortcuts = true;
            // The observers below stay attached throughout. Detaching and
            // re-observing here looks tidy but re-observing a ResizeObserver
            // target schedules a fresh INITIAL delivery every pass, which
            // queues another pass forever (~60 idle fits/s). Attached, the
            // worst case is one bounded extra pass: this pass only mutates
            // the shortcut buttons, never the selector's subtree, so the
            // MutationObserver stays silent, and the ResizeObserver only
            // fires when the selector's box actually changed — after which
            // the extra pass changes nothing and everything goes quiet.
            try {
                const auto = [];
                for (const spec of this.presentShortcuts()) {
                    const mode = this.getShortcutMode(spec.name);
                    if (mode === 'never') { this._showHeaderShortcut(spec.id, false); continue; }
                    this._showHeaderShortcut(spec.id, true);
                    if (mode === 'auto') auto.push(spec);
                }
                const order = this.getShortcutPriority();
                auto.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
                for (let i = auto.length - 1; i >= 0 && this._headerCrowded(bar); i--) {
                    this._showHeaderShortcut(auto[i].id, false);
                }
                // Record what the measurement decided, so the Appearance panel
                // can say "hidden — no room" rather than looking broken.
                bar.dataset.shortcutsDropped = String(
                    auto.filter(s => {
                        const el = document.getElementById(s.id);
                        return el && el.classList.contains('header-shortcut-hidden');
                    }).length);
            } finally {
                this._fittingShortcuts = false;
            }
        }

        /** The header is crowded when the optional buttons make it wrap OR when
         *  they squeeze a sibling badly enough that its content spills into
         *  them. Both are "there is not room", and only the second was missing. */
        _headerCrowded(bar) {
            return this._headerWraps(bar) || this._headerCollides(bar);
        }

        /**
         * True when the notebook selector's CONTENT reaches into the right-hand
         * controls.
         *
         * The selector is a flex sibling: as the right group grows it is
         * squeezed — 30px at 411px with a second notebook — while its buttons
         * keep their size and simply overflow, so nothing about its own box
         * changes and a size observer never fires. The result is a Delete
         * button whose centre hit-tests to Search. Giving the shortcuts back
         * lets the selector have its width again, which is why dropping a
         * low-priority `auto` candidate genuinely fixes it here.
         *
         * Rectangle intersection rather than left/right comparisons, so this
         * reads the same in RTL, where the two groups swap sides.
         */
        _headerCollides(bar) {
            const selector = document.getElementById('notebook-selector-container');
            if (!selector) return false;
            let left = Infinity;
            let right = -Infinity;
            for (const child of selector.querySelectorAll('*')) {
                if (child.offsetParent === null) continue;
                const box = child.getBoundingClientRect();
                if (box.width <= 0) continue;
                left = Math.min(left, box.left);
                right = Math.max(right, box.right);
            }
            if (right === -Infinity) return false;
            const group = bar.getBoundingClientRect();
            // 1px of slack: adjacent boxes may share an edge without overlapping.
            return right > group.left + 1 && left < group.right - 1;
        }

        /** The group wraps when it is taller than its tallest child. */
        _headerWraps(bar) {
            let tallest = 0;
            for (const el of bar.children) {
                if (el.offsetParent === null) continue;
                tallest = Math.max(tallest, el.getBoundingClientRect().height);
            }
            return tallest > 0 && bar.getBoundingClientRect().height > tallest + 2;
        }

        _installHeaderFitObservers() {
            if (this._fitObserversInstalled) return;
            this._fitObserversInstalled = true;
            let queued = false;
            const refit = () => {
                if (queued) return;
                queued = true;
                requestAnimationFrame(() => { queued = false; this._fitHeaderShortcuts(); });
            };
            // Rotation is the case this feature exists for; resize covers a
            // desktop window and the on-screen keyboard, and a locale change
            // can lengthen the status badge enough to matter.
            window.addEventListener('resize', refit);
            window.addEventListener('orientationchange', refit);
            document.addEventListener('i18n:changed', refit);
            // The landscape composer's header restore control appears and
            // disappears with the collapsed state (composer_collapse.js).
            document.addEventListener('scirepl:header-controls-changed', refit);

            // The header also changes width on its own: the status badge grows
            // from "ready" to "loading ClojureScript…" and shrinks back, and the
            // notebook selector grows as notebooks are added or renamed. Both
            // change how much room the shortcuts have, in both directions.
            //
            // Deliberately NOT observing .header-right: hiding a button changes
            // its size, which would re-enter this and could oscillate. These two
            // sources change independently of the fit, so watching them cannot
            // feed back.
            const badge = document.getElementById('status-badge');
            if (badge && typeof MutationObserver === 'function') {
                new MutationObserver(refit).observe(badge, {
                    childList: true, characterData: true, subtree: true,
                });
            }
            const selector = document.getElementById('notebook-selector-container');
            if (selector) {
                // Content, not just size: adding, removing or renaming a
                // notebook changes what the selector needs without changing the
                // box it is allowed to occupy, so a ResizeObserver alone never
                // fires for the case that actually collides.
                if (typeof MutationObserver === 'function') {
                    this._selectorObserver = new MutationObserver(refit);
                    this._selectorObserver.observe(selector, {
                        childList: true, subtree: true, characterData: true, attributes: true,
                    });
                }
                if (typeof ResizeObserver === 'function') {
                    this._selectorSizeObserver = new ResizeObserver(refit);
                    this._selectorSizeObserver.observe(selector);
                }
            }
        }

        _showHeaderShortcut(id, show) {
            const button = document.getElementById(id);
            if (!button) return;
            button.classList.toggle('header-shortcut-hidden', !show);
            button.setAttribute('aria-hidden', show ? 'false' : 'true');
            button.tabIndex = show ? 0 : -1;
            // The header buttons are one Tab stop with arrows between them
            // (keyboard_focus.js): let that group set the Tab stop again.
            if (button.parentElement && button.parentElement.__sciRoving) button.parentElement.__sciRoving.sync();
            // Formula's header button is also the palette's toggle/close
            // control. If it is hidden while the palette is open, close the
            // palette first so no floating UI is left without its control.
            if (id === 'math-mode-btn' && !show) {
                if (window.mathMode && window.mathMode.setOpen) {
                    window.mathMode.setOpen(false);
                } else {
                    button.classList.remove('active');
                    const palette = document.getElementById('math-palette');
                    if (palette) palette.classList.add('hidden');
                }
            }
        }

        /**
         * Advanced escape hatch: raw CSS, in its own <style> element so it can be
         * replaced or removed cleanly. Deliberately last, so it wins.
         *
         * This is genuinely unrestricted and can make the UI unusable — which is
         * why the dialog warns, keeps it collapsed, and offers a reset. It is not
         * a security boundary: notebook code already shares this realm, so CSS
         * here grants nothing that was not already reachable.
         */
        _applyCustomCss() {
            let el = document.getElementById('appearance-custom-css');
            const css = this.safeMode() ? '' : this.getCustomCss();
            if (!css.trim()) {
                if (el) el.remove();
                return;
            }
            if (!el) {
                el = document.createElement('style');
                el.id = 'appearance-custom-css';
                document.head.appendChild(el);
            }
            el.textContent = css;

            // The CSS is applied above (before first paint, so no flash). But the
            // escape-path check must NOT run while the app's own loading overlay
            // still covers the UI: elementFromPoint would see the overlay and
            // mistake it for a user lockout, quarantining harmless CSS on every
            // reload. Defer the check until the overlay clears; validate now
            // otherwise (e.g. an edit from the dialog, when loading is long done).
            if (this._loadingOverlayActive()) {
                this._deferEscapeCheck();
            } else {
                this._runEscapeCheck(css, el, true);
            }
        }

        /**
         * Roll back custom CSS if it broke the way back to Appearance. Kept
         * separate from application so it can run later, once the app is in its
         * normal interactive state rather than mid-load.
         */
        _runEscapeCheck(css, el, followUp) {
            el = el || document.getElementById('appearance-custom-css');
            if (!el) return;
            if (this._escapeHatchIntact()) {
                // Schedule the two delayed re-checks ONCE, from the initial call
                // only. A delayed re-check that re-scheduled would loop forever
                // (~900ms hit-test churn) for perfectly good CSS.
                if (followUp) this._scheduleDelayedRecheck();
                return;
            }
            el.remove();
            localStorage.setItem(KEYS.quarantinedCss, css);
            localStorage.removeItem(KEYS.customCss);
            this._announceQuarantine();
        }

        /** Is the app's loading overlay currently covering the UI? */
        _loadingOverlayActive() {
            const o = document.getElementById('loading-overlay');
            if (!o || o.classList.contains('hidden')) return false;
            const cs = getComputedStyle(o);
            return cs.display !== 'none' && cs.visibility !== 'hidden'
                && parseFloat(cs.opacity) >= 0.1;
        }

        /** Run the escape check once the loading overlay has gone. */
        _deferEscapeCheck() {
            if (this._escapeCheckObserver) return;
            const finish = () => {
                if (this._loadingOverlayActive() || this._escapeCheckDone) return;
                this._escapeCheckDone = true;
                this._escapeCheckObserver.disconnect();
                this._escapeCheckObserver = null;
                clearInterval(this._escapeCheckPoll);
                const css = this.getCustomCss();
                const el = document.getElementById('appearance-custom-css');
                if (css.trim() && el) this._runEscapeCheck(css, el, true);
            };
            this._escapeCheckObserver = new MutationObserver(finish);
            const o = document.getElementById('loading-overlay');
            if (o) this._escapeCheckObserver.observe(o, {
                attributes: true, attributeFilter: ['class', 'style'],
            });
            // Fallback for engines/paths where the overlay is removed rather than
            // class-toggled, or MutationObserver is unavailable.
            this._escapeCheckPoll = setInterval(finish, 250);
        }

        /**
         * Is the whole way back to this dialog still usable?
         *
         * The route is menu button → menu → Appearance button → dialog. Checking
         * only the menu button missed CSS that hides the menu itself or the
         * Appearance entry, or drops a full-screen overlay over the button while
         * leaving the button's own box intact. So this walks the path: the menu
         * button must be visible AND not covered, and the menu is briefly opened
         * (invisibly, and restored in the same synchronous frame so nothing
         * paints) to confirm the Appearance entry still renders.
         */
        _escapeHatchIntact() {
            // A rule fine this frame but animating the path away later would pass
            // a one-frame check and then lock the user out.
            if (this._pathHasHidingAnimation()) return false;

            const btn = document.getElementById('menu-btn');
            if (!btn) return true;              // nothing rendered yet; not our call
            // The menu button must be usable AND not painted over by a NON-app
            // element. The app's own chrome — an open Appearance dialog, the menu
            // itself, the loading overlay — is dismissible and does not count; a
            // user's full-screen overlay does. Without this, applying CSS through
            // the visibly-open dialog quarantined it, because the dialog covers
            // the header.
            if (!this._elementUsable(btn, { coverage: true })) return false;

            // The deeper path: the menu must open and show a usable Appearance
            // entry, and the Appearance dialog must be showable. Each is probed
            // independently (not stacked), with transitions disabled so the
            // opacity read is the settled target rather than a mid-fade 0 — while
            // still catching a user's own opacity:0, which has no transition to 1.
            const menu = document.getElementById('menu-modal');
            const appBtn = document.getElementById('btn-appearance');
            const dialog = document.getElementById('appearance-modal');

            if (menu && appBtn) {
                const ok = this._withProbeOpen(menu, () =>
                    this._elementUsable(menu, {})
                    // The Appearance entry may sit below the fold of a scrollable
                    // menu — that is reachable, not lost. Scroll it into view for
                    // the measurement. Coverage here is STRICT (no app-chrome
                    // exemption): the only thing that can legitimately cover the
                    // entry inside the open menu is a hostile pseudo-element on
                    // the menu's own content, which is exactly the attack.
                    && this._revealInScroll(appBtn, () =>
                        this._elementUsable(appBtn, { coverage: true })));
                if (!ok) return false;
            }
            if (dialog) {
                const ok = this._withProbeOpen(dialog, () => {
                    if (!this._elementUsable(dialog, {})) return false;
                    // A dialog that opens but offers no usable recovery PATH is
                    // still a lockout. Recovery is either Reset (one control), or
                    // editing (the textarea AND Apply together). Any single other
                    // control — Apply without the textarea, the textarea without
                    // Apply — is not a way out.
                    const usable = (id) => {
                        const el = document.getElementById(id);
                        return !!el && this._revealInScroll(el, () => this._elementUsable(el, {}));
                    };
                    // Reset is always visible in the dialog; the editor and Apply
                    // live in a collapsed <details>. Expanding Advanced is part of
                    // the recovery path, so open it for the measurement (restored
                    // in the same synchronous frame).
                    const editor = document.getElementById('appearance-custom-css-input');
                    const details = editor && editor.closest('details');
                    const wasOpen = details ? details.open : null;
                    if (details) details.open = true;
                    const canEdit = usable('appearance-custom-css-input') && usable('appearance-css-apply');
                    if (details) details.open = wasOpen;
                    return usable('appearance-reset') || canEdit;
                });
                if (!ok) return false;
            }
            return true;
        }

        /**
         * Scroll `el` into view within any scrollable ancestor, run `measure`,
         * then restore the scroll positions — all synchronously, so a control
         * that is reachable only by scrolling is judged reachable rather than
         * off-screen. Handles the 844x390 landscape case where the Appearance
         * entry begins below the menu's viewport.
         */
        _revealInScroll(el, measure) {
            const saved = [];
            let node = el.parentElement;
            while (node && node !== document.body) {
                if (node.scrollHeight > node.clientHeight + 1
                    || node.scrollWidth > node.clientWidth + 1) {
                    saved.push([node, node.scrollTop, node.scrollLeft]);
                }
                node = node.parentElement;
            }
            try {
                if (typeof el.scrollIntoView === 'function') {
                    el.scrollIntoView({ block: 'center', inline: 'center' });
                }
                return measure();
            } finally {
                for (const [n, top, left] of saved) { n.scrollTop = top; n.scrollLeft = left; }
            }
        }

        /**
         * Reveal a modal for measurement and restore it in the same synchronous
         * frame (no paint). Transitions are disabled so a just-un-hidden modal
         * reports its settled opacity, not the transition's momentary 0. Other
         * dialogs must not mask a covering pseudo-element during hit-testing.
         */
        _withProbeOpen(modal, measure) {
            const saved = ['class', 'style', 'inert'].map((name) => [name, modal.getAttribute(name)]);
            const isolated = [];
            const settled = [];
            const focused = document.activeElement;
            try {
                for (const other of document.querySelectorAll('.modal')) {
                    if (other === modal || other.contains(modal) || modal.contains(other)) continue;
                    isolated.push([other, other.getAttribute('inert')]);
                    // Unlike display:none, inert removes a dialog from hit
                    // testing without cancelling/restarting its animations.
                    other.inert = true;
                }
                modal.classList.remove('hidden');
                modal.style.transition = 'none';
                // Hidden modals are inert (see installModalInert). The target,
                // unlike the isolated dialogs, must accept the probe's hit test.
                modal.inert = false;
                for (const content of modal.querySelectorAll(':scope > .modal-content')) {
                    if (typeof content.getAnimations !== 'function') continue;
                    for (const anim of content.getAnimations({ subtree: false })) {
                        if (!this._isBuiltinModalSlide(anim, content)) continue;
                        settled.push([anim, anim.currentTime]);
                        // The transient transform creates a containing block
                        // for fixed ::after overlays. Measure its settled frame,
                        // then rewind before paint without pausing/restarting it.
                        anim.currentTime = anim.effect.getComputedTiming().endTime;
                    }
                }
                return measure();
            } finally {
                for (const [anim, time] of settled) anim.currentTime = time;
                for (const [name, value] of saved) {
                    if (value === null) modal.removeAttribute(name);
                    else modal.setAttribute(name, value);
                }
                for (const [other, value] of isolated) {
                    if (value === null) other.removeAttribute('inert');
                    else other.setAttribute('inert', value);
                }
                if (focused && focused.isConnected && document.activeElement !== focused) {
                    focused.focus({ preventScroll: true });
                }
            }
        }

        /** Match the app's transient slide, not a user-redefined namesake. */
        _isBuiltinModalSlide(anim, content) {
            const effect = anim.effect;
            if (anim.animationName !== 'modalSlideIn' || !effect || effect.target !== content
                || effect.pseudoElement || anim.timeline !== document.timeline
                || effect.composite !== 'replace'
                || (effect.iterationComposite !== undefined && effect.iterationComposite !== 'replace')) return false;
            const t = effect.getTiming();
            if (t.duration !== 300 || t.delay !== 0 || t.endDelay !== 0
                || t.iterations !== 1 || t.iterationStart !== 0
                || t.direction !== 'normal' || t.fill !== 'none' || t.easing !== 'linear'
                || !Number.isFinite(effect.getComputedTiming().endTime)) return false;
            const frames = effect.getKeyframes();
            const allowed = ['offset', 'computedOffset', 'easing', 'composite', 'opacity', 'transform'];
            return frames.length === 2 && frames.every((f) => f.easing === 'ease' && f.composite === 'auto'
                && Object.keys(f).every((k) => allowed.includes(k)))
                && frames[0].computedOffset === 0 && frames[0].opacity === '0'
                && frames[0].transform === 'translateY(-20px)'
                && frames[1].computedOffset === 1 && frames[1].opacity === '1'
                && frames[1].transform === 'translateY(0px)';
        }

        /**
         * Is an element genuinely operable: rendered, opaque enough, accepting
         * pointer events, a real size, on-screen, and (when asked) not painted
         * over by something outside the app's own chrome.
         */
        _elementUsable(el, { coverage } = {}) {
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden') return false;
            if (parseFloat(cs.opacity) < 0.1 || cs.pointerEvents === 'none') return false;
            const r = el.getBoundingClientRect();
            if (r.width < 8 || r.height < 8) return false;
            // On-screen is a TAPPABLE-AREA test, not "any pixel showing": a button
            // shoved so only a sliver remains in the viewport is not operable.
            // Callers that expect scroll-reachable content run this AFTER
            // scrollIntoView, so a genuinely reachable control has been brought
            // into view and passes, while a position:fixed off-screen element —
            // which scrolling cannot move — still fails.
            const vw = Math.min(window.innerWidth, r.right) - Math.max(0, r.left);
            const vh = Math.min(window.innerHeight, r.bottom) - Math.max(0, r.top);
            if (vw < 8 || vh < 8) return false;
            if (coverage && this._coveredByForeign(el)) return false;
            return true;
        }

        /** Elements that are the app's own dismissible chrome, not user CSS. */
        _isAppChrome(node) {
            return !!(node && node.closest
                && node.closest('#loading-overlay, .modal, #tour-overlay'));
        }

        /**
         * Is the element's centre painted over by a NON-app element? Coverage by
         * the app's own chrome (an open modal, the loading overlay) does not
         * count — the user can dismiss it — but a user's overlay does.
         */
        _coveredByForeign(el) {
            const r = el.getBoundingClientRect();
            const cx = Math.round(r.left + r.width / 2);
            const cy = Math.round(r.top + r.height / 2);
            if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) return false;
            const top = document.elementFromPoint(cx, cy);
            if (!top) return false;
            if (top === el || el.contains(top)) return false;   // el or its child on top
            // An ANCESTOR is on top: elementFromPoint returns the host of a
            // covering ::after (e.g. body::after, or #menu-modal .modal-content
            // ::after over the Appearance entry). A pseudo-element cannot be
            // dismissed, so this is always a lockout — even though the host is
            // "app chrome".
            if (top.contains(el)) return true;
            // A SEPARATE element is on top. The app's own dismissible chrome (an
            // open dialog covering the header) is fine; anything else is a
            // foreign overlay.
            return !this._isAppChrome(top);
        }

        /**
         * Does any animation on the recovery path have a keyframe that would hide
         * the control — opacity to nothing, visibility/display off,
         * pointer-events off, or a translate far off-screen? This catches the
         * delayed-animation attack a single-frame geometry check cannot: the
         * keyframes are known the instant the rule is applied, before the delay
         * elapses, so the CSS is quarantined at once and never locks anyone out.
         */
        _pathHasHidingAnimation() {
            const ids = ['menu-btn', 'menu-modal', 'btn-appearance', 'app-header',
                'appearance-modal', 'appearance-custom-css-input',
                'appearance-css-apply', 'appearance-reset'];
            for (const id of ids) {
                const el = document.getElementById(id);
                if (!el || typeof el.getAnimations !== 'function') continue;
                let anims;
                try {
                    // A truly hidden modal is no longer rendered, so the browser
                    // quite correctly exposes no active CSS animation for it.
                    // Probe it open for one synchronous frame so hostile delayed
                    // keyframes are still visible to the recovery guard.
                    anims = el.classList.contains('modal') && el.classList.contains('hidden')
                        ? this._withProbeOpen(el, () => [...el.getAnimations({ subtree: false })])
                        : [...el.getAnimations({ subtree: false })];
                } catch { anims = []; }
                for (const anim of anims) {
                    // Transitions are transient and usually the app's own (a modal
                    // fading in passes through opacity 0). A transition TO a hidden
                    // state is caught by the delayed re-check instead. Only
                    // persistent keyframe animations are a standing lockout.
                    if (anim.constructor && anim.constructor.name === 'CSSTransition') continue;
                    const eff = anim.effect;
                    let timing = {};
                    try { timing = eff && eff.getComputedTiming ? eff.getComputedTiming() : {}; } catch { timing = {}; }
                    const persists = timing.iterations === Infinity
                        || timing.fill === 'forwards' || timing.fill === 'both';
                    if (!persists) continue;
                    let frames = [];
                    try { frames = eff && eff.getKeyframes ? eff.getKeyframes() : []; } catch { frames = []; }
                    if (frames.some((f) => this._frameHides(f))) return true;
                }
            }
            return false;
        }

        _frameHides(f) {
            if (f.opacity !== undefined && parseFloat(f.opacity) < 0.1) return true;
            if (f.visibility === 'hidden' || f.visibility === 'collapse') return true;
            if (f.display === 'none') return true;
            if (f.pointerEvents === 'none') return true;
            if (typeof f.transform === 'string' && /translate|matrix/i.test(f.transform)) {
                const nums = (f.transform.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
                if (nums.some((n) => Math.abs(n) > 1500)) return true;
            }
            return false;
        }

        /**
         * Re-run the escape check a little later. Transitions and computed
         * changes that a keyframe scan cannot predict still get caught, and
         * because the quarantine also runs on the next launch, a lockout that
         * somehow applied cannot persist across a restart.
         */
        _scheduleDelayedRecheck() {
            for (const t of (this._recheckTimers || [])) clearTimeout(t);
            this._recheckTimers = [900, 3000].map((ms) => setTimeout(() => {
                const css = this.getCustomCss();
                const el = document.getElementById('appearance-custom-css');
                // No followUp: these are the two follow-up checks, they must not
                // schedule more. Initial + 900ms + 3000ms = exactly three.
                if (css.trim() && el) this._runEscapeCheck(css, el, false);
            }, ms));
        }

        /** Whether this load is deliberately ignoring custom appearance. */
        safeMode() {
            try {
                const q = new URLSearchParams(location.search);
                return q.has('safe') || /(^|[&#])safe(=|$|&)/.test(location.hash);
            } catch { return false; }
        }

        /** The CSS that was rolled back, so the editor can offer it back. */
        getQuarantinedCss() {
            return localStorage.getItem(KEYS.quarantinedCss) || '';
        }

        clearQuarantinedCss() {
            localStorage.removeItem(KEYS.quarantinedCss);
        }

        _announceQuarantine() {
            if (this._quarantineAnnounced) return;
            this._quarantineAnnounced = true;
            const note = document.createElement('div');
            note.id = 'appearance-css-quarantine';
            note.setAttribute('role', 'alert');
            // Called with the key spelled out so scripts/check-i18n-keys.mjs can
            // see it; the fallback covers being called before i18n has loaded.
            window.setI18nText(note, 'appearance.cssQuarantined');
            document.body.appendChild(note);
            setTimeout(() => note.remove(), 12000);
        }

        /** Follow the OS light/dark preference while the theme is `auto`. */
        _watchSystemTheme(enabled) {
            if (!window.matchMedia) return;
            if (!this._mediaQuery) {
                this._mediaQuery = window.matchMedia('(prefers-color-scheme: light)');
                this._onSystemChange = () => {
                    if (this.getTheme() === 'auto') this.apply();
                };
            }
            const mq = this._mediaQuery;
            const handler = this._onSystemChange;
            if (mq.removeEventListener) mq.removeEventListener('change', handler);
            if (enabled && mq.addEventListener) mq.addEventListener('change', handler);
        }

        /** Restore every appearance setting to its default. */
        reset() {
            for (const key of Object.values(KEYS)) localStorage.removeItem(key);
            this.apply();
        }

        /** Measured height of the menu button — the basis for the auto margin. */
        menuButtonHeight() {
            const btn = document.getElementById('menu-btn');
            return btn ? Math.round(btn.getBoundingClientRect().height) : 28;
        }
    }

    const appearance = new Appearance();
    appearance.SCALE = SCALE;
    appearance.THEMEABLE = THEMEABLE;
    appearance.BUILTIN_THEMES = BUILTIN_THEMES;
    appearance.NOTEBOOK_WIDTHS = NOTEBOOK_WIDTHS;
    appearance.AUTO_TOP_MARGIN = AUTO_TOP_MARGIN;

    window.appearance = appearance;

    /**
     * Hidden modals are removed from layout/painting by the shared `.hidden`
     * rule. `inert` additionally removes their descendants from focus and the
     * accessibility tree. Toggled from the class on every modal so no
     * individual show/hide call site has to remember the accessibility state.
     */
    function syncModalInert(m) {
        const hidden = m.classList.contains('hidden');
        m.inert = hidden;
        if (hidden) m.setAttribute('aria-hidden', 'true');
        else m.removeAttribute('aria-hidden');
    }
    function installModalInert() {
        const modals = document.querySelectorAll('.modal');
        const mo = new MutationObserver((muts) => {
            for (const mu of muts) {
                if (mu.attributeName === 'class') syncModalInert(mu.target);
            }
        });
        modals.forEach((m) => {
            syncModalInert(m);
            mo.observe(m, { attributes: true, attributeFilter: ['class'] });
        });
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', installModalInert, { once: true });
    } else {
        installModalInert();
    }

    // Apply before first paint where possible, so the app does not flash the
    // default theme and then jump to the chosen one.
    appearance.apply();
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => appearance.apply(), { once: true });
    }
})();
