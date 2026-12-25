#!/usr/bin/env node
/**
 * Post-install check of the package manager itself (CI job "Quality", after `pnpm install`).
 *
 * GHSA-jg5c-8mvg-5wph (critical, pnpm 12.0.0 up to 12.10.0): with the global virtual store, a
 * dependency manifest whose `version` holds `../` segments makes pnpm write files outside the
 * store. This project installs with a per-project virtual store and a frozen lockfile, and CI
 * bootstraps pnpm with a patched version (pnpm/action-setup v6.1.1, pnpm 12.17.0). This check fails
 * closed if any of that stops being true:
 *   - the pnpm that ran the install is outside every range listed in `VULNERABLE`;
 *   - the effective `virtualStoreType` is `project` (an environment variable could override
 *     pnpm-workspace.yaml);
 *   - `node_modules/.pnpm` is a real directory inside the workspace, not a link to a shared store.
 * It reads only; it installs nothing.
 */
import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const VULNERABLE = [{ ghsa: 'GHSA-jg5c-8mvg-5wph', from: '12.0.0', below: '12.10.0' }];

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/** Compares two plain x.y.z versions; anything else is refused by the caller. */
export function compare(a, b) {
  const x = SEMVER.exec(a).slice(1).map(Number);
  const y = SEMVER.exec(b).slice(1).map(Number);
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

/**
 * @param {{ version: string, virtualStoreType: string, store: { exists: boolean, directory: boolean, link: boolean } }} input
 * @returns {string[]} failures; empty when the install is acceptable
 */
export function evaluate({ version, virtualStoreType, store }) {
  const failures = [];
  if (typeof version !== 'string' || !SEMVER.test(version)) {
    failures.push(`pnpm version ${JSON.stringify(version)} is not a plain release version`);
  } else {
    for (const range of VULNERABLE) {
      if (compare(version, range.from) >= 0 && compare(version, range.below) < 0) {
        failures.push(
          `pnpm ${version} is affected by ${range.ghsa} (${range.from} up to ${range.below})`,
        );
      }
    }
  }
  if (virtualStoreType !== 'project') {
    failures.push(`virtualStoreType is ${JSON.stringify(virtualStoreType)}, not "project"`);
  }
  if (!store?.exists) failures.push('node_modules/.pnpm does not exist');
  else if (store.link || !store.directory)
    failures.push('node_modules/.pnpm is not a real directory');
  return failures;
}

function pnpm(args) {
  const result = spawnSync('pnpm', args, { encoding: 'utf8' });
  if (result.status !== 0) return undefined;
  return result.stdout.trim();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let store = { exists: false, directory: false, link: false };
  try {
    const stat = lstatSync('node_modules/.pnpm');
    store = { exists: true, directory: stat.isDirectory(), link: stat.isSymbolicLink() };
  } catch {
    // reported as missing
  }
  const version = pnpm(['--version']);
  const virtualStoreType = pnpm(['config', 'get', 'virtualStoreType']);
  const failures = evaluate({ version, virtualStoreType, store });
  for (const line of failures) console.error(`FAIL  ${line}`);
  if (failures.length) process.exit(1);
  console.log(
    `pnpm ${version}: not in a known vulnerable range; per-project virtual store in node_modules/.pnpm.`,
  );
}
