// Playwright test: the R and Prolog /nb/ mirrors stay in the notebook and
// the cells they were exported from.
//
// R and Prolog get /nb/ as files in their own filesystem before a run and
// copy changed files back after it. This drives the real sync methods
// (RKernel._syncNbToWebR / _syncNbFromWebR, PrologKernel._syncNbToProlog /
// _syncNbFromProlog) against in-memory filesystems shaped like webR's
// (async, lookupPath) and Emscripten's (sync, stat/readdir), so no webR or
// SWI-Prolog download is needed.
//   1. Run in B (two cells, the second named), then in A (one cell), with
//      cross-notebook access off: A's mirror has no In[2] and no alias of
//      B's cell; nothing is copied back into either notebook.
//   2. Reorder two cells while a run is paused, with no kernel writes: the
//      copy-back changes nothing (before, it swapped their code).
//   3. A real kernel write to In[1] before the reorder lands on the cell that
//      was In[1] at export; a write through a named alias lands too, and the
//      unchanged In[N] copy does not undo it.
//   4. A write to a named cell through In[N] alone is kept: the unchanged
//      named copy does not undo it. The same edit through both copies is
//      applied; two different edits are refused and the cell is unchanged.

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

        // Mock filesystems and kernels with them, inside the page.
        await page.evaluate(() => {
            const makeTree = () => {
                const root = { dir: true, kids: new Map() };
                const parts = (p) => p.split('/').filter(Boolean);
                const find = (p) => {
                    let n = root;
                    for (const part of parts(p)) {
                        if (!n.dir || !n.kids.has(part)) return null;
                        n = n.kids.get(part);
                    }
                    return n;
                };
                const parentOf = (p) => {
                    const ps = parts(p);
                    const parent = find('/' + ps.slice(0, -1).join('/'));
                    if (!parent || !parent.dir) throw new Error('ENOENT ' + p);
                    return [parent, ps[ps.length - 1]];
                };
                const enoent = (p) => { throw new Error('ENOENT ' + p); };
                return {
                    mkdir(p) { const [d, name] = parentOf(p); if (d.kids.has(name)) throw new Error('EEXIST'); d.kids.set(name, { dir: true, kids: new Map() }); },
                    writeFile(p, data) { const [d, name] = parentOf(p); d.kids.set(name, { dir: false, data: typeof data === 'string' ? data : new TextDecoder().decode(data) }); },
                    readText(p) { const n = find(p); if (!n || n.dir) enoent(p); return n.data; },
                    unlink(p) { const [d, name] = parentOf(p); const n = d.kids.get(name); if (!n || n.dir) enoent(p); d.kids.delete(name); },
                    rmdir(p) { const [d, name] = parentOf(p); const n = d.kids.get(name); if (!n || !n.dir) enoent(p); if (n.kids.size) throw new Error('ENOTEMPTY'); d.kids.delete(name); },
                    node(p) { return find(p); },
                    list(p) {
                        const out = [];
                        const walk = (n, at) => { if (n.dir) for (const [k, c] of n.kids) walk(c, at + '/' + k); else out.push(at); };
                        const n = find(p); if (n) walk(n, p);
                        return out.sort();
                    },
                };
            };
            const webrFS = (t) => ({
                mkdir: async (p) => t.mkdir(p),
                writeFile: async (p, d) => t.writeFile(p, d),
                readFile: async (p) => new TextEncoder().encode(t.readText(p)),
                unlink: async (p) => t.unlink(p),
                rmdir: async (p) => t.rmdir(p),
                lookupPath: async (p) => {
                    const n = t.node(p); if (!n) throw new Error('ENOENT ' + p);
                    const conv = (x, name) => ({ name, isFolder: x.dir, contents: x.dir ? Object.fromEntries([...x.kids].map(([k, c]) => [k, conv(c, k)])) : undefined });
                    return conv(n, p.split('/').pop());
                },
            });
            const emFS = (t) => ({
                mkdir: (p) => t.mkdir(p),
                writeFile: (p, d) => t.writeFile(p, d),
                readFile: (p) => t.readText(p),
                unlink: (p) => t.unlink(p),
                rmdir: (p) => t.rmdir(p),
                stat: (p) => { const n = t.node(p); if (!n) throw new Error('ENOENT ' + p); return { mode: n.dir ? 0o40000 : 0o100000 }; },
                isDir: (mode) => (mode & 0o170000) === 0o40000,
                readdir: (p) => { const n = t.node(p); if (!n || !n.dir) throw new Error('ENOENT ' + p); return ['.', '..', ...n.kids.keys()]; },
            });
            const reg = window.kernelManager._registry;
            const k = {};
            for (const lang of ['r', 'prolog']) {
                const tree = makeTree();
                const kernel = new reg[lang]();
                if (lang === 'r') kernel._webr = { FS: webrFS(tree) };
                else kernel._swipl = { FS: emFS(tree) };
                k[lang] = {
                    tree,
                    to: () => (lang === 'r' ? kernel._syncNbToWebR() : kernel._syncNbToProlog()),
                    from: () => (lang === 'r' ? kernel._syncNbFromWebR() : kernel._syncNbFromProlog()),
                    write: (p, v) => tree.writeFile(p, v),
                };
            }
            window.__mirror = k;
            const v = window.notebookVFS;
            v._saveSettings({ ...v._getSettings(), crossNotebookRead: false, crossNotebookWrite: false });
        });

        const makeNotebook = async (name, defs) => {
            const id = await page.evaluate((n) => window.notebookManager.createNotebook({ name: n }).id, name);
            await page.evaluate((nid) => window.notebookManager.switchTo(nid), id);
            await page.evaluate((ds) => window.importCells(ds.map((d) => ({ code: d.code, type: 'code', language: d.lang }))), defs);
            await page.evaluate((ds) => ds.forEach((d, i) => { if (d.name) window.notebookVFS._setCellName(i, d.name); }), defs);
            return id;
        };
        const codesIn = (id) => page.evaluate((nid) => {
            const nb = window.notebookManager.getNotebook(nid);
            return (nb.isActive ? window._cells : nb.cells).map((c) => c.code);
        }, id);
        // One mirrored run of the active notebook's first cell (or `pause`
        // between export and copy-back).
        const run = (lang, pause) => page.evaluate(async ([l, hasPause]) => {
            const cell = window._cells[0];
            window.notebookVFS.beginRun(cell);
            try {
                await window.__mirror[l].to();
                if (hasPause) await new Promise((r) => { window.__resume = r; });
                await window.__mirror[l].from();
            } finally {
                window.notebookVFS.endRun(cell);
            }
        }, [lang, !!pause]);

        for (const lang of ['r', 'prolog']) {
            const L = lang === 'r' ? 'R' : 'Prolog';

            // --- 1: B then A, stale In[2] and named alias ---
            const nbB = await makeNotebook(`${L} B`, [
                { code: `${lang}_b1`, lang }, { code: `${lang}_b2_secret`, lang, name: `${lang}_bsecret` }]);
            const nbA = await makeNotebook(`${L} A`, [{ code: `${lang}_a1`, lang }]);
            await page.evaluate((id) => window.notebookManager.switchTo(id), nbB);
            await run(lang);
            const afterB = await page.evaluate((l) => window.__mirror[l].tree.list('/nb'), lang);
            check(`${L}: B's run mirrors both cells and the alias`,
                afterB.includes('/nb/In[2]/.code') && afterB.includes(`/nb/${lang}_bsecret/.code`), JSON.stringify(afterB));
            await page.evaluate((id) => window.notebookManager.switchTo(id), nbA);
            await page.evaluate((l) => { window.notebookVFS.beginRun(window._cells[0]); return window.__mirror[l].to(); }, lang);
            const aFiles = await page.evaluate((l) => window.__mirror[l].tree.list('/nb'), lang);
            const leak = await page.evaluate((l) => {
                const t = window.__mirror[l].tree;
                return t.list('/nb').filter((p) => { try { return t.readText(p).includes('_b'); } catch (_) { return false; } });
            }, lang);
            check(`${L}: A's run has no In[2] and no alias from B`,
                !aFiles.some((p) => p.startsWith('/nb/In[2]') || p.includes('bsecret')) && leak.length === 0,
                JSON.stringify({ aFiles, leak }));
            check(`${L}: A's run mirrors A's cell`,
                await page.evaluate((l) => window.__mirror[l].tree.readText('/nb/In[1]/.code'), lang) === `${lang}_a1`);
            await page.evaluate(async (l) => { try { await window.__mirror[l].from(); } finally { window.notebookVFS.endRun(window._cells[0]); } }, lang);
            check(`${L}: neither notebook changed`,
                JSON.stringify(await codesIn(nbA)) === JSON.stringify([`${lang}_a1`])
                && JSON.stringify(await codesIn(nbB)) === JSON.stringify([`${lang}_b1`, `${lang}_b2_secret`]),
                JSON.stringify({ a: await codesIn(nbA), b: await codesIn(nbB) }));

            // --- 2: reorder during a paused run, no kernel writes ---
            const nbR = await makeNotebook(`${L} R`, [
                { code: `${lang}_x`, lang }, { code: `${lang}_y`, lang, name: `${lang}_ynamed` }]);
            let done = run(lang, true);
            await page.waitForFunction(() => typeof window.__resume === 'function');
            await page.evaluate(() => window.moveCellDown(window._cells[0].id));
            const moved = await codesIn(nbR);
            await page.evaluate(() => { const r = window.__resume; window.__resume = null; r(); });
            await done;
            check(`${L}: reorder during a run with no kernel writes changes nothing`,
                JSON.stringify(moved) === JSON.stringify([`${lang}_y`, `${lang}_x`])
                && JSON.stringify(await codesIn(nbR)) === JSON.stringify([`${lang}_y`, `${lang}_x`]),
                JSON.stringify({ moved, after: await codesIn(nbR) }));

            // --- 3: genuine writes land on the exported cells ---
            // At export In[1] is y (named) and In[2] is x. The kernel edits
            // x through In[2] and y through its alias; then the cells are
            // swapped back before the copy-back.
            done = run(lang, true);
            await page.waitForFunction(() => typeof window.__resume === 'function');
            await page.evaluate((l) => {
                window.__mirror[l].write('/nb/In[2]/.code', `${l}_x_edited`);
                window.__mirror[l].write(`/nb/${l}_ynamed/.code`, `${l}_y_edited`);
                window.moveCellUp(window._cells[1].id);
            }, lang);
            await page.evaluate(() => { const r = window.__resume; window.__resume = null; r(); });
            await done;
            const edited = await page.evaluate(() => window._cells.map((c) => ({ code: c.code, name: c.name || '' })));
            check(`${L}: kernel writes land on the cells they were exported from`,
                JSON.stringify(edited) === JSON.stringify([
                    { code: `${lang}_x_edited`, name: '' }, { code: `${lang}_y_edited`, name: `${lang}_ynamed` }]),
                JSON.stringify(edited));

            // --- 4: named cell edited through In[N]; the alias is unchanged ---
            const nbN = await makeNotebook(`${L} N`, [{ code: `${lang}_n`, lang, name: `${lang}_nnamed` }]);
            const named = async (writes) => {
                await page.evaluate((l) => { window._cells[0].code = `${l}_n`; }, lang); // reset between cases
                const p = run(lang, true);
                await page.waitForFunction(() => typeof window.__resume === 'function');
                await page.evaluate(([l, ws]) => { for (const [path, v] of ws) window.__mirror[l].write(path, v); }, [lang, writes]);
                await page.evaluate(() => { const r = window.__resume; window.__resume = null; r(); });
                await p;
                return (await codesIn(nbN))[0];
            };
            let got = await named([['/nb/In[1]/.code', `${lang}_n_via_index`]]);
            check(`${L}: an edit to a named cell through In[1] is not undone by its unchanged alias`,
                got === `${lang}_n_via_index`, got);
            got = await named([['/nb/In[1]/.code', `${lang}_n_both`], [`/nb/${lang}_nnamed/.code`, `${lang}_n_both`]]);
            check(`${L}: the same edit through In[1] and the alias is applied`, got === `${lang}_n_both`, got);
            got = await named([['/nb/In[1]/.code', `${lang}_n_one`], [`/nb/${lang}_nnamed/.code`, `${lang}_n_two`]]);
            check(`${L}: different edits through In[1] and the alias are refused`, got === `${lang}_n`, got);
        }
    } catch (e) {
        check('test ran to completion', false, e.message);
    } finally {
        await browser.close();
    }
    console.log(allPassed ? `\nAll ${count} /nb/ mirror checks passed.` : `\nNOT all ${count} /nb/ mirror checks passed.`);
    process.exit(allPassed ? 0 : 1);
})();
