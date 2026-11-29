/**
 * app-files.mjs — which files under www/ the desktop package may contain.
 *
 * A clean `git status` does not rule out ignored files under www/ (for example
 * www/test_fixtures/, built by the test suite), and the packaged app serves
 * whatever is in its www/. So the package holds exactly:
 *
 *   - the files git tracks under www/ (minus EXCLUDED_FROM_PACKAGE), and
 *   - for each bundled runtime, the files its completion receipt
 *     (SCIREPL_RUNTIME_PROVENANCE.json, written by fetch-bundles) inventories,
 *     plus the receipt itself.
 *
 * build-portable.mjs stages only these; build-msix.mjs checks that the packed
 * tree holds exactly these paths, and that each file's bytes match its build
 * input: a tracked file the checkout's copy (which the clean-checkout or
 * upgrade-test check ties to the commit), a bundle file its receipt's SHA-256.
 * Paths are relative to www/, with '/' separators. This covers resources/www
 * only, not the shell in app.asar.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

/** Never packaged: the Pro landing page (see build-portable.mjs). */
export const EXCLUDED_FROM_PACKAGE = Object.freeze(['pro']);

/** The bundled runtimes' directories under www/, for the Free profiles. */
export const BUNDLE_DIRS = Object.freeze(['vendor/pyodide', 'vendor/swipl', 'vendor/scittle']);

export const RUNTIME_RECEIPT = 'SCIREPL_RUNTIME_PROVENANCE.json';

const toPosix = (p) => p.split(path.sep).join('/');

function excluded(rel) {
  return EXCLUDED_FROM_PACKAGE.some((ex) => rel === ex || rel.startsWith(`${ex}/`));
}

/** Files git tracks under www/, relative to www/. Throws if git fails. */
export function trackedWwwFiles(repoRoot) {
  const out = execFileSync('git', ['ls-files', '-z', '--', 'www'], {
    cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
  });
  return out.split('\0').filter(Boolean).map((p) => p.replace(/^www\//, ''));
}

/** A bundle's receipt inventory, relative to www/, receipt included. Throws without a receipt. */
export function bundleFiles(wwwRoot, dir) {
  const receiptPath = path.join(wwwRoot, ...dir.split('/'), RUNTIME_RECEIPT);
  if (!existsSync(receiptPath)) throw new Error(`www/${dir} has no ${RUNTIME_RECEIPT}: run npm run fetch:bundles`);
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  if (!Array.isArray(receipt.inventory) || !receipt.inventory.length) throw new Error(`www/${dir}/${RUNTIME_RECEIPT} has no inventory`);
  return [`${dir}/${RUNTIME_RECEIPT}`, ...receipt.inventory.map((item) => `${dir}/${item.path}`)];
}

/** Pure: the expected set from the tracked list and the bundles' lists. */
export function expectedAppFiles({ tracked, bundles }) {
  return new Set([...tracked, ...bundles.flat()].map((p) => p.replace(/\\/g, '/')).filter((p) => !excluded(p)));
}

/** The expected set for a checkout. */
export function expectedAppFilesFor(repoRoot, bundleDirs = BUNDLE_DIRS) {
  const wwwRoot = path.join(repoRoot, 'www');
  return expectedAppFiles({
    tracked: trackedWwwFiles(repoRoot),
    bundles: bundleDirs.map((d) => bundleFiles(wwwRoot, d)),
  });
}

/** Every file under root, relative, '/' separators. */
export function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else out.push(toPosix(path.relative(root, abs)));
    }
  };
  walk(root);
  return out;
}

/** Pure: what differs between a file list and the expected set. */
export function appFileProblems(actual, expected) {
  const have = new Set(actual);
  const unexpected = actual.filter((p) => !expected.has(p)).sort();
  const missing = [...expected].filter((p) => !have.has(p)).sort();
  return { unexpected, missing };
}

/** One message for a difference, or null. */
export function describeAppFileProblems({ unexpected, missing }, where) {
  if (!unexpected.length && !missing.length) return null;
  const show = (list) => list.slice(0, 10).map((p) => `    ${p}`).join('\n') + (list.length > 10 ? `\n    ... and ${list.length - 10} more` : '');
  const parts = [];
  if (unexpected.length) parts.push(`  not tracked by git and not in a bundle receipt (${unexpected.length}):\n${show(unexpected)}`);
  if (missing.length) parts.push(`  expected but absent (${missing.length}):\n${show(missing)}`);
  return `${where} does not hold exactly the tracked web files and the bundled runtimes:\n${parts.join('\n')}`;
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/**
 * Files under packedWww whose bytes differ from their build input. `files`
 * is the expected set (already checked to equal the packed paths). Bundle
 * files are compared with their receipt's SHA-256; the receipt itself and
 * every tracked file with the checkout's copy.
 */
export function appFileByteProblems({ packedWww, repoRoot, files, bundleDirs = BUNDLE_DIRS }) {
  const wwwRoot = path.join(repoRoot, 'www');
  const receiptHashes = new Map();
  for (const dir of bundleDirs) {
    const receipt = JSON.parse(readFileSync(path.join(wwwRoot, ...dir.split('/'), RUNTIME_RECEIPT), 'utf8'));
    for (const item of receipt.inventory) receiptHashes.set(`${dir}/${item.path}`, String(item.sha256).toLowerCase());
  }
  const problems = [];
  for (const rel of files) {
    const packed = path.join(packedWww, ...rel.split('/'));
    const want = receiptHashes.has(rel) ? receiptHashes.get(rel) : sha256(path.join(wwwRoot, ...rel.split('/')));
    if (sha256(packed) !== want) problems.push(rel);
  }
  return problems.sort();
}
