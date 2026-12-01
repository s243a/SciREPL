/**
 * msix-manifest.unit.test.mjs — the Store-pilot manifest decisions.
 *
 * Pure Node: no Electron binary, no display, no Windows SDK.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createReporter } from './reporter.mjs';
import {
  storeVersion, resolveIdentity, buildManifest, xmlEscape,
  resolveUpgradeTest, msixFileName, upgradeTestProblems, porcelainPaths, UPGRADE_TEST_CHANGES,
  PLACEHOLDER_IDENTITY, CAPABILITIES, LOGO_ASSETS, MIN_WINDOWS_VERSION,
} from '../packaging/msix-manifest.mjs';
import { checkUpgradeTestCheckout } from '../packaging/upgrade-test-checkout.mjs';

function throws(fn) {
  try { fn(); return false; } catch { return true; }
}

const REAL_ENV = {
  SCIREPL_MSIX_IDENTITY_NAME: '12345Example.SciREPL',
  SCIREPL_MSIX_PUBLISHER: 'CN=00000000-1111-2222-3333-444444444444',
  SCIREPL_MSIX_PUBLISHER_DISPLAY_NAME: 'Example Publisher',
};

export default async function run() {
  const r = createReporter('msix-manifest');

  r.log('semver maps to a Store version with revision 0', storeVersion('1.5.0') === '1.5.0.0');
  r.log('whitespace around the version is tolerated', storeVersion(' 2.10.3 ') === '2.10.3.0');
  r.log('pre-release suffix is rejected, not dropped', throws(() => storeVersion('1.6.0-rc.1')));
  r.log('two-part version is rejected', throws(() => storeVersion('1.6')));
  r.log('part above 65535 is rejected', throws(() => storeVersion('1.65536.0')));
  r.log('0.0.0 is rejected', throws(() => storeVersion('0.0.0')));
  r.log('major version 0 is rejected (Store rule)', throws(() => storeVersion('0.1.0')));
  r.log('65535 is the largest accepted part', storeVersion('1.65535.0') === '1.65535.0.0');

  const local = resolveIdentity({});
  r.log('no identity variables gives the marked placeholder', local.placeholder === true && local.name === PLACEHOLDER_IDENTITY.name);
  const real = resolveIdentity(REAL_ENV);
  r.log('a full Partner Center identity is used as given', real.placeholder === false && real.name === REAL_ENV.SCIREPL_MSIX_IDENTITY_NAME);
  r.log('a partial identity is an error', throws(() => resolveIdentity({ SCIREPL_MSIX_IDENTITY_NAME: 'A.B' })));
  r.log('publisher must be a distinguished name', throws(() => resolveIdentity({ ...REAL_ENV, SCIREPL_MSIX_PUBLISHER: 'Example' })));
  r.log('invalid package name is rejected', throws(() => resolveIdentity({ ...REAL_ENV, SCIREPL_MSIX_IDENTITY_NAME: 'bad name!' })));
  r.log('package name ending in a dot is rejected', throws(() => resolveIdentity({ ...REAL_ENV, SCIREPL_MSIX_IDENTITY_NAME: 'Example.SciREPL.' })));
  r.log('pasted whitespace and CR are trimmed from identity values',
    resolveIdentity({ ...REAL_ENV, SCIREPL_MSIX_PUBLISHER: ` ${REAL_ENV.SCIREPL_MSIX_PUBLISHER}\r\n` }).publisher === REAL_ENV.SCIREPL_MSIX_PUBLISHER);
  r.log('a placeholder value passed explicitly is still flagged',
    resolveIdentity({ ...REAL_ENV, SCIREPL_MSIX_PUBLISHER: PLACEHOLDER_IDENTITY.publisher }).placeholder === true);

  r.log('XML escaping covers all five entities', xmlEscape(`<a & "b" 'c'>`) === '&lt;a &amp; &quot;b&quot; &apos;c&apos;&gt;');

  const xml = buildManifest({ identity: real, version: storeVersion('1.5.0') });
  r.log('manifest carries the identity and Store version',
    xml.includes(`Name="${REAL_ENV.SCIREPL_MSIX_IDENTITY_NAME}"`) && xml.includes('Version="1.5.0.0"'));
  r.log('manifest is a full-trust desktop entry point',
    xml.includes('EntryPoint="Windows.FullTrustApplication"') && xml.includes('Executable="SciREPL.exe"') && xml.includes('Name="Windows.Desktop"'));
  const declared = [...xml.matchAll(/Capability Name="([^"]+)"/g)].map((m) => m[1]);
  r.log('only runFullTrust is declared', declared.length === 1 && declared[0] === 'runFullTrust' && CAPABILITIES.length === 1);
  const referenced = new Set([...xml.matchAll(/Assets\\([A-Za-z0-9x]+\.png)/g)].map((m) => m[1]));
  r.log('the manifest references exactly the rendered logo files',
    referenced.size === LOGO_ASSETS.length && LOGO_ASSETS.every((a) => referenced.has(a.file)), [...referenced].join(', '));
  r.log('the minimum Windows version is 1903 (one AppData virtualization behaviour)',
    MIN_WINDOWS_VERSION === '10.0.18362.0' && xml.includes(`MinVersion="${MIN_WINDOWS_VERSION}"`));
  const odd = buildManifest({ identity: { ...real, name: 'A.B', publisher: 'CN="Q & R", O=<S>' }, version: '1.0.0.0' });
  r.log('identity attributes are escaped',
    odd.includes('Publisher="CN=&quot;Q &amp; R&quot;, O=&lt;S&gt;"') && !odd.includes('CN="Q'));
  r.log('publisher display name is escaped',
    buildManifest({ identity: { ...real, publisherDisplayName: 'A & B' }, version: '1.0.0.0' }).includes('A &amp; B'));
  r.log('a non-Store version is refused', throws(() => buildManifest({ identity: real, version: '1.5.0.3' })));
  r.log('a non-x64 architecture is refused', throws(() => buildManifest({ identity: real, version: '1.5.0.0', arch: 'arm64' })));

  // Upload-candidate naming and the upgrade-test (pilot B) exemption.
  r.log('only a real-identity, non-upgrade-test package has no suffix',
    msixFileName({ version: '1.5.0.0', placeholder: false, upgradeTest: false }) === 'SciREPL-1.5.0.0-x64.msix'
      && msixFileName({ version: '1.5.1.0', placeholder: false, upgradeTest: true }) === 'SciREPL-1.5.1.0-x64-upgrade-test.msix'
      && msixFileName({ version: '1.5.0.0', placeholder: true, upgradeTest: false }) === 'SciREPL-1.5.0.0-x64-local-test.msix');
  r.log('SCIREPL_MSIX_UPGRADE_TEST is 1 or unset; anything else is an error',
    resolveUpgradeTest({}) === false && resolveUpgradeTest({ SCIREPL_MSIX_UPGRADE_TEST: '' }) === false
      && resolveUpgradeTest({ SCIREPL_MSIX_UPGRADE_TEST: '1' }) === true
      && throws(() => resolveUpgradeTest({ SCIREPL_MSIX_UPGRADE_TEST: 'yes' })));
  r.log('porcelain paths include both sides of a rename',
    porcelainPaths(' M package.json\nR  a.js -> b.js\n').join() === 'package.json,a.js,b.js');

  const pkg = (version, extra = {}) => `${JSON.stringify({ name: 'sci-repl', version, scripts: { test: 'x' }, ...extra }, null, 2)}\n`;
  const lock = (version, dep = '1.0.0') => `${JSON.stringify({
    name: 'sci-repl', version, lockfileVersion: 3,
    packages: { '': { name: 'sci-repl', version }, 'node_modules/dep': { version: dep } },
  }, null, 2)}\n`;
  const notices = (v) => `# Notices\nSciREPL ${v}\nfoo 2.0.0 MIT\n`;
  const html = (v) => `<h1>SciREPL ${v}</h1><p>bar 3.1.0</p>\n`;
  const kcfg = (v, timeout = 30000) => `window.KERNEL_CONFIG = {"app":{"version":"${v}"},"components":{"scirepl":{"version":"${v}"},"python":{"timeoutMs":${timeout}}}};\n`;
  const bumped = () => ({
    'package.json': { committed: pkg('1.5.0'), current: pkg('1.5.1') },
    'package-lock.json': { committed: lock('1.5.0'), current: lock('1.5.1') },
    'THIRD_PARTY_NOTICES.md': { committed: notices('1.5.0'), current: notices('1.5.1') },
    'www/open-source-licenses.html': { committed: html('1.5.0'), current: html('1.5.1') },
    'www/js/kernel_config.js': { committed: kcfg('1.5.0'), current: kcfg('1.5.1') },
  });
  const ALL = UPGRADE_TEST_CHANGES.map((p) => ` M ${p}`).join('\n');
  const ok = upgradeTestProblems(ALL, bumped());
  r.log('upgrade test: the scripted version raise and regenerated notices pass',
    ok.problems.length === 0 && ok.from === '1.5.0' && ok.to === '1.5.1', ok.problems.join('; '));
  let f = bumped(); f['package.json'].current = pkg('1.5.1', { dependencies: { evil: '1.0.0' } });
  r.log('upgrade test: an unrelated package.json edit is rejected',
    upgradeTestProblems(ALL, f).problems.some((p) => /package\.json changed in more than its version/.test(p)));
  f = bumped(); f['package.json'].current = pkg('1.5.1').replace('"x"', '"y"');
  r.log('upgrade test: a changed npm script is rejected', upgradeTestProblems(ALL, f).problems.length === 1);
  f = bumped(); f['package-lock.json'].current = lock('1.5.1', '1.0.1');
  r.log('upgrade test: a dependency change in the lockfile is rejected',
    upgradeTestProblems(ALL, f).problems.some((p) => /package-lock\.json changed in more than its root version/.test(p)));
  f = bumped(); f['package-lock.json'].current = lock('1.5.2');
  r.log('upgrade test: a lockfile version that disagrees with package.json is rejected', upgradeTestProblems(ALL, f).problems.length >= 1);
  f = bumped(); f['THIRD_PARTY_NOTICES.md'].current = `${notices('1.5.1')}extra\n`;
  r.log('upgrade test: notices that change beyond the version are rejected', upgradeTestProblems(ALL, f).problems.length === 1);
  f = bumped(); f['package.json'].current = pkg('1.5.0');
  r.log('upgrade test: a version that does not rise is rejected',
    upgradeTestProblems(ALL, f).problems.some((p) => /not higher/.test(p)));
  f = bumped(); f['www/js/kernel_config.js'].current = kcfg('1.5.1', 1);
  r.log('upgrade test: a kernel_config.js change beyond the version is rejected',
    upgradeTestProblems(ALL, f).problems.some((p) => /kernel_config\.js changed in more than the app version/.test(p)));
  r.log('upgrade test: any other changed file is rejected',
    upgradeTestProblems(`${ALL}\n M www/js/app.js`, { ...bumped(), 'www/js/app.js': { committed: 'a', current: 'b' } })
      .problems.some((p) => /www\/js\/app\.js changed/.test(p)));
  r.log('upgrade test: a rename into an allowed path is rejected',
    upgradeTestProblems(`${ALL}\nR  evil.js -> THIRD_PARTY_NOTICES.md`, bumped()).problems.some((p) => /evil\.js/.test(p)));
  r.log('upgrade test: without the version raise it is not an upgrade test',
    upgradeTestProblems('', {}).problems.some((p) => /package\.json is unchanged/.test(p)));

  // The same check on a real git checkout, as build-msix.mjs runs it: git's
  // own status output, where the first line starts with a space.
  const repo = mkdtempSync(path.join(tmpdir(), 'scirepl-upgrade-test-'));
  try {
    const g = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd: repo, stdio: 'ignore' });
    const write = (p, text) => writeFileSync(path.join(repo, p), text);
    g('init', '-q');
    mkdirSync(path.join(repo, 'www', 'js'), { recursive: true });
    const committed = bumped();
    for (const [p, v] of Object.entries(committed)) write(p, v.committed);
    write('www/app.js', 'ok\n');
    g('add', '-A'); g('commit', '-q', '-m', 'base');
    r.log('checkout: a clean checkout is not an upgrade test',
      checkUpgradeTestCheckout(repo).problems.some((p) => /package\.json is unchanged/.test(p)));
    for (const [p, v] of Object.entries(committed)) write(p, v.current);
    const good = checkUpgradeTestCheckout(repo);
    r.log("checkout: git's status output for the scripted raise passes (leading-space status column)",
      good.problems.length === 0 && good.to === '1.5.1' && /^ M /.test(good.porcelain), good.problems.join('; '));
    write('package.json', pkg('1.5.1', { dependencies: { evil: '1.0.0' } }));
    r.log('checkout: an unrelated package.json edit is rejected',
      checkUpgradeTestCheckout(repo).problems.some((p) => /more than its version/.test(p)));
    write('package.json', committed['package.json'].current);
    write('package-lock.json', lock('1.5.1', '9.9.9'));
    r.log('checkout: an unrelated lockfile edit is rejected',
      checkUpgradeTestCheckout(repo).problems.some((p) => /more than its root version/.test(p)));
    write('package-lock.json', committed['package-lock.json'].current);
    write('www/app.js', 'changed\n');
    r.log('checkout: a change to any other tracked file is rejected',
      checkUpgradeTestCheckout(repo).problems.some((p) => /www\/app\.js changed/.test(p)));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  return r.summary();
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().then((s) => process.exit(s.failed > 0 ? 1 : 0));
}
