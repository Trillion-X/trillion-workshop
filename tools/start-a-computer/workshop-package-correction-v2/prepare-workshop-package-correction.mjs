// Prepare the reviewed native package-closure correction on a separate, immutable Workshop source.
// This is source preparation only. It never places a source, changes a standing switch,
// starts an AI, deploys a program, reads a held value, or accepts commands from input.
// The currently kept source is read with lazy fetching and optional Git writes disabled.
// A normal local clone/checkout/commit uses the source's existing hooks and Git identity.
// Every tracked byte and copied runtime file is checked before and after preparation.
// Existing external dependency links retain their targets; their contents remain with
// the existing dependency owner and are not claimed as independently inventoried here.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, readlinkSync, readSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHA = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const FIXED_PATHS = [
  "package-files.json",
  "tools/start-a-computer/what-this-tool-does-and-how-to-run-it.json",
  "tools/start-a-computer/test/contained-cards.test.mjs"
];
const PRESERVED_PATHS = [
  "tools/plan-tasks-and-todo-lists/README.md",
  "tools/plan-tasks-and-todo-lists/kits/give-a-task.json",
  "tools/plan-tasks-and-todo-lists/task-moves.mjs",
  "tools/plan-tasks-and-todo-lists/test/run-a-task-move.test.mjs",
  "tools/plan-tasks-and-todo-lists/test/task-moves.test.mjs",
  "tools/plan-tasks-and-todo-lists/what-this-tool-does-and-how-to-run-it.json",
  "tools/page-critic/do-work/judge-words.mjs",
  "tools/records-door/read-data/raw-pieces.mjs",
  "README.md",
  "tools/start-a-computer/README.md",
  "tools/start-a-computer/contained-deployment.md",
  "tools/start-a-computer/do-work/contained-hold-proof.mjs",
  "tools/start-a-computer/do-work/contained-probe.mjs",
  "tools/start-a-computer/do-work/contained-row-owner.mjs",
  "tools/start-a-computer/do-work/contained-session.mjs",
  "tools/start-a-computer/do-work/contained-source.mjs",
  "tools/start-a-computer/do-work/contained-ssh-worker.mjs",
  "tools/start-a-computer/do-work/prepare-contained-source.mjs",
  "tools/start-a-computer/do-work/verify-contained-hold.mjs",
  "tools/start-a-computer/kits/apply-a-computer-row.json",
  "tools/start-a-computer/kits/measure-an-engine-apply.json",
  "tools/start-a-computer/kits/prepare-a-computer-renderer.json",
  "tools/start-a-computer/kits/run-a-held-engine-phase.json",
  "tools/start-a-computer/kits/verify-a-computer-row-hold.json",
  "tools/start-a-computer/read-data/contained-renderers.json",
  "tools/start-a-computer/test/contained-hold-proof.test.mjs",
  "tools/start-a-computer/test/contained-owner.test.mjs",
  "tools/start-a-computer/test/contained-probe-session.test.mjs",
  "tools/start-a-computer/test/contained-source.test.mjs",
  "tools/start-a-computer/test/contained-worker.test.mjs",
  "tools/start-a-computer/do-work/apply-a-computer-row.mjs",
  "tools/start-a-computer/do-work/hold-a-computer-row.mjs",
  "tools/start-a-computer/do-work/start-a-computer.mjs"
];
const PACKAGE_IDS = [
  "tool:apply-a-computer-row",
  "tool:measure-an-engine-apply",
  "tool:prepare-a-computer-renderer",
  "tool:run-a-held-engine-phase",
  "tool:verify-a-computer-row-hold"
];
const TESTS = [
  "tools/start-a-computer/test/contained-cards.test.mjs",
  "tools/start-a-computer/test/contained-hold-proof.test.mjs",
  "tools/start-a-computer/test/contained-owner.test.mjs",
  "tools/start-a-computer/test/contained-probe-session.test.mjs",
  "tools/start-a-computer/test/contained-source.test.mjs",
  "tools/start-a-computer/test/contained-worker.test.mjs",
  "tools/administer-a-rented-host/test/administration-arguments.test.mjs",
  "tools/plan-tasks-and-todo-lists/test/run-a-task-move.test.mjs",
  "tools/plan-tasks-and-todo-lists/test/task-moves.test.mjs"
];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const blob = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const refused = words => Object.assign(new Error(words), { refused: true });
const within = (root, path) => path === root || path.startsWith(root + sep);
const plainPath = path => typeof path === 'string' && path && !isAbsolute(path)
  && path.split('/').every(part => part && part !== '.' && part !== '..');

function gitEnvironment() {
  const env = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' };
  // A caller's repository routing must not redirect a command away from its explicit -C.
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[key];
  return env;
}

function git(folder, args, { optional = false, timeout = 180_000 } = {}) {
  const done = spawnSync('git', ['-C', folder, ...args], { env: gitEnvironment(), encoding: 'utf8',
    timeout, maxBuffer: 128 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (optional && done.status === 1) return null;
  if (done.error || done.status !== 0) throw refused(`Git ${args[0]} refused (${done.status ?? 'unavailable'}): ${(done.error?.message || done.stderr || '').trim().slice(-2000)}`);
  return done.stdout.trimEnd();
}

function regularHashes(path, size) {
  const sha256 = createHash('sha256'), gitBlob = createHash('sha1').update(`blob ${size}\0`);
  const fd = openSync(path, 'r'), buffer = Buffer.allocUnsafe(1024 * 1024);
  let seen = 0;
  try {
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (!count) break;
      seen += count;
      sha256.update(buffer.subarray(0, count)); gitBlob.update(buffer.subarray(0, count));
    }
  } finally { closeSync(fd); }
  if (seen !== size) throw refused(`A source file changed while it was read: ${path}`);
  return { sha256: sha256.digest('hex'), blob: gitBlob.digest('hex'), bytes: seen };
}

function trackedFiles(source, commit) {
  const entries = git(source, ['ls-tree', '-r', '-z', '--full-tree', commit]).split('\0').filter(Boolean);
  const files = new Map();
  for (const entry of entries) {
    const tab = entry.indexOf('\t'), [mode, type, identity] = entry.slice(0, tab).split(' '), path = entry.slice(tab + 1);
    if (!plainPath(path) || type !== 'blob' || !['100644', '100755', '120000'].includes(mode)) {
      throw refused(`The current source has an unsupported Git entry: ${path}`);
    }
    files.set(path, { mode, blob: identity });
  }
  return files;
}

function runtimeRoots(source, tracked) {
  const roots = [...tracked.keys()].filter(path => path === 'package-lock.json' || path.endsWith('/package-lock.json'))
    .map(path => dirname(path) === '.' ? 'node_modules' : `${dirname(path)}/node_modules`);
  const gitDir = git(source, ['rev-parse', '--absolute-git-dir']);
  const receipt = join(gitDir, 'workshop-pages.json');
  let pageReceipt = null;
  if (existsSync(receipt)) {
    pageReceipt = readFileSync(receipt);
    const owners = JSON.parse(pageReceipt.toString('utf8'));
    if (!Array.isArray(owners) || owners.some(owner => !/^[a-z0-9][a-z0-9-]*$/.test(owner))) throw refused('The existing generated-page receipt is invalid.');
    roots.push(...owners.map(owner => `tools/${owner}/show/built`));
  }
  return { roots: [...new Set(roots)], pageReceipt };
}

function inventory(root, tracked, allowed) {
  const result = {};
  function visit(folder, prefix = '') {
    for (const name of readdirSync(folder).sort()) {
      if (prefix === '' && name === '.git') continue;
      const path = prefix ? `${prefix}/${name}` : name, absolute = join(root, path), stat = lstatSync(absolute);
      if (stat.isDirectory()) {
        result[path] = { kind: 'directory' }; visit(absolute, path); continue;
      }
      const declared = tracked.has(path) || allowed.some(at => path === at || path.startsWith(`${at}/`));
      if (!declared) throw refused(`An untracked file is outside the source owner's declared dependencies/pages: ${path}`);
      if (stat.isSymbolicLink()) {
        const link = readlinkSync(absolute);
        if (tracked.has(path) && !isAbsolute(link) && !within(root, resolve(dirname(absolute), link))) {
          throw refused(`A tracked relative link leaves the source and cannot be relocated unchanged: ${path}`);
        }
        result[path] = { kind: 'link', link, blob: blob(Buffer.from(link)) };
      } else if (stat.isFile()) {
        result[path] = { kind: 'file', executable: Boolean(stat.mode & 0o111), ...regularHashes(absolute, stat.size) };
      } else throw refused(`A source entry is not a regular file, folder or link: ${path}`);
    }
  }
  visit(root);
  for (const [path, item] of tracked) {
    const found = result[path];
    if (!found || found.blob !== item.blob || (item.mode === '120000') !== (found.kind === 'link')
        || (found.kind === 'file' && found.executable !== (item.mode === '100755'))) {
      throw refused(`The actual source does not match its kept commit at ${path}`);
    }
  }
  return result;
}

function entryBinding(source, entryFolder, expectedHash, parent) {
  const bytes = readFileSync(join(entryFolder, 'workshop.json'));
  if (hash(bytes) !== expectedHash) throw refused('The current Workshop kept entry changed; read it again before preparing.');
  const entry = JSON.parse(bytes.toString('utf8'));
  if (entry.label !== 'workshop' || entry.packages !== 'tools' || entry.commit !== parent
      || !entry.place || Object.keys(entry.place).length !== 1 || !isAbsolute(entry.place.at ?? '')
      || realpathSync(entry.place.at) !== source) throw refused('The granted source is not the expected current Workshop place.');
  if (git(source, ['rev-parse', 'HEAD']) !== parent) throw refused('The source HEAD changed from the reviewed parent.');
  return entry;
}

function checkedCorrection(correction) {
  if (!correction || correction.id !== 'contained-deployment-package-closure' || !SHA.test(correction.parent_commit ?? '')
      || !Array.isArray(correction.files) || correction.files.length !== FIXED_PATHS.length) throw refused('The packaged correction is invalid.');
  const paths = correction.files.map(file => file.path).sort();
  if (JSON.stringify(paths) !== JSON.stringify([...FIXED_PATHS].sort())) throw refused('The packaged correction changes an undeclared path.');
  for (const file of correction.files) {
    if (!SHA.test(file.before_blob ?? '') || !SHA.test(file.after_blob ?? '') || file.after_mode !== '100644') {
      throw refused(`The packaged correction identities do not match ${file.path}`);
    }
    if (file.path === 'package-files.json') {
      if (file.kind !== 'add-package-closures' || file.after !== undefined
          || !SHA256.test(file.before_sha256 ?? '') || !SHA256.test(file.after_sha256 ?? '')
          || !file.insert_entries || Array.isArray(file.insert_entries)
          || JSON.stringify(Object.keys(file.insert_entries).sort()) !== JSON.stringify(PACKAGE_IDS)
          || Object.values(file.insert_entries).some(value => !Array.isArray(value) || !value.length)) {
        throw refused('The fixed package-map additions are invalid.');
      }
    } else if (file.kind !== 'replace' || typeof file.after !== 'string' || blob(Buffer.from(file.after)) !== file.after_blob) {
      throw refused(`The packaged correction bytes do not match ${file.path}`);
    }
  }
  if (!Array.isArray(correction.preserved_files)
      || JSON.stringify(correction.preserved_files.map(file => file.path).sort()) !== JSON.stringify([...PRESERVED_PATHS].sort())
      || correction.preserved_files.some(file => !SHA.test(file.blob ?? ''))) throw refused('The packaged preservation requirements are invalid.');
  return correction;
}

/** Fixed reviewed map additions only; callers of the native tool cannot supply these entries. */
export function addReviewedPackageClosures(original, entries) {
  const before = JSON.parse(original);
  if (!before || typeof before !== 'object' || Array.isArray(before)
      || JSON.stringify(before, null, 1) + '\n' !== original
      || JSON.stringify(Object.keys(before)) !== JSON.stringify(Object.keys(before).sort())) {
    throw refused('The native package map no longer has its reviewed canonical formatting.');
  }
  if (!entries || Array.isArray(entries)
      || JSON.stringify(Object.keys(entries).sort()) !== JSON.stringify(PACKAGE_IDS)) {
    throw refused('Only the five fixed reviewed package-map keys may be added.');
  }
  for (const key of PACKAGE_IDS) if (Object.hasOwn(before, key)) {
    throw refused(`A reviewed package-map destination already exists: ${key}`);
  }
  const result = { ...before, ...entries };
  const ordered = Object.fromEntries(Object.keys(result).sort().map(key => [key, result[key]]));
  for (const key of Object.keys(before)) if (JSON.stringify(ordered[key]) !== JSON.stringify(before[key])) {
    throw refused('The package-map addition changed an existing value.');
  }
  return JSON.stringify(ordered, null, 1) + '\n';
}

function materializeCorrection(source, correction) {
  return { ...correction, files: correction.files.map(file => {
    if (file.kind !== 'add-package-closures') return file;
    const original = readFileSync(join(source, file.path));
    if (hash(original) !== file.before_sha256 || blob(original) !== file.before_blob) {
      throw refused('The actual package-map bytes changed from the reviewed before hash.');
    }
    const after = addReviewedPackageClosures(original.toString('utf8'), file.insert_entries);
    if (hash(after) !== file.after_sha256 || blob(Buffer.from(after)) !== file.after_blob) {
      throw refused('The package-map transform did not produce the exact reviewed after hash.');
    }
    return { ...file, after };
  }) };
}

function preparerSelfChecks(kept) {
  const work = mkdtempSync(join(kept, 'package-preparer-self-check-'));
  const testPath = join(HERE, 'test', 'prepare-workshop-package-correction.test.mjs');
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const done = spawnSync(process.execPath, ['--test', '--test-reporter=tap', testPath], {
    cwd: HERE, env, encoding: 'utf8', timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = `${done.stdout || ''}${done.stderr || ''}`;
  const logPath = join(work, 'preparer-self-checks.log');
  writeFileSync(logPath, log, { flag: 'wx' });
  if (done.error || done.status !== 0) throw refused(`The fixed preparer self-tests did not pass: ${(done.error?.message || log).slice(-2000)}`);
  const count = Number(log.match(/^# tests (\d+)$/mu)?.[1]), passed = Number(log.match(/^# pass (\d+)$/mu)?.[1]);
  if (!(count >= 10 && passed === count) || !/^# fail 0$/mu.test(log)) throw refused('The preparer self-test process did not prove its cases ran and passed.');
  return { exit_code: 0, cases: count, passed, log: logPath, log_sha256: hash(log) };
}

function preserveRuntime(source, candidate, before, tracked) {
  const rebasedLinks = {};
  for (const [path, item] of Object.entries(before)) {
    const from = join(source, path), to = join(candidate, path);
    if (item.kind === 'directory') { mkdirSync(to, { recursive: true }); continue; }
    if (tracked.has(path)) continue;
    if (existsSync(to) || lstatSync(to, { throwIfNoEntry: false })) throw refused(`The derived source already has an unexpected runtime entry: ${path}`);
    mkdirSync(dirname(to), { recursive: true });
    if (item.kind === 'file') { copyFileSync(from, to); chmodSync(to, item.executable ? 0o755 : 0o644); }
    else {
      let target = item.link;
      if (!isAbsolute(target) && !within(source, resolve(dirname(from), target))) {
        target = realpathSync(from);
        rebasedLinks[path] = { from: item.link, to: target };
      }
      symlinkSync(target, to);
    }
  }
  return rebasedLinks;
}

function unchangedOutsideCorrection(before, after, correction, rebased) {
  const expected = structuredClone(before);
  for (const file of correction.files) {
    const bytes = Buffer.from(file.after);
    let parent = dirname(file.path);
    while (parent !== '.') {
      expected[parent] ??= { kind: 'directory' };
      parent = dirname(parent);
    }
    expected[file.path] = { kind: 'file', executable: file.after_mode === '100755', sha256: hash(bytes), blob: blob(bytes), bytes: bytes.length };
  }
  for (const [path, link] of Object.entries(rebased)) expected[path] = { kind: 'link', link: link.to, blob: blob(Buffer.from(link.to)) };
  const paths = new Set([...Object.keys(expected), ...Object.keys(after)]);
  const changed = [...paths].filter(path => JSON.stringify(expected[path]) !== JSON.stringify(after[path]));
  if (changed.length) throw refused(`Preparation changed or lost unrelated source/runtime entries: ${changed.slice(0, 10).join(', ')}`);
}

function writeCorrection(candidate, file) {
  // New reviewed files may create folders, but must never follow a link outside the clone.
  let folder = candidate;
  for (const component of file.path.split('/').slice(0, -1)) {
    folder = join(folder, component);
    const stat = lstatSync(folder, { throwIfNoEntry: false });
    if (!stat) mkdirSync(folder);
    else if (!stat.isDirectory() || stat.isSymbolicLink()) throw refused(`A correction parent is not an owned directory: ${file.path}`);
  }
  const path = join(candidate, file.path);
  writeFileSync(path, file.after, { flag: file.before_blob === null ? 'wx' : 'w' });
  chmodSync(path, file.after_mode === '100755' ? 0o755 : 0o644);
}

function freeze(folder) {
  for (const name of readdirSync(folder)) {
    const path = join(folder, name), stat = lstatSync(path);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) freeze(path);
    else chmodSync(path, stat.mode & ~0o222);
  }
  chmodSync(folder, lstatSync(folder).mode & ~0o222);
}

function regressionChecks(candidate, work) {
  // A standalone child test run must not inherit Node's internal parent-test marker:
  // Node otherwise skips its files while returning success. This changes no native admission.
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const done = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...TESTS], { cwd: candidate, env,
    encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = `${done.stdout || ''}${done.stderr || ''}`;
  writeFileSync(join(work, 'package-source-regressions.log'), log, { flag: 'wx' });
  if (done.error || done.status !== 0) throw refused(`The fixed deployment/source regressions did not pass (${done.status ?? 'unavailable'}): ${(done.error?.message || log).slice(-2000)}`);
  const count = Number(log.match(/^# tests (\d+)$/mu)?.[1]), passed = Number(log.match(/^# pass (\d+)$/mu)?.[1]);
  if (!(count >= TESTS.length && passed === count) || !/^# fail 0$/mu.test(log)) throw refused('The fixed regression process did not prove that its tests ran and passed.');
  return { exit_code: done.status, tests: TESTS, cases: count, passed, log_sha256: hash(log), log: join(work, 'package-source-regressions.log') };
}

/** Exposed for real-Git fixture tests; tool input cannot replace the packaged correction or fixed checks. */
export function prepareWorkshopPackageCorrection(input, { sourceFolder, entryFolder, keptFolder, correction, checks = regressionChecks, preparerChecks = null }) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !['expected_entry_sha256', 'computer'].includes(key))
      || !SHA256.test(input.expected_entry_sha256 ?? '')) throw refused('Input names only the exact kept-entry SHA-256 and its computer targets.');
  const rules = checkedCorrection(correction), source = realpathSync(sourceFolder), entries = realpathSync(entryFolder), kept = realpathSync(keptFolder);
  const common = realpathSync(git(source, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  if (within(source, kept) || within(kept, source) || within(common, kept) || within(kept, common)) throw refused('The candidate state folder overlaps the source or its Git owner.');
  const parent = rules.parent_commit, current = entryBinding(source, entries, input.expected_entry_sha256, parent);
  const tracked = trackedFiles(source, parent), runtime = runtimeRoots(source, tracked), before = inventory(source, tracked, runtime.roots);
  for (const file of rules.files) {
    const found = before[file.path];
    if (file.before_blob === null ? found !== undefined || tracked.has(file.path) : found?.blob !== file.before_blob) {
      throw refused(`The correction's expected source changed at ${file.path}`);
    }
  }
  for (const file of rules.preserved_files) if (before[file.path]?.blob !== file.blob) throw refused(`A required existing correction changed at ${file.path}`);
  const applied = materializeCorrection(source, rules);
  const work = mkdtempSync(join(kept, 'workshop-package-correction-')), candidate = join(work, 'source');
  try {
    // A fresh clone owns its objects; no worktree or ref is written into the live source repository.
    git(work, ['clone', '--no-local', '--no-hardlinks', '--no-checkout', '--depth', '1', '--', source, candidate]);
    if (git(candidate, ['rev-parse', `${parent}^{commit}`]) !== parent) throw refused('The local clone did not retain the exact parent.');
    const hooks = git(source, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']);
    if (existsSync(hooks)) git(candidate, ['config', 'core.hooksPath', realpathSync(hooks)]);
    for (const key of ['user.name', 'user.email']) {
      const value = git(source, ['config', '--get', key], { optional: true });
      if (value) git(candidate, ['config', key, value]);
    }
    git(candidate, ['checkout', '--detach', parent]);
    const rebased = preserveRuntime(source, candidate, before, tracked);
    if (runtime.pageReceipt) writeFileSync(join(git(candidate, ['rev-parse', '--absolute-git-dir']), 'workshop-pages.json'), runtime.pageReceipt, { flag: 'wx' });
    for (const file of applied.files) writeCorrection(candidate, file);
    git(candidate, ['add', '--', ...FIXED_PATHS]);
    git(candidate, ['commit', '-m', 'Prepare reviewed native deployment package closures']);
    const commit = git(candidate, ['rev-parse', 'HEAD']);
    if (git(candidate, ['rev-parse', 'HEAD^']) !== parent) throw refused('A commit hook changed the correction parent.');
    const changed = git(candidate, ['diff-tree', '--no-commit-id', '--name-only', '-r', commit]).split('\n').filter(Boolean).sort();
    if (JSON.stringify(changed) !== JSON.stringify([...FIXED_PATHS].sort())) throw refused('The derived commit changes paths outside the reviewed correction.');
    const afterTracked = trackedFiles(candidate, commit);
    for (const file of rules.files) if (afterTracked.get(file.path)?.blob !== file.after_blob || afterTracked.get(file.path)?.mode !== file.after_mode) throw refused(`The derived commit does not hold the reviewed bytes: ${file.path}`);
    const checked = checks(candidate, work);
    const after = inventory(candidate, afterTracked, runtime.roots);
    unchangedOutsideCorrection(before, after, applied, rebased);
    entryBinding(source, entries, input.expected_entry_sha256, parent);
    if (JSON.stringify(before) !== JSON.stringify(inventory(source, tracked, runtime.roots))) throw refused('The original source changed during preparation.');
    if (existsSync(join(candidate, '.git', 'objects', 'info', 'alternates'))) throw refused('The derived source still borrows Git objects.');
    freeze(candidate);
    const manifestPath = join(work, 'source-manifest.json');
    const manifestBytes = JSON.stringify({ before, after, rebased_runtime_links: rebased });
    writeFileSync(manifestPath, manifestBytes, { flag: 'wx' });
    const receipt = { prepared: true, placed: false, source: candidate, commit, parent, tree: git(candidate, ['rev-parse', 'HEAD^{tree}']),
      expected_kept_entry_sha256: input.expected_entry_sha256, expected_kept_entry: current, correction: rules.id,
      correction_sha256: hash(JSON.stringify(rules)), changed_paths: changed, preserved_corrections: rules.preserved_files, source_files: afterTracked.size,
      runtime_roots: runtime.roots, rebased_runtime_links: rebased, checks: checked, preparer_checks: preparerChecks,
      runtime_verification: 'Copied runtime file bytes and existing link targets are preserved; external linked contents remain with their existing owner.',
      manifest: manifestPath, manifest_sha256: hash(manifestBytes), original_source_unchanged: true };
    writeFileSync(join(work, 'preparation.json'), JSON.stringify(receipt), { flag: 'wx' });
    return receipt;
  } catch (error) {
    writeFileSync(join(work, 'refusal.json'), JSON.stringify({ prepared: false, placed: false, parent, source, candidate, reason: error.message }), { flag: 'wx' });
    throw refused(`${error.message} The unregistered preparation is retained at ${work}.`);
  }
}

async function main() {
  const [sourceFolder, entryFolder, keptFolder, ...extra] = process.argv.slice(2);
  if (extra.length || ![sourceFolder, entryFolder, keptFolder].every(value => value && isAbsolute(value))) throw refused('The native run must name its three granted state folders.');
  const chunks = []; let bytes = 0;
  for await (const chunk of process.stdin) { bytes += chunk.length; if (bytes > 16_384) throw refused('The preparation input exceeds its declared bound.'); chunks.push(chunk); }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  const correction = JSON.parse(readFileSync(join(HERE, 'package-closure-correction.json'), 'utf8'));
  const preparerChecks = preparerSelfChecks(keptFolder);
  const result = prepareWorkshopPackageCorrection(input, { sourceFolder, entryFolder, keptFolder, correction, preparerChecks });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
