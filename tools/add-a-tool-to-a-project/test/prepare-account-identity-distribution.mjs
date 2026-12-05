// Reproduce the account-identity distribution through the original public add CLI.
// This is a bounded release preparation, not another copy/provenance implementation.
// All owner checks remain active; an ordinary add refusal ends the preparation.
// A fresh registry checkout is the only project written. No existing dev checkout,
// remote ref, hook, sandbox setting, or held credential is changed or inspected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileDigest } from '../../content-identity/read-data/manifest.mjs';
import { gitEnv, runGit } from '../read-data/git-access.ts';

const REGISTRY = 'https://github.com/kngf222/registry-of-tools-we-use-from-trillion.git';
const REGISTRY_COMMIT = 'd7b417af746e38e6be3b659aad0e7c862e736c93';
const WORKSHOP = 'https://github.com/Trillion-X/trillion-workshop.git';
const WORKSHOP_COMMIT = 'cd412189c5a1a2720305752170beaf90f79e57fe';
const CLI_BLOB = '586cf9df3c5d61c65a1142188a0154b88610db64';
const SOURCE_IDENTITY = 'd7ddf03f2c202ee79d18c604cc82641566174f50ccbf2edf4e9153f52662ebe2';
const SELECTED = [
  'do-work/derive-account-identity.ts',
  'do-work/resolve-account-identity.ts',
  'read-data/account-identity-materialization.ts',
  'part.json',
  'moved-from.json',
].sort();
const RECORD = 'tools/where-each-tool-comes-from.json';
const EXPECTED_PATHS = [RECORD, ...SELECTED.map(path => `tools/account-identity/${path}`)].sort();
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });

function git(cwd, args, extra = {}) {
  const result = runGit(['-C', cwd, ...args], {
    env: gitEnv(extra), maxBuffer: 16 << 20, timeout: 120000,
  });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? result.stderr.toString('utf8').trim();
    throw new Error(`Git ${args[0]} failed: ${detail.slice(0, 1400)}`);
  }
  return result.stdout;
}

async function prepare() {
  const [checkoutInput, outInput] = process.argv.slice(2);
  assert(checkoutInput && outInput, 'Usage: node prepare-account-identity-distribution.mjs CHECKOUT OUT');
  const checkout = realpathSync(checkoutInput);
  const out = realpathSync(outInput);
  assert.equal(resolve(fileURLToPath(import.meta.url)), join(checkout, 'tools/add-a-tool-to-a-project/test/prepare-account-identity-distribution.mjs'));
  const cli = join(checkout, 'tools/add-a-tool-to-a-project/do-work/add.ts');
  assert.equal(git(checkout, ['hash-object', '--no-filters', cli]).toString('utf8').trim(), CLI_BLOB,
    'The original public add CLI must match the reviewed cd41 owner');

  // Keep the Git working tree outside checker artifacts, which are enumerated and returned.
  // The original CLI confines both the project and its optional source clone to this grant.
  const grant = dirname(checkout);
  const workspace = mkdtempSync(join(grant, 'account-identity-distribution-'));
  assert(!(workspace === out || workspace.startsWith(`${out}${sep}`)), 'Working tree must stay outside artifacts');
  const project = join(workspace, 'registry');
  mkdirSync(project);
  git(project, ['init', '--quiet']);
  git(project, ['remote', 'add', 'origin', REGISTRY]);
  git(project, ['fetch', '--quiet', '--no-tags', '--depth=1', 'origin', REGISTRY_COMMIT]);
  assert.equal(git(project, ['rev-parse', 'FETCH_HEAD']).toString('utf8').trim(), REGISTRY_COMMIT);
  git(project, ['checkout', '--quiet', '--detach', REGISTRY_COMMIT]);
  assert.equal(git(project, ['status', '--porcelain', '--untracked-files=all']).length, 0, 'Target must begin clean');
  const before = JSON.parse(readFileSync(join(project, RECORD), 'utf8'));
  assert.equal(before.tools['account-identity'], undefined, 'This preparation only adds a missing copy');
  assert(!existsSync(join(project, 'tools/account-identity')), 'No unrecorded folder may be overwritten');

  const input = {
    project: relative(grant, project),
    tool: 'account-identity',
    from: { repo: WORKSHOP, path: 'tools/account-identity', commit: WORKSHOP_COMMIT, paths: SELECTED },
    into: 'tools',
    prepare: false,
    clones: [relative(grant, checkout)],
  };
  writeJson(join(out, 'account-identity-add-input.json'), input);
  const added = spawnSync(process.execPath, [cli, 'add', grant], {
    cwd: checkout, input: `${JSON.stringify(input)}\n`, env: gitEnv(),
    maxBuffer: 16 << 20, timeout: 180000, encoding: 'utf8',
  });
  writeFileSync(join(out, 'account-identity-add-stdout.json'), added.stdout ?? '', { mode: 0o600 });
  writeFileSync(join(out, 'account-identity-add-stderr.txt'), added.stderr ?? '', { mode: 0o600 });
  const receipt = JSON.parse(added.stdout || '{}');
  if (added.error || added.status !== 0 || receipt.refused?.length) {
    writeJson(join(out, 'account-identity-distribution-result.json'), {
      state: 'refused', registry_commit: REGISTRY_COMMIT, workshop_commit: WORKSHOP_COMMIT,
      workspace, exit: added.status, error: added.error?.message ?? receipt.error ?? null,
      refused: receipt.refused ?? [], publication_performed: false,
    });
    throw new Error(`The original add CLI refused; inspect account-identity-add-stdout.json (exit ${added.status})`);
  }
  assert.deepEqual(receipt.added.map(item => item.tool), ['account-identity']);
  assert.deepEqual([...receipt.already].sort(), ['content-identity']);
  assert.equal(receipt.added[0].files_blake3, SOURCE_IDENTITY);
  assert.equal(receipt.added[0].files, SELECTED.length);

  // Validate the result; the original owner alone created every byte of the record.
  const after = JSON.parse(readFileSync(join(project, RECORD), 'utf8'));
  const account = after.tools['account-identity'];
  assert.equal(account.at, 'tools/account-identity');
  assert.equal(account.copied_at_commit, WORKSHOP_COMMIT);
  assert.equal(account.copied_at_files_blake3, SOURCE_IDENTITY);
  assert.deepEqual(Object.keys(account.files).sort(), SELECTED);
  assert.deepEqual(account.needs_tools, ['content-identity']);
  const previousOnly = structuredClone(after);
  delete previousOnly.tools['account-identity'];
  assert.deepEqual(previousOnly, before, 'Existing provenance must remain exactly unchanged');
  for (const path of SELECTED) {
    const bytes = readFileSync(join(project, 'tools/account-identity', path));
    assert.equal(fileDigest(bytes), account.projected_files?.[path] ?? account.files[path], `Owner baseline for ${path}`);
  }

  // Stage only the allowed output in a private temporary index. This leaves the checkout's
  // actual index alone and includes untracked source files in the transportable patch.
  const indexEnv = { GIT_INDEX_FILE: join(workspace, 'patch.index') };
  git(project, ['read-tree', REGISTRY_COMMIT], indexEnv);
  git(project, ['add', '--', ...EXPECTED_PATHS], indexEnv);
  const changed = git(project, ['diff', '--cached', '--name-only', '-z', REGISTRY_COMMIT], indexEnv)
    .toString('utf8').split('\0').filter(Boolean).sort();
  assert.deepEqual(changed, EXPECTED_PATHS);
  const remaining = git(project, ['ls-files', '--others', '--exclude-standard', '-z'], indexEnv)
    .toString('utf8').split('\0').filter(Boolean);
  assert.deepEqual(remaining, [], 'The owner must leave no unrelated untracked outputs');
  assert.equal(git(project, ['diff', '--name-only'], indexEnv).length, 0, 'The owner must leave no other tracked changes');
  git(project, ['diff', '--cached', '--check', REGISTRY_COMMIT], indexEnv);
  const patch = git(project, ['diff', '--cached', '--binary', '--full-index', '--no-ext-diff', REGISTRY_COMMIT], indexEnv);
  const patchName = 'account-identity-distribution.patch';
  writeFileSync(join(out, patchName), patch, { mode: 0o600 });
  const files = EXPECTED_PATHS.map(path => {
    const file = join(project, path);
    assert(lstatSync(file).isFile(), 'Only regular source/record files are exported');
    const bytes = readFileSync(file);
    return { path, bytes: bytes.length, sha256: sha256(bytes), blake3: fileDigest(bytes) };
  });
  const result = {
    state: 'prepared', registry_commit: REGISTRY_COMMIT, workshop_commit: WORKSHOP_COMMIT,
    public_cli_blob: CLI_BLOB, workspace, patch: { name: patchName, bytes: patch.length, sha256: sha256(patch), blake3: fileDigest(patch) },
    files, added: receipt.added, already: receipt.already, source_record_generated_by_original_owner: true,
    internal_reuse_option_used: false, publication_performed: false,
  };
  writeJson(join(out, 'account-identity-distribution-result.json'), result);
  process.stdout.write(`${JSON.stringify({ state: result.state, files: files.length, patch_bytes: patch.length, result: 'account-identity-distribution-result.json', publication_performed: false })}\n`);
}

prepare().catch(error => {
  process.stderr.write(`${String(error?.stack ?? error)}\n`);
  process.exitCode = 1;
});
