/**
 * kernels/r.js — R kernel using webR (WebAssembly).
 * Provides a full R environment with plotting support,
 * SharedVFS integration, and package installation.
 *
 * Lazy-loaded from CDN (~50+ MB) on first use.
 * User is prompted before download.
 */

class RKernel {
    constructor() {
        this._webr = null;
        this._ready = false;
        this._loading = false;
        /** Track files synced to webR so we can detect changes */
        this._syncedToWebR = new Map(); // path → modified timestamp
    }

    static displayName = 'R';

    static runtimeConfig() {
        return window.KERNEL_CONFIG?.languages?.r || {};
    }

    static defaultVersionTag() {
        const cfg = RKernel.runtimeConfig();
        if (cfg.versionTag) return cfg.versionTag;
        if (cfg.version) return 'v' + cfg.version;
        throw new Error('R runtime version is missing from generated kernel_config.js');
    }

    static normalizeVersionTag(value) {
        const version = String(value || '').trim();
        if (version === 'latest') return version;
        if (/^v?\d+\.\d+\.\d+$/.test(version)) {
            return version.startsWith('v') ? version : 'v' + version;
        }
        throw new Error('Invalid webR version. Use a version such as v0.5.4 or "latest"; use the separate source override for a custom URL.');
    }

    static cdnUrl(versionTag) {
        const cfg = RKernel.runtimeConfig();
        versionTag = RKernel.normalizeVersionTag(versionTag);
        if (cfg.overrideUrlTemplate) {
            return cfg.overrideUrlTemplate.replace('{versionTag}', versionTag);
        }
        const source = (cfg.sources || []).find((item) => item?.type === 'cdn' && item.url);
        if (!source) throw new Error('R runtime source is missing from generated kernel_config.js');
        return source.url;
    }

    // R-side marker of a package download refused by the consent gate.
    static PACKAGE_CONSENT_MESSAGE = 'SciREPL: downloading R packages requires the current privacy policy. '
        + 'Accept it when prompted, then run the cell again.';

    // webr::install (0.5.4) announces every download with
    // message(paste("Downloading webR package:", pkg)) -- an R message on
    // stderr, not a webR JavaScript log line. The gated wrapper below re-emits
    // it from this template, which JavaScript keeps in sync with the UI
    // language. {package} is the R package name and is never translated.
    static WEBR_DOWNLOAD_PREFIX = 'Downloading webR package: ';
    static WEBR_DOWNLOAD_TEMPLATE_OPTION = 'scirepl.i18n.webr_downloading';

    // webR downloads packages in its worker, out of reach of a main-thread
    // fetch guard, and the worker cannot wait for the privacy dialog. So R
    // checks an option that JavaScript sets before every evaluation, and
    // JavaScript shows the dialog when R reports the refusal. webr::install is
    // the single entry point: the install.packages() shim is a copy of it, and
    // library()/require() auto-install and WebR.installPackages() call it.
    static PACKAGE_CONSENT_GATE = `local({
  original <- get("install", envir = asNamespace("webr"))
  if (isTRUE(attr(original, "scirepl_consent_gate"))) return(invisible(NULL))
  refusal <- ${JSON.stringify(RKernel.PACKAGE_CONSENT_MESSAGE)}
  download_pattern <- ${JSON.stringify('^' + RKernel.WEBR_DOWNLOAD_PREFIX + '([^\n]+)\n$')}
  # Re-emit webr's English download line from the UI-language template.
  # Every other message, and this one whenever no usable template is set
  # (English, or a locale without the key), passes through untouched.
  localize_download <- function(cnd) {
    template <- getOption(${JSON.stringify(RKernel.WEBR_DOWNLOAD_TEMPLATE_OPTION)})
    if (!is.character(template) || length(template) != 1L || is.na(template)
        || !grepl("{package}", template, fixed = TRUE)) return(invisible(NULL))
    text <- conditionMessage(cnd)
    if (!is.character(text) || length(text) != 1L
        || !grepl(download_pattern, text, perl = TRUE)) return(invisible(NULL))
    pkg <- sub(download_pattern, "\\\\1", text, perl = TRUE)
    at <- regexpr("{package}", template, fixed = TRUE)
    localized <- paste0(substr(template, 1L, at - 1L), pkg,
      substr(template, at + nchar("{package}"), nchar(template)), "\\n")
    # A template that renders the English text is left alone, so English
    # output is byte-identical.
    if (identical(localized, text)) return(invisible(NULL))
    message(localized, appendLF = FALSE)
    invokeRestart("muffleMessage")
  }
  gated <- function(...) {
    if (!isTRUE(getOption("scirepl.package_network_consent"))) {
      stop(structure(class = c("scirepl_privacy_required", "error", "condition"),
        list(message = refusal, call = NULL)))
    }
    invisible(withCallingHandlers(original(...), message = localize_download))
  }
  attr(gated, "scirepl_consent_gate") <- TRUE
  utils::assignInNamespace("install", gated, ns = "webr")
  if ("webr_shims" %in% search()) {
    assign("install.packages", gated, envir = as.environment("webr_shims"))
  }
  invisible(NULL)
})`;

    /** Same check as Python package downloads: the current policy revision. */
    static async requirePackageNetworkConsent() {
        const manager = window.kernelManager;
        if (typeof manager?.ensureNetworkConsent !== 'function'
            || typeof manager?.hasCurrentPrivacyConsent !== 'function') {
            throw new Error('Network disclosure is unavailable; R package installation was not started.');
        }
        await manager.ensureNetworkConsent();
        if (!manager.hasCurrentPrivacyConsent()) throw new Error(window.t('kernelManager.privacyRequired'));
    }

    /**
     * R code for the download-line template option: an R string literal, or
     * NULL (webr's own English line) for English, a missing key, or anything
     * that is not a single-line template with a {package} placeholder.
     * Non-ASCII is written as \U{...} escapes so the literal is plain ASCII.
     */
    static downloadTemplateOption(template) {
        if (typeof template !== 'string' || !template.includes('{package}')
            || /[\r\n\0]/.test(template)
            || template === RKernel.WEBR_DOWNLOAD_PREFIX + '{package}') return 'NULL';
        let literal = '"';
        for (const char of template) {
            const code = char.codePointAt(0);
            if (char === '"' || char === '\\') literal += '\\' + char;
            else if (code >= 0x20 && code < 0x7f) literal += char;
            else literal += `\\U{${code.toString(16)}}`;
        }
        return literal + '"';
    }

    /**
     * Tell R whether package downloads are currently allowed, and how to word
     * webr's download line in the current UI language. Runs before every
     * evaluation, so a language change applies from the next cell.
     */
    async _syncPackageConsent() {
        let allowed = false;
        try { allowed = window.kernelManager?.hasCurrentPrivacyConsent?.() === true; } catch (_) {}
        let template = null;
        try { template = window.t?.('rPackages.downloading'); } catch (_) {}
        await this._webr.evalRVoid(`options(scirepl.package_network_consent = ${allowed ? 'TRUE' : 'FALSE'}, `
            + `${RKernel.WEBR_DOWNLOAD_TEMPLATE_OPTION} = ${RKernel.downloadTemplateOption(template)})`);
    }

    /**
     * After R refused a package download, ask for the current policy. The cell
     * already failed, so acceptance only lets the next run install.
     */
    // With captureConditions:false webR prints an R error to the captured
    // stderr instead of rejecting, so a refusal shows up in the output.
    async _packageRefusal(stdout) {
        const lines = stdout.split('\n');
        const kept = lines.filter(line => !line.includes(RKernel.PACKAGE_CONSENT_MESSAGE));
        if (kept.length === lines.length) return { stdout, error: null };
        return { stdout: kept.join('\n'),
            error: await this._packageConsentError(new Error(RKernel.PACKAGE_CONSENT_MESSAGE)) };
    }

    async _packageConsentError(error) {
        const message = error?.message || String(error);
        if (!message.includes(RKernel.PACKAGE_CONSENT_MESSAGE)) return message;
        try {
            await RKernel.requirePackageNetworkConsent();
        } catch (e) {
            return e.message || String(e);
        }
        return message;
    }

    async init() {
        if (this._ready) return;
        if (this._loading) {
            while (this._loading) {
                await new Promise(r => setTimeout(r, 100));
            }
            return;
        }

        const km = window.kernelManager;
        this._loading = true;
        try {
            const version = RKernel.normalizeVersionTag((typeof localStorage !== 'undefined'
                && localStorage.getItem('scirepl_webr_version'))
                || RKernel.defaultVersionTag());
            const webrUrl = RKernel.cdnUrl(version);
            console.log(`[RKernel] Loading webR ${version}`);
            if (km) km.updateProgress(window.t('runtime.rLoading', { version }));
            // loadKernelSource may resolve to a bundled copy (vendor/webr/webr.mjs)
            // when the build bundles R. Capture whichever URL actually loaded so we
            // can point webR's worker assets (R.wasm + the VFS) at the same base —
            // webR derives those from baseUrl, which must match where webr.mjs came
            // from (local for offline, CDN otherwise).
            let resolvedUrl = webrUrl;
            const importFrom = (url) => {
                resolvedUrl = (typeof document !== 'undefined')
                    ? new URL(url, document.baseURI).href
                    : url;
                return import(resolvedUrl);
            };
            const mod = (km && km.loadKernelSource)
                ? await km.loadKernelSource('r', webrUrl, importFrom)
                : await import(webrUrl);
            const { WebR } = mod;

            if (km) km.updateProgress(window.t('runtime.rInitializing'));
            const baseUrl = resolvedUrl.replace(/[^/]*$/, ''); // dir holding webr.mjs
            console.log(`[RKernel] webR baseUrl: ${baseUrl}`);
            this._webr = new WebR({ baseUrl });
            await this._webr.init();
            if (km?.recordRuntimeLoadedVersion) {
                km.recordRuntimeLoadedVersion('r', this._webr.version || version);
            }

            // Create shared directories in webR's filesystem
            await this._mkdirSafe('/shared');
            await this._mkdirSafe('/shared/data');
            await this._mkdirSafe('/shared/lib');
            await this._mkdirSafe('/tmp');

            if (km) km.updateProgress(window.t('runtime.configuringPackages'));
            // Enable install.packages() to work with webR's WASM repo
            await this._webr.evalRVoid('webr::shim_install()');
            console.log('[RKernel] install.packages() shimmed');
            // Every webR package download (install.packages(), library()/
            // require() auto-install, %install and pre-warm) goes through
            // webr::install. Gate it on the current privacy-policy revision.
            await this._webr.evalRVoid(RKernel.PACKAGE_CONSENT_GATE);

            // Define interactive() to return TRUE in notebook context
            // webR doesn't provide it, and generated R code uses if(!interactive()) guards
            await this._webr.evalRVoid('interactive <- function() TRUE');
            console.log('[RKernel] interactive() defined as TRUE');

            if (km) km.updateProgress(window.t('runtime.loadingHelpers'));
            // Load SharedVFS helper functions
            await this._loadSharedFSHelpers();

            this._ready = true;
            if (km?.markRuntimeCacheComplete) {
                await km.markRuntimeCacheComplete('r');
            }
            if (km) km.hideDownloadModal();
            console.log('[RKernel] Ready (webR)');

            // Offer to pre-install popular packages (non-blocking)
            this._offerPrewarm();
        } catch (err) {
            if (km) km.hideDownloadModal();
            console.error('[RKernel] Init failed:', err);
            throw err;
        } finally {
            this._loading = false;
        }
    }

    /**
     * Load the R SharedVFS convenience functions into the R session.
     */
    async _loadSharedFSHelpers() {
        try {
            const resp = await fetch('js/r_prelude.R');
            const code = await resp.text();
            await this._webr.evalRVoid(code);
            console.log('[RKernel] R prelude loaded (SharedVFS + plotly)');
        } catch (e) {
            console.warn('[RKernel] Failed to load r_prelude.R:', e);
        }
    }

    isReady() {
        return this._ready;
    }

    getMemoryUsage() {
        // webR runs in a web worker — direct heap access is limited
        if (!this._webr) return null;
        return null;
    }

    getName() {
        return 'R (webR)';
    }

    getLanguage() {
        return 'r';
    }

    // ── SharedVFS Sync ──────────────────────────────────────────

    /**
     * Create a directory in webR's FS, ignoring "already exists" errors.
     */
    async _mkdirSafe(path) {
        try {
            await this._webr.FS.mkdir(path);
        } catch (e) {
            // Ignore EEXIST
        }
    }

    /**
     * Recursively collect all file paths from SharedVFS under a prefix.
     */
    _collectSharedFiles(prefix) {
        const vfs = window.sharedVFS;
        if (!vfs) return [];
        const files = [];
        // Walk the SharedVFS internal file map
        for (const [path, entry] of vfs._files) {
            if (path.startsWith(prefix + '/')) {
                files.push({ path, content: entry.content, modified: entry.modified });
            }
        }
        return files;
    }

    /**
     * Sync files from SharedVFS → webR's Emscripten FS (before execution).
     * Only syncs files that are new or changed since last sync.
     */
    async _syncToWebR() {
        const vfs = window.sharedVFS;
        if (!vfs) return;

        for (const prefix of ['/shared', '/tmp']) {
            const files = this._collectSharedFiles(prefix);
            for (const { path, content, modified } of files) {
                const lastSynced = this._syncedToWebR.get(path);
                if (lastSynced && lastSynced >= modified) continue;

                // Ensure parent dirs exist in webR FS
                const parts = path.split('/');
                for (let i = 2; i < parts.length; i++) {
                    await this._mkdirSafe(parts.slice(0, i).join('/'));
                }

                // Write file into webR FS
                let data;
                if (content instanceof Uint8Array) {
                    data = content;
                } else {
                    data = new TextEncoder().encode(String(content));
                }
                await this._webr.FS.writeFile(path, data);
                this._syncedToWebR.set(path, modified);
            }
        }
    }

    /**
     * Sync NotebookVFS cell properties into webR's FS as files.
     * Creates /nb/In[N]/.code, .output, .language, .type, .name for each cell.
     * This allows R code to use readLines("/nb/In[1]/.code") etc.
     */
    async _syncNbToWebR() {
        const nbvfs = window.notebookVFS;
        if (!nbvfs) return;

        const cells = window._cells || [];
        if (cells.length === 0) return;

        // Ensure /nb directory exists
        await this._mkdirSafe('/nb');

        const props = ['.code', '.output', '.language', '.type', '.name'];

        for (let i = 0; i < cells.length; i++) {
            const label = 'In[' + (i + 1) + ']';
            const cellDir = '/nb/' + label;
            await this._mkdirSafe(cellDir);

            for (const prop of props) {
                const value = nbvfs._getCellProperty(i, prop);
                if (value !== null) {
                    const data = new TextEncoder().encode(value);
                    await this._webr.FS.writeFile(cellDir + '/' + prop, data);
                }
            }

            // Also create named alias directory if cell has a name
            if (cells[i].name) {
                const namedDir = '/nb/' + cells[i].name;
                await this._mkdirSafe(namedDir);
                for (const prop of props) {
                    const value = nbvfs._getCellProperty(i, prop);
                    if (value !== null) {
                        const data = new TextEncoder().encode(value);
                        await this._webr.FS.writeFile(namedDir + '/' + prop, data);
                    }
                }
            }
        }
    }

    /**
     * Sync files from webR's Emscripten FS → SharedVFS (after execution).
     * Walks /shared and /tmp in webR, writes any new/changed files back.
     */
    async _syncFromWebR() {
        const vfs = window.sharedVFS;
        if (!vfs) return;

        for (const prefix of ['/shared', '/tmp']) {
            await this._syncDirFromWebR(prefix, vfs);
        }
    }

    /**
     * Recursively sync a directory from webR FS back to SharedVFS.
     */
    async _syncDirFromWebR(dirPath, vfs) {
        let entries;
        try {
            entries = await this._webr.evalRString(
                `paste(list.files("${dirPath}", full.names = TRUE, recursive = TRUE), collapse = "\\n")`
            );
        } catch (e) {
            return; // Directory might not exist
        }

        if (!entries || entries.trim() === '') return;

        for (const filePath of entries.split('\n')) {
            if (!filePath) continue;
            try {
                const data = await this._webr.FS.readFile(filePath);
                // Check if this file differs from what's in SharedVFS
                const existing = vfs.readFile(filePath);
                if (existing instanceof Uint8Array) {
                    if (existing.length === data.length) {
                        let same = true;
                        for (let i = 0; i < data.length; i++) {
                            if (existing[i] !== data[i]) { same = false; break; }
                        }
                        if (same) continue;
                    }
                } else if (existing !== null) {
                    const existingBytes = new TextEncoder().encode(String(existing));
                    if (existingBytes.length === data.length) {
                        let same = true;
                        for (let i = 0; i < data.length; i++) {
                            if (existingBytes[i] !== data[i]) { same = false; break; }
                        }
                        if (same) continue;
                    }
                }
                // File is new or changed — write to SharedVFS
                vfs.writeFile(filePath, new Uint8Array(data), 'r');
                this._syncedToWebR.set(filePath, Date.now());
            } catch (e) {
                // Skip files that can't be read (directories, special files)
            }
        }
    }

    /**
     * Sync NotebookVFS properties from webR's FS back to NotebookVFS.
     * Detects files modified by R code under /nb/In[N]/ and writes
     * changes back to the notebook via NotebookVFS.
     */
    async _syncNbFromWebR() {
        const nbvfs = window.notebookVFS;
        if (!nbvfs) return;
        // The copy-back matches cells by position in the active notebook.
        // If the user switched notebooks during the run, that is another
        // notebook: skip it and say so (NotebookVFS run pinning).
        if (nbvfs.runNotebookActive && !nbvfs.runNotebookActive()) {
            if (window.renderText) window.renderText(nbvfs.runNotebookInactiveMessage(), true);
            return;
        }

        const cells = window._cells || [];
        if (cells.length === 0) return;

        const writableProps = ['.code', '.language', '.type', '.name'];

        for (let i = 0; i < cells.length; i++) {
            const label = 'In[' + (i + 1) + ']';
            const cellDir = '/nb/' + label;

            for (const prop of writableProps) {
                const filePath = cellDir + '/' + prop;
                try {
                    const data = await this._webr.FS.readFile(filePath);
                    const newValue = new TextDecoder().decode(data);
                    const oldValue = nbvfs._getCellProperty(i, prop) || '';
                    if (newValue !== oldValue) {
                        nbvfs._setCellProperty(i, prop, newValue);
                    }
                } catch (e) {
                    // File doesn't exist or can't be read — skip
                }
            }
        }
    }

    // ── Package Installation ────────────────────────────────────

    /**
     * Install R packages from the webR WASM repository.
     * @param {string[]} packageNames
     * @returns {string} Status messages
     */
    async installPackages(packageNames) {
        if (!this._ready) await this.init();

        // Fail closed before the loop, so a dismissal stops every package
        // instead of being reported (and re-asked) once per package.
        await RKernel.requirePackageNetworkConsent();
        await this._syncPackageConsent();

        const messages = [];
        for (const pkg of packageNames) {
            try {
                messages.push(window.t('rPackages.installing', { package: pkg }));
                await this._webr.installPackages([pkg]);
                messages.push(window.t('rPackages.installed', { package: pkg }));
                // Auto-apply dark theme when ggplot2 is installed
                if (pkg === 'ggplot2') {
                    try {
                        await this._webr.evalRVoid('.scirepl_setup_ggplot2()');
                        await this._webr.evalRVoid('assign(".scirepl_ggplot2_themed", TRUE, envir=globalenv())');
                        messages.push(window.t('rPackages.themeApplied'));
                    } catch (e) { /* theme setup is best-effort */ }
                }
            } catch (e) {
                messages.push(window.t('rPackages.failed', { package: pkg, error: e.message || e }));
            }
        }
        return messages.join('\n');
    }

    // ── Execute ─────────────────────────────────────────────────

    /**
     * Execute R code. Returns { stdout, result, error, images }.
     */
    async execute(code) {
        if (!this._ready) await this.init();

        const trimmed = code.trim();
        if (!trimmed) {
            return { stdout: '', result: null, error: null };
        }

        try {
            // Sync SharedVFS → webR before execution
            await this._syncToWebR();
            // Sync NotebookVFS cell properties into webR FS
            await this._syncNbToWebR();
            await this._syncPackageConsent();

            const shelter = await new this._webr.Shelter();
            // Prepend dark-theme par() so base R plots are legible on dark UI
            const darkPar = `par(bg="#0d1117", fg="#c9d1d9", col="#58a6ff", col.axis="#8b949e", col.lab="#c9d1d9", col.main="#e6edf3", col.sub="#8b949e")\n`;
            // Auto-apply ggplot2 dark theme if ggplot2 is loaded
            const ggTheme = `if (requireNamespace("ggplot2", quietly=TRUE) && !exists(".scirepl_ggplot2_themed", envir=globalenv())) { .scirepl_setup_ggplot2(); assign(".scirepl_ggplot2_themed", TRUE, envir=globalenv()) }\n`;
            const capture = await shelter.captureR(darkPar + ggTheme + trimmed, {
                withAutoprint: true,
                captureStreams: true,
                captureConditions: false,
                captureGraphics: {
                    width: 504,
                    height: 504
                }
            });

            // Collect stdout/stderr
            let stdout = '';
            for (const msg of capture.output) {
                if (msg.type === 'stdout' || msg.type === 'stderr') {
                    stdout += msg.data + '\n';
                }
            }

            // withAutoprint already writes R's canonical representation to the
            // captured stream. Rendering capture.result as JavaScript a second
            // time duplicates scalars and turns structured R values into
            // "[object Object]" noise.
            const result = null;

            // Handle plot images
            let images = [];
            if (capture.images && capture.images.length > 0) {
                for (const img of capture.images) {
                    try {
                        const canvas = new OffscreenCanvas(img.width, img.height);
                        const ctx = canvas.getContext('2d');
                        ctx.drawImage(img, 0, 0);
                        const blob = await canvas.convertToBlob({ type: 'image/png' });
                        const url = URL.createObjectURL(blob);
                        images.push(url);
                    } catch (e) {
                        console.warn('[RKernel] Failed to render plot:', e);
                    }
                }
            }

            shelter.purge();

            // Extract and render Plotly directives from stdout
            const plotlyRegex = /__SCIREPL_PLOTLY__ (.*?) __END_PLOTLY__/g;
            let plotlyMatch;
            while ((plotlyMatch = plotlyRegex.exec(stdout)) !== null) {
                try {
                    window.renderPlot(plotlyMatch[1]);
                } catch (e) {
                    console.warn('[RKernel] Plotly render failed:', e);
                }
            }
            // Remove plotly markers from displayed stdout
            stdout = stdout.replace(/__SCIREPL_PLOTLY__ .*? __END_PLOTLY__\n?/g, '');

            // Sync webR → SharedVFS after execution
            await this._syncFromWebR();
            // Sync webR → NotebookVFS (write-back)
            await this._syncNbFromWebR();

            const refusal = await this._packageRefusal(stdout);
            return {
                stdout: refusal.stdout.trimEnd(),
                result,
                error: refusal.error,
                images
            };
        } catch (e) {
            return {
                stdout: '',
                result: null,
                error: await this._packageConsentError(e)
            };
        }
    }

    /**
     * Execute R code without autoprint (for use by transpiler kernels like TypR).
     * Only explicit print/cat calls produce output.
     */
    async executeRaw(code) {
        if (!this._ready) await this.init();

        const trimmed = code.trim();
        if (!trimmed) return { stdout: '', result: null, error: null };

        try {
            await this._syncToWebR();
            await this._syncNbToWebR();
            await this._syncPackageConsent();

            const shelter = await new this._webr.Shelter();
            const capture = await shelter.captureR(trimmed, {
                withAutoprint: false,
                captureStreams: true,
                captureConditions: false,
                captureGraphics: { width: 504, height: 504 }
            });

            let stdout = '';
            for (const msg of capture.output) {
                if (msg.type === 'stdout' || msg.type === 'stderr') {
                    stdout += msg.data + '\n';
                }
            }

            let images = [];
            if (capture.images && capture.images.length > 0) {
                for (const img of capture.images) {
                    try {
                        const canvas = new OffscreenCanvas(img.width, img.height);
                        const ctx = canvas.getContext('2d');
                        ctx.drawImage(img, 0, 0);
                        const blob = await canvas.convertToBlob({ type: 'image/png' });
                        const url = URL.createObjectURL(blob);
                        images.push(url);
                    } catch (e) {
                        console.warn('[RKernel] Failed to render plot:', e);
                    }
                }
            }

            shelter.purge();

            const plotlyRegex = /__SCIREPL_PLOTLY__ (.*?) __END_PLOTLY__/g;
            let plotlyMatch;
            while ((plotlyMatch = plotlyRegex.exec(stdout)) !== null) {
                try { window.renderPlot(plotlyMatch[1]); } catch (e) {}
            }
            stdout = stdout.replace(/__SCIREPL_PLOTLY__ .*? __END_PLOTLY__\n?/g, '');

            await this._syncFromWebR();
            await this._syncNbFromWebR();

            const refusal = await this._packageRefusal(stdout);
            return { stdout: refusal.stdout.trimEnd(), result: null, error: refusal.error, images };
        } catch (e) {
            return { stdout: '', result: null, error: await this._packageConsentError(e) };
        }
    }

    /**
     * Offer to pre-install popular R packages after init.
     * Shows a non-blocking prompt in the REPL output area.
     */
    async _offerPrewarm() {
        const pref = localStorage.getItem('scirepl_r_prewarm');
        if (pref === 'no') return;       // user said "don't ask again"
        if (pref === 'yes') {
            // Auto-install without prompting
            this._doPrewarm();
            return;
        }

        // Show prompt card in output area
        const repl = document.getElementById('repl');
        if (!repl) return;

        const card = document.createElement('div');
        card.className = 'card card-output';
        const body = document.createElement('div');
        body.className = 'card-body';
        body.style.cssText = 'text-align:center; padding:12px;';
        const prompt = document.createElement('p');
        prompt.style.cssText = 'margin:0 0 10px; color:var(--text-secondary); font-size:13px;';
        window.setI18nHtml(prompt, 'rPackages.prompt');
        const actions = document.createElement('div');
        actions.style.cssText = 'display:flex; gap:8px; justify-content:center; flex-wrap:wrap;';
        const makeButton = (action, key, style) => {
            const button = document.createElement('button');
            button.className = 'vfs-btn';
            button.dataset.action = action;
            button.style.cssText = style;
            window.setI18nText(button, key);
            return button;
        };
        actions.append(
            makeButton('install', 'rPackages.install', 'background:var(--accent);color:#fff;border:none;padding:6px 16px;border-radius:6px;cursor:pointer;'),
            makeButton('skip', 'rPackages.skip', 'padding:6px 16px;border-radius:6px;cursor:pointer;'),
            makeButton('never', 'rPackages.neverAsk', 'padding:6px 16px;border-radius:6px;cursor:pointer;font-size:11px;'),
        );
        body.append(prompt, actions);
        card.appendChild(body);

        repl.appendChild(card);
        card.scrollIntoView({ behavior: 'smooth' });

        card.addEventListener('click', (e) => {
            const action = e.target.dataset.action;
            if (!action) return;
            card.remove();
            if (action === 'install') {
                localStorage.setItem('scirepl_r_prewarm', 'yes');
                this._doPrewarm();
            } else if (action === 'never') {
                localStorage.setItem('scirepl_r_prewarm', 'no');
            }
            // 'skip' just removes the card, doesn't persist preference
        });
    }

    /**
     * Install ggplot2 + dplyr in the background.
     */
    async _doPrewarm() {
        const badge = document.getElementById('status-badge');
        if (badge) {
            window.setI18nText(badge, 'status.installingRPackages');
            badge.className = 'running';
        }
        try {
            await this.installPackages(['ggplot2', 'dplyr']);
            console.log('[RKernel] Pre-warm complete (ggplot2, dplyr)');
        } catch (e) {
            console.warn('[RKernel] Pre-warm failed:', e);
        }
        if (badge) {
            window.setI18nText(badge, 'status.ready');
            badge.className = 'ready';
        }
    }

    destroy() {
        if (this._webr) {
            this._webr = null;
        }
        this._ready = false;
        this._syncedToWebR.clear();
    }
}

// Register with kernel manager
if (window.kernelManager) {
    window.kernelManager.register('r', RKernel);
}
