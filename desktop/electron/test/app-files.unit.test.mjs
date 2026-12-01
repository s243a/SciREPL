/**
 * app-files.unit.test.mjs — which www/ files the desktop package may hold
 * (packaging/app-files.mjs), against a temporary git checkout.
 *
 * Pure Node plus git: no Electron binary, no display, no Windows SDK.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReporter } from './reporter.mjs';
import {
  appFileByteProblems, appFileProblems, describeAppFileProblems, expectedAppFiles, expectedAppFilesFor, listFiles, RUNTIME_RECEIPT,
} from '../packaging/app-files.mjs';

export default async function run() {
  const r = createReporter('app-files');

  const exp = expectedAppFiles({ tracked: ['index.html', 'pro/index.html', 'js/app.js'], bundles: [['vendor/x/a.js']] });
  r.log('the expected set is tracked files plus bundle files, without pro/',
    [...exp].sort().join() === 'index.html,js/app.js,vendor/x/a.js', [...exp].join());
  const p = appFileProblems(['index.html', 'js/app.js', 'test_fixtures/w.whl'], exp);
  r.log('an extra file is unexpected and a missing one is missing',
    p.unexpected.join() === 'test_fixtures/w.whl' && p.missing.join() === 'vendor/x/a.js');
  r.log('no differences give no message', describeAppFileProblems(appFileProblems([...exp], exp), 'x') === null);

  const h = (text) => createHash('sha256').update(text).digest('hex');
  const repo = mkdtempSync(path.join(tmpdir(), 'scirepl-app-files-'));
  try {
    const g = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
    const write = (rel, text) => {
      const abs = path.join(repo, ...rel.split('/'));
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, text);
    };
    g('init', '-q');
    write('.gitignore', 'www/vendor/pyodide/\nwww/test_fixtures/\n');
    write('www/index.html', '<html>');
    write('www/js/app.js', 'ok');
    write('www/pro/index.html', 'pro');
    g('add', '-A'); g('commit', '-q', '-m', 'base');
    // A fetched bundle with its receipt, and an ignored test fixture.
    write('www/vendor/pyodide/pyodide.js', 'py');
    write('www/vendor/pyodide/sub/lib.wasm', 'wasm');
    write(`www/vendor/pyodide/${RUNTIME_RECEIPT}`, JSON.stringify({
      inventory: [{ path: 'pyodide.js', size: 2, sha256: h('py') }, { path: 'sub/lib.wasm', size: 4, sha256: h('wasm') }],
    }));
    write('www/test_fixtures/pkg-1.0-py3-none-any.whl', 'fixture');

    const expected = expectedAppFilesFor(repo, ['vendor/pyodide']);
    r.log('a checkout: tracked files and the bundle inventory are expected, pro/ is not',
      [...expected].sort().join() === `index.html,js/app.js,vendor/pyodide/${RUNTIME_RECEIPT},vendor/pyodide/pyodide.js,vendor/pyodide/sub/lib.wasm`,
      [...expected].sort().join());
    const whole = appFileProblems(listFiles(path.join(repo, 'www')).filter((f) => !f.startsWith('pro/')), expected);
    r.log('an ignored file under www/ (test_fixtures) is flagged, the bundle is not',
      whole.unexpected.join() === 'test_fixtures/pkg-1.0-py3-none-any.whl' && whole.missing.length === 0, JSON.stringify(whole));

    // Bytes: a packed copy of exactly the expected files, then stale ones.
    const packed = path.join(repo, 'packed');
    for (const rel of expected) {
      mkdirSync(path.dirname(path.join(packed, rel)), { recursive: true });
      cpSync(path.join(repo, 'www', rel), path.join(packed, rel));
    }
    const bytes = (rel) => appFileByteProblems({ packedWww: packed, repoRoot: repo, files: expected, bundleDirs: ['vendor/pyodide'] });
    r.log('bytes: a faithful packed copy has no stale files', bytes().length === 0, bytes().join());
    writeFileSync(path.join(packed, 'js', 'app.js'), 'stale');
    r.log('bytes: a tracked file with the right name and other bytes is flagged', bytes().join() === 'js/app.js', bytes().join());
    cpSync(path.join(repo, 'www', 'js', 'app.js'), path.join(packed, 'js', 'app.js'));
    write('www/vendor/pyodide/pyodide.js', 'changed after fetch');
    cpSync(path.join(repo, 'www', 'vendor', 'pyodide', 'pyodide.js'), path.join(packed, 'vendor', 'pyodide', 'pyodide.js'));
    r.log('bytes: a bundle file is checked against its receipt, not the working copy',
      bytes().join() === 'vendor/pyodide/pyodide.js', bytes().join());
    write('www/vendor/pyodide/pyodide.js', 'py');

    write('www/vendor/pyodide/stray.js', 'not inventoried');
    r.log('a file in a bundle directory that its receipt does not list is flagged',
      appFileProblems(listFiles(path.join(repo, 'www')), expected).unexpected.includes('vendor/pyodide/stray.js'));
    rmSync(path.join(repo, 'www', 'vendor', 'pyodide', RUNTIME_RECEIPT));
    let threw = false;
    try { expectedAppFilesFor(repo, ['vendor/pyodide']); } catch (e) { threw = /fetch:bundles/.test(e.message); }
    r.log('a bundle without its receipt is an error, not an empty bundle', threw);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  return r.summary();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const s = await run();
  process.exitCode = s.failed ? 1 : 0;
}
