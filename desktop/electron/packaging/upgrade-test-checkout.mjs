/**
 * upgrade-test-checkout.mjs — read a checkout's uncommitted changes and check
 * them with upgradeTestProblems (msix-manifest.mjs). Used by build-msix.mjs for
 * the pilot's real-identity package B; tested against a temporary git repo.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { porcelainPaths, upgradeTestProblems } from './msix-manifest.mjs';

function git(repoRoot, args) {
  // Untrimmed: porcelain lines start with a status column that may be a space.
  return execFileSync('git', args, {
    cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024,
  });
}

/**
 * `{ problems, from, to, porcelain }` for the checkout at repoRoot, compared
 * with its HEAD commit. Tracked files only, as for any real-identity build.
 */
export function checkUpgradeTestCheckout(repoRoot) {
  const porcelain = git(repoRoot, ['status', '--porcelain', '--untracked-files=no']);
  const files = {};
  for (const p of porcelainPaths(porcelain)) {
    let committed = null;
    try { committed = git(repoRoot, ['show', `HEAD:${p}`]); } catch { /* new file */ }
    const abs = path.join(repoRoot, p);
    files[p] = { committed, current: existsSync(abs) ? readFileSync(abs, 'utf8') : null };
  }
  return { ...upgradeTestProblems(porcelain, files), porcelain };
}
