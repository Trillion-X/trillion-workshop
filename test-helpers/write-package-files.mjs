// test-helpers/write-package-files.mjs
//
// Purpose: writes package-files.json at the Workshop's top folder: for every tool row, the files its run is laid out with
// (test-helpers/tool-row-imports.mjs `packageFilesByRow`): the row's own declared invoke.files.package_files, then a package item for
// every file its entry programs reach through a relative import that the row does not declare, then the npm packages its bare
// imports need. The engine reads this file from an installed copy (trillion-rust src/tool_runs/tools/catalog.rs
// `apply_package_files`, tool-runs.json `package_files_file`) and lays each row out with it, so a row never starts without a
// module it imports: the hand-kept lists missed 6,471 files across 615 rows on Nov 19 2026, and every function tool that ran
// tools/workflows/do-work/run-a-function.mjs, tool:run-workflow-definition among them, stopped with ERR_MODULE_NOT_FOUND.
//
//   node test-helpers/write-package-files.mjs            writes package-files.json from HEAD
//   node test-helpers/write-package-files.mjs --check    exits 1 when the file is not what HEAD makes (test/package-files.test.mjs)
//   node test-helpers/write-package-files.mjs --print --repo CHECKOUT --base BASE --ref REF
//                                                        prints the file REF should hold when it lands on BASE (packageFilesAfter):
//                                                        how a sync of copied tools lands a tool's rows with the tool itself
//
// The walk reads git objects at HEAD, so the file is made from a commit: commit the code change, run this, commit the file.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalJson } from '../tools/content-identity/read-data/identity.mjs';
import { layoutProblems } from '../tools/workflows/do-work/pin-a-commit-by-its-files.mjs';
import { packageFilesByRow, refusedModules } from './tool-row-imports.mjs';

export const PACKAGE_FILES = 'package-files.json';

// The file is made from a tree that holds the newest origin/main. A tree older than it regenerates the file from old code and
// drops what the newer main added (the 2026-11-19 regenerations dropped 68 WhatsApp packages and 58 rows that way). A checkout
// is judged by its HEAD after a fetch of origin; an export (no .git) names the commit it was made from in BASE, and MAIN_REPO
// names the checkout whose origin/main that commit must hold. Returns a plain reason when the tree is older, else null.
export function olderThanMain({ repo, env = process.env }) {
  const git = (folder, args) => execFileSync('git', ['-C', folder, ...args], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 2 ** 20 }).toString().trim();
  const isCheckout = !env.BASE && (() => { try { return realpathSync(git(repo, ['rev-parse', '--show-toplevel'])) === realpathSync(repo); } catch { return false; } })();
  if (!isCheckout && !env.BASE) return 'this tree is an export: set BASE to the commit it was made from, and MAIN_REPO to the checkout that holds origin/main.';
  const checkout = isCheckout ? repo : env.MAIN_REPO;
  if (!checkout) return 'set MAIN_REPO to the checkout that holds origin/main, so the export can be judged against it.';
  git(checkout, ['fetch', '-q', 'origin']);
  const main = git(checkout, ['rev-parse', 'origin/main']);
  const tree = isCheckout ? git(checkout, ['rev-parse', 'HEAD']) : env.BASE;
  try { git(checkout, ['merge-base', '--is-ancestor', main, tree]); } catch { return `the tree at ${tree.slice(0, 10)} is older than origin/main at ${main.slice(0, 10)}: fetch, rebuild the tree from origin/main, then regenerate.`; }
  return null;
}

const textOf = rows => `${JSON.stringify(Object.fromEntries(Object.keys(rows).sort().map(id => [id, rows[id]])), null, 1)}\n`;

// The layout rule is the pin tool's (layoutProblems): a file a row lays that the commit does not hold, or one package folder
// placed twice, is refused, and the engine refuses every run of such a row. The commit's paths are read as names (git ls-tree).
function laidOutAt({ repo, ref, made }) {
  const paths = execFileSync('git', ['-C', repo, 'ls-tree', '-r', '--name-only', ref], { maxBuffer: 2 ** 30 }).toString().split('\n').filter(Boolean);
  const problems = layoutProblems([...paths.filter(path => path !== PACKAGE_FILES).map(path => [path, Buffer.alloc(0)]), [PACKAGE_FILES, Buffer.from(made)]]);
  if (problems.length) throw new Error(`the generated ${PACKAGE_FILES} would stop runs; refusing to make it:\n${problems.join('\n')}`);
  return made;
}

export function packageFilesText({ repo, ref = 'HEAD' }) {
  return laidOutAt({ repo, ref, made: textOf(packageFilesByRow({ repo, ref })) });
}

/** The package-files.json `ref` holds when it lands on `base`: base's file changed by exactly what the generator finds
 *  different between the two commits. A row the generator finds at ref and not at base is added; a row it found at base and
 *  no longer finds is removed (its tool left); an item it finds at ref and not at base is added to its row, and one it no
 *  longer finds is removed from it. Everything else in base's file stays as it is: a row or item the generator never found
 *  (a hand addition the package-files keeper kept), and one it found at both commits that the file lacks (the keeper's
 *  backlog, not this landing's). So a sync that adds or removes a tool lands its rows in the same landing. */
export function packageFilesAfter({ repo, base, ref }) {
  const made = packageFilesText({ repo, ref });
  let held;
  try {
    held = execFileSync('git', ['-C', repo, 'show', `${base}:${PACKAGE_FILES}`], { maxBuffer: 2 ** 30, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  } catch {
    return made;
  }
  const [kept, from, to] = [held, packageFilesText({ repo, ref: base }), made].map(text => JSON.parse(text));
  const keys = items => new Set((items ?? []).map(item => canonicalJson(item)));
  const rows = { ...kept };
  for (const id of new Set([...Object.keys(from), ...Object.keys(to)])) {
    if (!(id in to)) { delete rows[id]; continue; }
    if (!(id in from)) { rows[id] = to[id]; continue; }
    if (!(id in kept)) continue;
    const [was, now] = [keys(from[id]), keys(to[id])];
    const items = kept[id].filter(item => { const key = canonicalJson(item); return now.has(key) || !was.has(key); });
    const have = keys(items);
    for (const item of to[id]) { const key = canonicalJson(item); if (!was.has(key) && !have.has(key)) items.push(item); }
    rows[id] = items;
  }
  return laidOutAt({ repo, ref, made: textOf(rows) });
}

const argument = name => process.argv[process.argv.indexOf(name) + 1];

if (import.meta.url === (process.argv[1] && existsSync(process.argv[1]) ? pathToFileURL(realpathSync(process.argv[1])).href : '') && process.argv.includes('--print')) {
  // Run from any tree (an export of REF): every commit is read through the named checkout's git objects.
  const [repo, base, ref] = ['--repo', '--base', '--ref'].map(argument);
  if (![repo, base, ref].every(word => word && !word.startsWith('--'))) {
    console.error('Usage: node test-helpers/write-package-files.mjs --print --repo CHECKOUT --base BASE --ref REF');
    process.exit(2);
  }
  process.stdout.write(packageFilesAfter({ repo: resolve(repo), base, ref }));
} else if (import.meta.url === (process.argv[1] && existsSync(process.argv[1]) ? pathToFileURL(realpathSync(process.argv[1])).href : '')) {
  const repo = resolve(import.meta.dirname, '..');
  // Writing is refused from a tree older than origin/main (a check reads no file it would write).
  if (!process.argv.includes('--check')) {
    const older = olderThanMain({ repo });
    if (older) { console.error(`NOT WRITTEN: ${older}`); process.exit(1); }
  }
  // A module a row imports that its lockfile tree cannot make is left out of the row: say so, never silently.
  for (const line of refusedModules({ repo })) console.error(`REFUSED module, row runs without it: ${line}`);
  const file = join(repo, PACKAGE_FILES);
  const made = packageFilesText({ repo });
  if (process.argv.includes('--check')) {
    let kept = null;
    try { kept = readFileSync(file, 'utf8'); } catch { /* no file yet */ }
    if (kept !== made) { console.error(`${PACKAGE_FILES} is not what HEAD makes: run node test-helpers/write-package-files.mjs and commit it.`); process.exit(1); }
  } else {
    writeFileSync(file, made);
    console.log(JSON.stringify({ wrote: PACKAGE_FILES, rows: Object.keys(JSON.parse(made)).length, bytes: Buffer.byteLength(made) }));
  }
}
