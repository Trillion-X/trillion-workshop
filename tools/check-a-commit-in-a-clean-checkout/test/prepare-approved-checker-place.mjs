// Prepare an exact, one-package source for the existing tools:place owner.
// This program performs no placement, changes no active source, reads no credential,
// and implements no checker. It retains the approved original package verbatim.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';

const REPO = 'https://github.com/Trillion-X/trillion-workshop.git';
const COMMIT = 'b419376db985cb48d30a339a16d86a1836070a37';
const PACKAGE = 'check-a-commit-in-a-clean-checkout';
const CARD_BLOB = '10a53157fd05ab7d8a535e22a6ae7ad6e5d3f2b9';
const PROGRAM_TREE = '8068d8f45ade4ecb9e48eeb694eb85f6113f6fde';
const LABEL = 'workshop-approved-checker-20261205';
const HOSTS = ['github.com', 'registry.npmjs.org', 'auth.docker.io', 'registry-1.docker.io',
  'production.cloudfront.docker.com', 'index.crates.io', 'static.crates.io', 'deb.debian.org'];

function git(folder, args) {
  const result = spawnSync('git', ['-C', folder, ...args], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    maxBuffer: 8 << 20, timeout: 120000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args[0]} refused: ${String(result.error?.message ?? result.stderr).trim().slice(0, 1200)}`);
  }
  return result.stdout.toString('utf8').trim();
}

function makeReadOnly(folder) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    assert(!entry.isSymbolicLink(), 'A package place must not depend on a movable link');
    if (entry.isDirectory()) makeReadOnly(path);
    else {
      assert(entry.isFile(), 'Only regular files and folders belong in the prepared place');
      chmodSync(path, lstatSync(path).mode & ~0o222);
    }
  }
  chmodSync(folder, lstatSync(folder).mode & ~0o222);
}

function prepare() {
  const [checkoutInput, outInput] = process.argv.slice(2);
  assert(checkoutInput && outInput, 'Usage: node prepare-approved-checker-place.mjs CHECKOUT OUT');
  const checkout = realpathSync(checkoutInput);
  const out = realpathSync(outInput);
  // The checker owns and cleans only its checkouts directory. This source stays
  // beside it, outside returned artifacts, and is never overwritten or removed here.
  const workspace = mkdtempSync(join(dirname(dirname(checkout)), 'approved-checker-source-'));
  assert(!(workspace === out || workspace.startsWith(`${out}${sep}`)));
  const place = join(workspace, 'source');
  mkdirSync(place);
  git(place, ['init', '--quiet']);
  git(place, ['remote', 'add', 'origin', REPO]);
  git(place, ['fetch', '--quiet', '--no-tags', '--depth=1', '--filter=blob:none', 'origin', COMMIT]);
  assert.equal(git(place, ['rev-parse', 'FETCH_HEAD']), COMMIT);
  git(place, ['sparse-checkout', 'init', '--cone']);
  git(place, ['sparse-checkout', 'set', `tools/${PACKAGE}`]);
  git(place, ['checkout', '--quiet', '--detach', COMMIT]);
  assert.equal(git(place, ['rev-parse', 'HEAD']), COMMIT);
  assert.equal(git(place, ['status', '--porcelain', '--untracked-files=all']), '');
  assert.deepEqual(readdirSync(join(place, 'tools'), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name), [PACKAGE]);

  const cardPath = join(place, 'tools', PACKAGE, 'what-this-tool-does-and-how-to-run-it.json');
  assert.equal(git(place, ['hash-object', '--no-filters', cardPath]), CARD_BLOB);
  assert.equal(git(place, ['rev-parse', `${COMMIT}:tools/${PACKAGE}/do-work`]), PROGRAM_TREE);
  const card = JSON.parse(readFileSync(cardPath, 'utf8'));
  assert.equal(card.records.length, 1);
  const tool = card.records[0].payload;
  assert.equal(tool.id, `tool:${PACKAGE}`);
  assert.deepEqual(tool.invoke.may_reach, HOSTS);
  assert.deepEqual(tool.invoke.capabilities, ['use-this-computer-as-you']);
  assert.equal(tool.invoke.max_run_ms, 3600000);
  assert.deepEqual(tool.invoke.private_targets, [
    { host: '127.0.0.1', port: 3106 },
    { host: '127.0.0.1', port: 11434 },
    { host: '127.0.0.1', port: 8099 },
  ]);
  assert.deepEqual(tool.invoke.run, ['node', '/opt/check-a-commit-in-a-clean-checkout/do-work/check-a-commit.mjs']);
  assert.deepEqual(tool.invoke.files.package_files, [{ package: PACKAGE, paths: ['do-work'], at: '/opt/check-a-commit-in-a-clean-checkout' }]);
  assert(tool.invoke.credential_mounts === undefined && tool.credential_mounts === undefined);
  const codePaths = git(place, ['ls-files', '-z', '--', `tools/${PACKAGE}/do-work`]).split('\0').filter(Boolean);
  const code = codePaths.map(path => {
    const file = join(place, path);
    assert(lstatSync(file).isFile());
    const blob = git(place, ['hash-object', '--no-filters', file]);
    assert.equal(blob, git(place, ['rev-parse', `${COMMIT}:${path}`]));
    const bytes = readFileSync(file);
    return { path, blob, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  assert(code.length > 0);
  makeReadOnly(place);

  const placement = { source: LABEL, place: { at: place }, packages: 'tools' };
  const result = {
    state: 'prepared_for_original_tools_place', repository: REPO, commit: COMMIT,
    source: LABEL, package: PACKAGE, card_blob: CARD_BLOB, program_tree: PROGRAM_TREE,
    hosts: HOSTS, code, placement, active_sources_changed: false,
    placement_performed: false, credential_values_read: false, source_is_read_only: true,
  };
  writeFileSync(join(out, 'checker-placement-input.json'), `${JSON.stringify(placement, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(join(out, 'checker-placement-preparation.json'), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
  process.stdout.write(`${JSON.stringify({ state: result.state, commit: COMMIT, source: LABEL, package_count: 1, placement_performed: false })}\n`);
}

try { prepare(); } catch (error) {
  process.stderr.write(`${String(error?.stack ?? error)}\n`);
  process.exitCode = 1;
}
