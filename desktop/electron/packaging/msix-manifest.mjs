/**
 * msix-manifest.mjs — pure helpers for the Store-pilot MSIX package.
 *
 * Kept free of file-system and Windows-tool access so the decisions that are
 * easy to get subtly wrong (the Store version format, identity placeholders,
 * XML escaping, the capability list) are unit-tested on any OS. The Windows-only
 * packing step lives in build-msix.mjs.
 */

import { isDeepStrictEqual } from 'node:util';

/**
 * Identity used when the owner has not supplied the Partner Center values.
 * A package built with any of these can be installed locally for testing but
 * must never be uploaded; build-msix.mjs labels the file `-local-test`.
 */
export const PLACEHOLDER_IDENTITY = Object.freeze({
  name: 'SciREPL.FreePilot.LocalTest',
  publisher: 'CN=SciREPL Local Test',
  publisherDisplayName: 'SciREPL (local test build)',
});

/**
 * Store version from a semver app version.
 *
 * MSIX versions are Major.Minor.Build.Revision with each part 0–65535. The
 * fourth part is reserved for the Store and must be 0 in a submitted package,
 * so the three semver parts map directly and the revision is always 0.
 * Pre-release or build suffixes are rejected rather than silently dropped:
 * two different builds would otherwise share one package version and the
 * second would not install as an update.
 */
export function storeVersion(appVersion) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(appVersion).trim());
  if (!match) {
    throw new Error(`App version "${appVersion}" is not plain Major.Minor.Patch; MSIX needs a numeric version.`);
  }
  const parts = match.slice(1, 4).map(Number);
  if (parts.some((n) => n > 65535)) {
    throw new Error(`App version "${appVersion}" has a part above 65535, which MSIX cannot represent.`);
  }
  // The Store rejects a package whose major version is 0.
  // https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/app-package-requirements
  if (parts[0] === 0) {
    throw new Error(`App version "${appVersion}" has major version 0, which the Store does not accept.`);
  }
  return `${parts.join('.')}.0`;
}

/**
 * Resolve the package identity from the environment.
 *
 * All three values come from Partner Center (Product identity page) once the
 * owner has reserved the name. They are supplied together or not at all: a
 * half-configured identity is an error, not a silent mix with placeholders.
 */
export function resolveIdentity(env = {}) {
  // Trimmed: a value pasted with a trailing space or CR must not become part
  // of the identity.
  const clean = (v) => (typeof v === 'string' ? v.trim() : v);
  const supplied = {
    name: clean(env.SCIREPL_MSIX_IDENTITY_NAME),
    publisher: clean(env.SCIREPL_MSIX_PUBLISHER),
    publisherDisplayName: clean(env.SCIREPL_MSIX_PUBLISHER_DISPLAY_NAME),
  };
  const given = Object.values(supplied).filter((v) => v !== undefined && v !== '');
  if (given.length === 0) return { ...PLACEHOLDER_IDENTITY, placeholder: true };
  if (given.length !== 3) {
    throw new Error(
      'Set all of SCIREPL_MSIX_IDENTITY_NAME, SCIREPL_MSIX_PUBLISHER and ' +
      'SCIREPL_MSIX_PUBLISHER_DISPLAY_NAME (from Partner Center), or none of them for a local test build.'
    );
  }
  // Package name: 3–50 characters, letters, digits, '.' and '-', not ending
  // in '.'. MakeAppx enforces the full schema (reserved names and so on).
  if (!/^[A-Za-z0-9.-]{3,50}$/.test(supplied.name) || supplied.name.endsWith('.')) {
    throw new Error(`SCIREPL_MSIX_IDENTITY_NAME "${supplied.name}" is not a valid package name.`);
  }
  // Publisher is a distinguished name, as Partner Center shows it (CN=…).
  if (!/^CN=/.test(supplied.publisher)) {
    throw new Error('SCIREPL_MSIX_PUBLISHER must be the full distinguished name from Partner Center, starting "CN=".');
  }
  const placeholder = Object.entries(PLACEHOLDER_IDENTITY).some(([k, v]) => supplied[k] === v);
  return { ...supplied, placeholder };
}

/**
 * Whether this build is the pilot's upgrade-test package (B): a real-identity
 * package whose only difference from its commit is the scripted patch-version
 * raise. Anything other than exactly '1' is an error, not a silent no.
 */
export function resolveUpgradeTest(env = {}) {
  const v = env.SCIREPL_MSIX_UPGRADE_TEST;
  if (v === undefined || v === '') return false;
  if (v === '1') return true;
  throw new Error(`SCIREPL_MSIX_UPGRADE_TEST must be 1 or unset, not "${v}".`);
}

/**
 * The package file name. Only a real-identity package that is not an upgrade
 * test has no suffix. The suffix is a warning to people, not an upload guard:
 * the pilot identifies the one upload candidate by its recorded hash.
 */
export function msixFileName({ version, placeholder, upgradeTest }) {
  const suffix = placeholder ? '-local-test' : upgradeTest ? '-upgrade-test' : '';
  return `SciREPL-${version}-x64${suffix}.msix`;
}

/**
 * The files an upgrade-test package may differ in from its commit, and how
 * each may differ: `npm version patch --no-git-tag-version` changes the
 * version in both package files, and `npm run licenses:generate` rewrites the
 * notices, which name the app version.
 */
export const UPGRADE_TEST_CHANGES = Object.freeze([
  'package.json',
  'package-lock.json',
  'THIRD_PARTY_NOTICES.md',
  'www/open-source-licenses.html',
  'www/js/kernel_config.js',
]);

/** Generated files whose only allowed change is the app version string. */
const VERSION_ONLY_FILES = Object.freeze(['THIRD_PARTY_NOTICES.md', 'www/open-source-licenses.html', 'www/js/kernel_config.js']);

function semverParts(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v));
  return m ? m.slice(1).map(Number) : null;
}

/** Paths in `git status --porcelain` output; a rename lists both sides. */
export function porcelainPaths(porcelain) {
  const paths = [];
  for (const line of String(porcelain).split(/\r?\n/)) {
    if (!line.trim()) continue;
    for (const p of line.slice(3).split(' -> ')) paths.push(p.replace(/^"|"$/g, ''));
  }
  return paths;
}

/**
 * Check an upgrade-test checkout against its commit: which files changed and
 * what changed in them. `files` maps each changed path to
 * `{ committed, current }` text (committed is null for a new file).
 * Returns `{ problems, from, to }`; the checkout is acceptable only when
 * problems is empty.
 *
 * - Only UPGRADE_TEST_CHANGES may change, and package.json must.
 * - package.json: identical except `version`, which must rise.
 * - package-lock.json: identical except its two copies of the root version
 *   (`version` and `packages[""].version`).
 * - The notices and www/js/kernel_config.js (configure-build writes the app
 *   version into it): identical once the new version is written back as the
 *   old one. That cannot catch an edit that only swaps the two version
 *   strings, which is harmless.
 */
export function upgradeTestProblems(porcelain, files) {
  const problems = [];
  const changed = [...new Set(porcelainPaths(porcelain))];
  for (const p of changed) {
    if (!UPGRADE_TEST_CHANGES.includes(p)) problems.push(`${p} changed; an upgrade-test package may change only ${UPGRADE_TEST_CHANGES.join(', ')}`);
  }
  if (!changed.includes('package.json')) {
    problems.push('package.json is unchanged: an upgrade-test package needs the scripted version raise');
    return { problems, from: null, to: null };
  }
  const parse = (p, side) => {
    try { return JSON.parse(files[p][side]); } catch { problems.push(`${p} (${side}) is not valid JSON`); return null; }
  };
  const pkgOld = parse('package.json', 'committed');
  const pkgNew = parse('package.json', 'current');
  if (!pkgOld || !pkgNew) return { problems, from: null, to: null };
  const from = pkgOld.version;
  const to = pkgNew.version;
  const a = semverParts(from);
  const b = semverParts(to);
  if (!a || !b) problems.push(`package.json versions are not x.y.z: ${from} -> ${to}`);
  else {
    const cmp = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    if (cmp >= 0) problems.push(`package.json version ${to} is not higher than ${from}`);
  }
  if (!isDeepStrictEqual({ ...pkgNew, version: from }, pkgOld)) {
    problems.push('package.json changed in more than its version');
  }
  if (changed.includes('package-lock.json')) {
    const lockOld = parse('package-lock.json', 'committed');
    const lockNew = parse('package-lock.json', 'current');
    if (lockOld && lockNew) {
      const restored = { ...lockNew, version: lockOld.version };
      if (lockNew.packages && lockNew.packages[''] && lockOld.packages && lockOld.packages['']) {
        restored.packages = { ...lockNew.packages, '': { ...lockNew.packages[''], version: lockOld.packages[''].version } };
      }
      if (lockNew.version !== to) problems.push(`package-lock.json version is ${lockNew.version}, not ${to}`);
      if (!isDeepStrictEqual(restored, lockOld)) problems.push('package-lock.json changed in more than its root version');
    }
  }
  for (const p of VERSION_ONLY_FILES) {
    if (!changed.includes(p)) continue;
    const { committed, current } = files[p] || {};
    if (committed == null || current == null || String(current).split(to).join(from) !== committed) {
      problems.push(`${p} changed in more than the app version`);
    }
  }
  return { problems, from, to };
}

export function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Windows 10 1903. From this version MSIX file-system virtualization reads
 * existing AppData files in place and redirects only new ones; earlier
 * versions copy on write. Requiring 1903 leaves one behaviour to test, and
 * all earlier Windows 10 versions are out of support.
 */
export const MIN_WINDOWS_VERSION = '10.0.18362.0';

/** Logo files the manifest references, with their pixel sizes. */
export const LOGO_ASSETS = Object.freeze([
  { file: 'StoreLogo.png', size: 50 },
  { file: 'Square44x44Logo.png', size: 44 },
  { file: 'Square150x150Logo.png', size: 150 },
]);

/**
 * The only capability declared. runFullTrust is what every packaged Win32 /
 * Electron app needs to start its own executable; it is a restricted capability
 * the Store accepts for desktop apps. Network access needs no capability for a
 * full-trust process. Add nothing here without a reviewed reason.
 */
export const CAPABILITIES = Object.freeze(['runFullTrust']);

/**
 * AppxManifest.xml for the Free Electron pilot.
 *
 * @param {object} o
 * @param {{name:string,publisher:string,publisherDisplayName:string}} o.identity
 * @param {string} o.version          Store version, from storeVersion()
 * @param {string} [o.arch]           'x64' (only x64 is piloted)
 * @param {string} [o.displayName]
 * @param {string} [o.description]
 * @param {string[]} [o.languages]    manifest resource languages; these become
 *                                    the Store listing languages
 */
export function buildManifest({
  identity,
  version,
  arch = 'x64',
  displayName = 'SciREPL',
  description = 'Run code and work with scientific notebooks on your PC.',
  languages = ['en-us'],
}) {
  if (arch !== 'x64') throw new Error(`Only x64 is piloted; got ${arch}.`);
  if (!/^\d+\.\d+\.\d+\.0$/.test(version)) throw new Error(`Version "${version}" must come from storeVersion().`);
  if (!languages.length) throw new Error('At least one manifest language is required.');
  const e = xmlEscape;
  return `<?xml version="1.0" encoding="utf-8"?>
<Package
  xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
  xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
  xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
  IgnorableNamespaces="uap rescap">
  <Identity Name="${e(identity.name)}" Publisher="${e(identity.publisher)}" Version="${e(version)}" ProcessorArchitecture="${e(arch)}" />
  <Properties>
    <DisplayName>${e(displayName)}</DisplayName>
    <PublisherDisplayName>${e(identity.publisherDisplayName)}</PublisherDisplayName>
    <Logo>Assets\\StoreLogo.png</Logo>
  </Properties>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="${MIN_WINDOWS_VERSION}" MaxVersionTested="10.0.22621.0" />
  </Dependencies>
  <Resources>
${languages.map((l) => `    <Resource Language="${e(l)}" />`).join('\n')}
  </Resources>
  <Applications>
    <Application Id="SciREPL" Executable="SciREPL.exe" EntryPoint="Windows.FullTrustApplication">
      <uap:VisualElements
        DisplayName="${e(displayName)}"
        Description="${e(description)}"
        BackgroundColor="transparent"
        Square150x150Logo="Assets\\Square150x150Logo.png"
        Square44x44Logo="Assets\\Square44x44Logo.png" />
    </Application>
  </Applications>
  <Capabilities>
${CAPABILITIES.map((c) => `    <rescap:Capability Name="${e(c)}" />`).join('\n')}
  </Capabilities>
</Package>
`;
}
