// Run the existing correction owner from the actual selected installed tree, never from this checker's checkout.
// This runner may be on a temporary diagnostic commit. Normal placement must have installed the separate reviewed
// main-line commit and its installer receipt first. Git reads below affect only this checker's disposable checkout.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const REQUEST = 'tools/workflows/checks/requests/reference-template-repair-20261214.request.json';
const OWNER = 'tools/workflows/do-work/correct-a-stored-step-on-this-computer.mjs';
const COMMIT = /^[0-9a-f]{40}$/;
const CORRECTION = 'content-script-reference-completion-after-review';
const CANONICAL = 'https://github.com/Trillion-X/trillion-workshop.git';
const ADMITTED_FILES = [REQUEST, `tools/workflows/corrections/${CORRECTION}.json`, OWNER,
  'tools/workflows/do-work/correct-checks-read-bindings.mjs',
  'tools/run-sql-in-my-database/do-work/sql-reader.mjs',
  'tools/run-sql-in-my-database/read-data/sql-here.json'].sort();
const git = args => execFileSync('git', ['-C', ROOT, ...args], {
  encoding: 'utf8', maxBuffer: 16 << 20, timeout: 120000,
}).trim();

export function readReviewedInstalledCommit(runnerCommit, reviewedInstalledCommit) {
  if (!COMMIT.test(runnerCommit ?? '') || !COMMIT.test(reviewedInstalledCommit ?? '')) {
    throw new Error('Separate exact runner and reviewed installed commits are required.');
  }
  assert.equal(git(['rev-parse', 'HEAD']), runnerCommit, 'The diagnostic runner must be its reviewed commit.');
  assert.equal(realpathSync(git(['rev-parse', '--show-toplevel'])), ROOT);
  assert.equal(realpathSync(git(['rev-parse', '--absolute-git-dir'])), join(ROOT, '.git'), 'Never change a shared Git directory.');
  assert.equal(basename(dirname(ROOT)), 'checkouts', 'Only the native checker disposable checkout is allowed.');
  assert.ok(basename(ROOT).startsWith(`${runnerCommit}-`), 'The checkout must belong to this runner commit.');
  assert.equal(git(['status', '--porcelain', '--untracked-files=no']), '', 'Tracked runner source must remain unchanged.');
  const origin = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).repository?.url;
  assert.equal(origin, CANONICAL, 'Only the repository declared canonical origin may be fetched.');
  // The native checker initially points origin at its object cache. Set the canonical origin only in this
  // standalone checkout, then use Git's normal read-only fetch and main-line ancestry check.
  git(['remote', 'set-url', 'origin', origin]);
  git(['config', '--replace-all', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main']);
  git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
  assert.equal(git(['rev-parse', '--verify', `${reviewedInstalledCommit}^{commit}`]), reviewedInstalledCommit);
  git(['merge-base', '--is-ancestor', reviewedInstalledCommit, 'refs/remotes/origin/main']);
  return git(['rev-parse', '--verify', 'refs/remotes/origin/main']);
}

export async function selectedInstalledRoot() {
  const cli = await import('../../use-your-tools-from-a-shell/do-work/command.mjs');
  const { default: settings } = await import('../../use-your-tools-from-a-shell/do-work/command.json', { with: { type: 'json' } });
  cli.speakAsInstalledSite();
  // Import the genuine installed command at the path its owner declares. Its normal follow rule reads the
  // engine's current tool-place pointer and refuses ambiguous people; no pointer or source override is supplied.
  const installed = await import(pathToFileURL(join(cli.expand(settings.install.folder), 'command.mjs')).href);
  installed.speakAsInstalledSite();
  const program = installed.workshopProgram();
  if (!program) throw new Error('The existing installed command did not identify one current Workshop tree.');
  return realpathSync(resolve(dirname(program), '../../..'));
}

export async function runInstalledCorrection({ mode, runnerCommit, reviewedInstalledCommit, installedRoot }) {
  if (!['inspect', 'apply'].includes(mode)) throw new Error('An explicit inspect or apply is required.');
  const canonicalMainCommit = readReviewedInstalledCommit(runnerCommit, reviewedInstalledCommit);
  const owner = await import(pathToFileURL(join(installedRoot, OWNER)).href);
  // These are the original installer-receipt, request-location and exact-source checks. Do not replace them
  // with a clean checkout's HEAD or synthesize an installer receipt beside the checkout.
  const path = owner.requestInSource(installedRoot, REQUEST, reviewedInstalledCommit);
  const bytes = readFileSync(path);
  if (bytes.length > 16384) throw new Error('correction_request_is_too_large');
  const input = owner.checkedRequest(JSON.parse(bytes.toString('utf8')));
  assert.equal(input.correction_name, CORRECTION, 'Only this reviewed correction is in scope.');
  const source = owner.admittedSource(installedRoot, REQUEST, input.correction_name, reviewedInstalledCommit);
  assert.equal(source.commit, reviewedInstalledCommit);
  assert.deepEqual(source.files.map(file => file.path).sort(), ADMITTED_FILES, 'Verify all six original admitted source files.');
  for (const file of source.files) {
    const expected = git(['rev-parse', '--verify', `${reviewedInstalledCommit}:${file.path}`]);
    assert.equal(file.git_blob, expected, `The selected installed bytes must equal the reviewed commit: ${file.path}`);
  }
  const result = await owner.runCorrection(mode, input, { source, ask: owner.nativeAsk() });
  return { ...result, runner_commit: runnerCommit, reviewed_installed_commit: reviewedInstalledCommit,
    canonical_main_commit: canonicalMainCommit, installed_root: installedRoot, selected_installed_bytes_verified: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, runnerCommit, reviewedInstalledCommit, output, ...extra] = process.argv.slice(2);
  try {
    if (!isAbsolute(output ?? '') || extra.length) throw new Error('The absolute receipt path is required.');
    assert.equal(git(['rev-parse', 'HEAD']), runnerCommit);
    const installedRoot = await selectedInstalledRoot();
    const result = await runInstalledCorrection({ mode, runnerCommit, reviewedInstalledCommit, installedRoot });
    writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    process.stdout.write(JSON.stringify(result) + '\n');
    if (mode === 'apply' && result.confirmed !== true) process.exitCode = 1;
  } catch (error) {
    const result = { protocol: 'installed-reference-template-correction/2', mode,
      runner_commit: runnerCommit, reviewed_installed_commit: reviewedInstalledCommit, confirmed: false,
      error: String(error.message).slice(0, 1500),
      next_action: 'Inspect the same current task, normal placement receipt and canonical recipe; do not bypass installed-source or current-claim checks.' };
    if (isAbsolute(output ?? '')) try { writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); } catch { /* Preserve an earlier receipt. */ }
    process.stderr.write(JSON.stringify(result) + '\n');
    process.exitCode = 1;
  }
}
