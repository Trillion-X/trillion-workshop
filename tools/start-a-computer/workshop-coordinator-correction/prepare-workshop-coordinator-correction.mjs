// Prepare only the fixed reviewed coordinator correction in a separate source.
// Original source and tool-places grants are read-only. The sole write grant is
// a dedicated candidate parent outside protected state and the live source.
// No remote fetch, source hooks, credentials, placement, deployment or AI launch.
// The native CLI accepts only folder grants and the fixed current-entry hash.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, readlinkSync, readSync, realpathSync, renameSync, rmdirSync,
  symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHA = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_ENTRIES = 250000;
const FIXED_PATHS = [
  "tools/start-a-computer/do-work/contained-row-client.mjs",
  "tools/start-a-computer/do-work/contained-row-owner.mjs",
  "tools/start-a-computer/test/contained-owner.test.mjs",
  "tools/start-a-computer/test/contained-row-client.test.mjs"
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
  "tools/start-a-computer/do-work/start-a-computer.mjs",
  "package-files.json",
  "tools/start-a-computer/what-this-tool-does-and-how-to-run-it.json",
  "tools/start-a-computer/test/contained-cards.test.mjs"
];
export const TESTS = [
  "tools/start-a-computer/test/contained-cards.test.mjs",
  "tools/start-a-computer/test/contained-hold-proof.test.mjs",
  "tools/start-a-computer/test/contained-owner.test.mjs",
  "tools/start-a-computer/test/contained-probe-session.test.mjs",
  "tools/start-a-computer/test/contained-source.test.mjs",
  "tools/start-a-computer/test/contained-worker.test.mjs",
  "tools/administer-a-rented-host/test/administration-arguments.test.mjs",
  "tools/plan-tasks-and-todo-lists/test/run-a-task-move.test.mjs",
  "tools/plan-tasks-and-todo-lists/test/task-moves.test.mjs",
  "tools/start-a-computer/test/contained-row-client.test.mjs"
];
const SCAFFOLD = "This directory belongs only to the fixed reviewed Workshop coordinator correction.\nThe native helper may create separate candidates and test fixtures here.\nThe current Workshop source is never inside this writable directory.\n";
const REGRESSION_CASES = 111;

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const blob = bytes => createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
const refuse = message => new Error(message);
const under = (root, path) => path === root || path.startsWith(root + sep);
const overlap = (a, b) => under(a, b) || under(b, a);
const present = path => Boolean(lstatSync(path, { throwIfNoEntry: false }));
const plain = path => typeof path === 'string' && path.length > 0 && !isAbsolute(path)
  && !path.split('/').some(part => !part || part === '.' || part === '..') && !path.includes('\0');

function realFolder(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path) throw refuse('A granted folder must be an ordinary absolute path.');
  const real = realpathSync(path);
  if (real !== path || !lstatSync(real).isDirectory()) throw refuse('A granted folder must be a real directory, not a linked path.');
  return real;
}

function gitEnv() {
  const env = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot']) if (process.env[key]) env[key] = process.env[key];
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
}

export function gitRead(folder, args, { optional = false, timeout = 180000 } = {}) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'init.templateDir=', '-C', folder, ...args], {
    env: gitEnv(), encoding: 'utf8', timeout, maxBuffer: 128 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (optional && result.status === 1) return null;
  if (result.error || result.status !== 0) throw refuse('Fixed local Git operation ' + args[0] + ' did not succeed (' + (result.status ?? 'unavailable') + ').');
  return result.stdout.replace(/\n$/, '');
}

function hashes(path, size) {
  const sha = createHash('sha256'), git = createHash('sha1').update('blob ' + size + '\0');
  const fd = openSync(path, 'r'), buffer = Buffer.allocUnsafe(1024 * 1024);
  let bytes = 0;
  try {
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (!n) break;
      bytes += n; sha.update(buffer.subarray(0, n)); git.update(buffer.subarray(0, n));
    }
  } finally { closeSync(fd); }
  if (bytes !== size) throw refuse('A file changed while its bytes were read.');
  return { bytes, sha256: sha.digest('hex'), blob: git.digest('hex') };
}

function trackedAt(source, policy) {
  if (gitRead(source, ['rev-parse', 'HEAD']) !== policy.commit
      || gitRead(source, ['rev-parse', 'HEAD^{tree}']) !== policy.tree) throw refuse('The current source commit or tree differs from the fixed reviewed source.');
  gitRead(source, ['diff-index', '--cached', '--quiet', 'HEAD', '--']);
  const tracked = new Map();
  for (const row of gitRead(source, ['ls-tree', '-r', '-z', '--full-tree', policy.commit]).split('\0').filter(Boolean)) {
    const tab = row.indexOf('\t'), [mode, type, id] = row.slice(0, tab).split(' '), path = row.slice(tab + 1);
    if (!plain(path) || type !== 'blob' || !['100644', '100755', '120000'].includes(mode)) throw refuse('The source contains an unsupported Git entry.');
    tracked.set(path, { mode, blob: id });
  }
  if (tracked.size !== policy.source_files) throw refuse('The tracked source count changed.');
  return tracked;
}

function declaredRuntime(source, tracked, policy) {
  const roots = [...tracked.keys()].filter(path => path === 'package-lock.json' || path.endsWith('/package-lock.json'))
    .map(path => dirname(path) === '.' ? 'node_modules' : dirname(path) + '/node_modules');
  if (JSON.stringify([...new Set(roots)].sort()) !== JSON.stringify([...policy.runtime_roots].sort())) {
    throw refuse('The package-lock-derived runtime roots differ from the reviewed source.');
  }
  const pagePath = join(source, '.git', 'workshop-pages.json');
  let pageReceipt = null;
  if (present(pagePath)) {
    const stat = lstatSync(pagePath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw refuse('The native page-owner receipt must be a regular file.');
    pageReceipt = readFileSync(pagePath);
    const owners = JSON.parse(pageReceipt.toString('utf8'));
    if (!Array.isArray(owners) || owners.some(owner => typeof owner !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(owner))) {
      throw refuse('The native generated-page owner receipt is malformed.');
    }
    roots.push(...owners.map(owner => 'tools/' + owner + '/show/built'));
  }
  return { roots: [...new Set(roots)].sort(), pageReceipt };
}

function checkedPolicy(policy) {
  if (!policy || policy.id !== 'contained-deployment-connection-correction'
      || !SHA.test(policy.reviewed_commit ?? '') || !SHA.test(policy.commit ?? '')
      || !SHA.test(policy.tree ?? '') || !SHA256.test(policy.entry_sha256 ?? '')
      || !Number.isInteger(policy.source_files) || policy.source_files < 1
      || policy.candidate_files !== policy.source_files + 2 || policy.regression_cases !== REGRESSION_CASES
      || !Array.isArray(policy.runtime_roots) || policy.runtime_roots.some(path => !plain(path))
      || new Set(policy.runtime_roots).size !== policy.runtime_roots.length) throw refuse('The fixed correction policy is malformed.');
  if (!Array.isArray(policy.files) || JSON.stringify(policy.files.map(file => file.path).sort()) !== JSON.stringify([...FIXED_PATHS].sort())) {
    throw refuse('The fixed correction changes an undeclared path.');
  }
  for (const file of policy.files) {
    const addition = file.path.endsWith('/contained-row-client.mjs') || file.path.endsWith('/contained-row-client.test.mjs');
    if ((addition ? file.before_blob !== null || file.before_mode !== null : !SHA.test(file.before_blob ?? '') || file.before_mode !== '100644')
        || file.after_mode !== '100644' || !SHA.test(file.after_blob ?? '')
        || typeof file.after !== 'string' || blob(Buffer.from(file.after)) !== file.after_blob) {
      throw refuse('The fixed before/after identities or bytes are invalid: ' + file.path);
    }
  }
  if (!Array.isArray(policy.preserved_files)
      || JSON.stringify(policy.preserved_files.map(file => file.path).sort()) !== JSON.stringify([...PRESERVED_PATHS].sort())
      || policy.preserved_files.some(file => !SHA.test(file.blob ?? ''))) throw refuse('The fixed preservation set is malformed.');
  for (const file of policy.files.filter(file => file.before_blob !== null)) {
    if (policy.preserved_files.find(guard => guard.path === file.path)?.blob !== file.before_blob) throw refuse('The correction does not retain its reviewed before guard.');
  }
  return policy;
}

function bindEntry(source, entries, expected, policy) {
  const bytes = readFileSync(join(entries, 'workshop.json'));
  if (expected !== policy.entry_sha256 || digest(bytes) !== expected) throw refuse('The current Workshop entry changed; read it again.');
  const entry = JSON.parse(bytes.toString('utf8'));
  if (entry.label !== 'workshop' || entry.packages !== 'tools' || entry.commit !== policy.commit
      || !entry.place || Object.keys(entry.place).length !== 1 || entry.place.at !== source) {
    throw refuse('The granted source is not the current fixed Workshop place.');
  }
  return entry;
}

function layoutOf(source, entries, target, policy) {
  const marker = '/Library/Application Support/Trillion/computer/persons/';
  const position = entries.indexOf(marker);
  if (position <= 0 || entries.indexOf(marker, position + 1) !== -1) throw refuse('The entry folder is not in the expected native account layout.');
  const home = entries.slice(0, position), tail = entries.slice(position + marker.length).split('/');
  if (tail.length !== 2 || !tail[0] || tail[1] !== 'tool-places') throw refuse('The entry grant is not an exact native tool-places folder.');
  const state = home + marker + tail[0];
  const protectedRoots = [state, dirname(state), dirname(dirname(state)),
    join(home, '.ssh'), join(home, 'Library', 'Keychains')];
  if (source !== join(home, '.trillion', 'places', 'workshop-relocated-' + policy.commit, 'source')) {
    throw refuse('The source is not the fixed current ordinary Workshop location.');
  }
  if (!under(home, target) || target === home || protectedRoots.some(root => overlap(root, target))
      || overlap(source, target) || overlap(entries, target)) {
    throw refuse('The writable destination overlaps a protected native folder or the current source.');
  }
  if (basename(target) !== 'candidate-parent' || basename(dirname(target)) !== 'workshop-coordinator-correction'
      || basename(dirname(dirname(target))) !== 'tools'
      || basename(dirname(dirname(dirname(target)))) !== '.trillion-coordinator-repair-20261205') {
    throw refuse('The writable grant must be the isolated candidate-parent of this new helper package.');
  }
  const scaffold = join(target, 'README.md'), stat = lstatSync(scaffold);
  if (!stat.isFile() || stat.isSymbolicLink() || readFileSync(scaffold, 'utf8') !== SCAFFOLD) {
    throw refuse('The dedicated writable destination scaffold differs from the fixed package.');
  }
  return { home, state, protectedRoots };
}

function linkTarget(root, path, link, protectedRoots) {
  const named = resolve(dirname(join(root, path)), link);
  if (!isAbsolute(link) && under(root, named)) {
    const actual = realpathSync(join(root, path));
    if (!under(root, actual)) throw refuse('A relative source link resolves outside the copied source: ' + path);
    return { inside_source: relative(root, actual).split(sep).join('/') };
  }
  if (!isAbsolute(link)) throw refuse('A relative runtime link would change its owner after relocation: ' + path);
  const actual = realpathSync(join(root, path));
  if (under(root, actual) || protectedRoots.some(closed => overlap(closed, actual))) {
    throw refuse('A source or runtime link points back into protected native state: ' + path);
  }
  return { outside_source: actual };
}

function inventory(root, tracked, runtime, protectedRoots) {
  const result = {}, counts = { entries: 0, bytes: 0, runtime_files: 0 };
  function visit(folder, prefix = '') {
    for (const name of readdirSync(folder).sort()) {
      if (!prefix && name === '.git') continue;
      const path = prefix ? prefix + '/' + name : name, file = join(root, path), stat = lstatSync(file);
      if (++counts.entries > MAX_ENTRIES) throw refuse('The source inventory exceeds its fixed entry bound.');
      if (stat.isDirectory()) { result[path] = { kind: 'directory' }; visit(file, path); continue; }
      const inRuntime = runtime.some(base => path === base || path.startsWith(base + '/'));
      if (!tracked.has(path) && !inRuntime) throw refuse('An untracked file is outside the declared runtime roots: ' + path);
      if (!tracked.has(path)) counts.runtime_files++;
      if (stat.isSymbolicLink()) {
        const link = readlinkSync(file);
        result[path] = { kind: 'link', link, blob: blob(Buffer.from(link)), target: linkTarget(root, path, link, protectedRoots) };
      } else if (stat.isFile()) {
        counts.bytes += stat.size;
        if (counts.bytes > MAX_BYTES) throw refuse('The source inventory exceeds its fixed byte bound.');
        result[path] = { kind: 'file', executable: Boolean(stat.mode & 0o111), ...hashes(file, stat.size) };
      } else throw refuse('The source has a non-file runtime entry: ' + path);
    }
  }
  visit(root);
  for (const [path, expected] of tracked) {
    const found = result[path];
    if (!found || found.blob !== expected.blob || (expected.mode === '120000') !== (found.kind === 'link')
        || (found.kind === 'file' && found.executable !== (expected.mode === '100755'))) {
      throw refuse('The actual tracked source bytes differ from the reviewed commit: ' + path);
    }
  }
  return { entries: Object.fromEntries(Object.entries(result).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)), counts };
}

function gitState(source) {
  const git = join(source, '.git');
  if (!lstatSync(git).isDirectory() || realpathSync(git) !== git
      || realpathSync(gitRead(source, ['rev-parse', '--path-format=absolute', '--git-common-dir'])) !== git
      || present(join(git, 'commondir')) || present(join(git, 'gitdir')) || present(join(git, 'objects', 'info', 'alternates'))) {
    throw refuse('The source Git objects must be self-contained, without worktree pointers or alternates.');
  }
  const rows = [];
  function visit(folder, prefix = '') {
    for (const name of readdirSync(folder).sort()) {
      const path = prefix ? prefix + '/' + name : name, file = join(folder, name), stat = lstatSync(file);
      if (stat.isDirectory()) { rows.push([path, 'directory']); visit(file, path); }
      else if (stat.isFile()) rows.push([path, hashes(file, stat.size).sha256]);
      else if (stat.isSymbolicLink()) rows.push([path, 'link', readlinkSync(file)]);
      else throw refuse('The source Git owner contains an unsupported entry.');
    }
  }
  visit(git);
  return digest(JSON.stringify(rows));
}

function copyRuntime(source, candidate, before, tracked) {
  for (const [path, item] of Object.entries(before.entries)) {
    const to = join(candidate, path);
    if (item.kind === 'directory') { mkdirSync(to, { recursive: true }); continue; }
    if (tracked.has(path)) continue;
    if (present(to)) throw refuse('The clone unexpectedly already holds a runtime path: ' + path);
    mkdirSync(dirname(to), { recursive: true });
    if (item.kind === 'file') {
      copyFileSync(join(source, path), to);
      chmodSync(to, item.executable ? 0o755 : 0o644);
    } else symlinkSync(item.link, to);
  }
}

function sameInventory(before, after) {
  if (JSON.stringify(before) !== JSON.stringify(after)) throw refuse('The destination differs from the complete tracked/runtime inventory.');
}

function freeze(folder) {
  for (const name of readdirSync(folder)) {
    const file = join(folder, name), stat = lstatSync(file);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) freeze(file);
    else chmodSync(file, stat.mode & ~0o222);
  }
  chmodSync(folder, lstatSync(folder).mode & ~0o222);
}

function destinationGit(candidate, policy) {
  const git = join(candidate, '.git');
  if (!lstatSync(git).isDirectory() || realpathSync(git) !== git
      || realpathSync(gitRead(candidate, ['rev-parse', '--path-format=absolute', '--git-common-dir'])) !== git
      || present(join(git, 'commondir')) || present(join(git, 'gitdir'))
      || present(join(git, 'objects', 'info', 'alternates'))) throw refuse('The copied Git repository still depends on another Git owner.');
  const forbidden = gitRead(candidate, ['config', '--local', '--get-regexp',
    '^(remote\\.|include\\.|includeif\\.|core\\.worktree|core\\.hookspath|core\\.fsmonitor|extensions\\.worktreeconfig)'], { optional: true });
  if (forbidden !== null) throw refuse('The copied Git configuration retains an external owner dependency.');
  if (gitRead(candidate, ['rev-parse', 'HEAD']) !== policy.commit
      || gitRead(candidate, ['rev-parse', 'HEAD^{tree}']) !== policy.tree) throw refuse('The copied commit or tree changed.');
  gitRead(candidate, ['fsck', '--full', '--strict', '--no-reflogs']);
}

function checkNoHardlinks(source, candidate, before) {
  for (const [path, item] of Object.entries(before.entries)) if (item.kind === 'file') {
    const a = lstatSync(join(source, path)), b = lstatSync(join(candidate, path));
    if (a.dev === b.dev && a.ino === b.ino) throw refuse('A destination file remains hardlinked to the original source.');
  }
  function visit(folder, prefix = '') {
    for (const name of readdirSync(folder)) {
      const path = prefix ? prefix + '/' + name : name, at = join(folder, name), b = lstatSync(at);
      if (b.isDirectory()) visit(at, path);
      else if (b.isFile()) {
        const a = lstatSync(join(source, '.git', path), { throwIfNoEntry: false });
        if (a && a.dev === b.dev && a.ino === b.ino) throw refuse('A Git object remains hardlinked to the original source.');
      } else throw refuse('The destination Git owner contains a linked entry.');
    }
  }
  visit(join(candidate, '.git'));
}

function inputFolders(input, options, policy) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !['computer', 'expected_entry_sha256'].includes(key))
      || input.expected_entry_sha256 !== policy.entry_sha256) throw refuse('Input must name only the fixed expected-entry hash and its folder grants.');
  const computer = input.computer;
  if (!computer || Object.keys(computer).sort().join('|') !== 'change-a-folder|read-a-folder'
      || !Array.isArray(computer['read-a-folder']) || computer['read-a-folder'].length !== 2) {
    throw refuse('Two exact read-folder targets and one exact writable target are required.');
  }
  const reads = computer['read-a-folder'], write = computer['change-a-folder'];
  for (const given of [...reads, write]) if (!given || Object.keys(given).join(',') !== 'folder') {
    throw refuse('A folder grant has an unexpected shape.');
  }
  const sourceFolder = realFolder(reads[0].folder), entryFolder = realFolder(reads[1].folder);
  const targetFolder = realFolder(options.targetFolder);
  if (write.folder !== targetFolder || (options.sourceFolder && options.sourceFolder !== sourceFolder)
      || (options.entryFolder && options.entryFolder !== entryFolder)) {
    throw refuse('Input differs from the exact folders passed to the preparation.');
  }
  return { sourceFolder, entryFolder, targetFolder };
}

function guardBefore(before, tracked, policy) {
  for (const file of policy.files) {
    const found = before.entries[file.path], kept = tracked.get(file.path);
    if (file.before_blob === null ? found !== undefined || kept !== undefined
      : found?.kind !== 'file' || found.blob !== file.before_blob
        || kept?.blob !== file.before_blob || kept.mode !== file.before_mode) {
      throw refuse('The correction before bytes or absence changed: ' + file.path);
    }
  }
  for (const file of policy.preserved_files) if (before.entries[file.path]?.blob !== file.blob) {
    throw refuse('An earlier guarded correction changed: ' + file.path);
  }
}

function expectedAfter(before, policy) {
  const entries = structuredClone(before.entries);
  for (const file of policy.files) {
    let parent = dirname(file.path);
    while (parent !== '.') { entries[parent] ??= { kind: 'directory' }; parent = dirname(parent); }
    const bytes = Buffer.from(file.after);
    entries[file.path] = { kind: 'file', executable: false, bytes: bytes.length,
      sha256: digest(bytes), blob: blob(bytes) };
  }
  const ordered = Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  return { entries: ordered, counts: { entries: Object.keys(entries).length,
    bytes: Object.values(entries).filter(item => item.kind === 'file').reduce((sum, item) => sum + item.bytes, 0),
    runtime_files: before.counts.runtime_files } };
}

function writeCorrection(candidate, file) {
  let parent = candidate;
  for (const component of file.path.split('/').slice(0, -1)) {
    parent = join(parent, component);
    const stat = lstatSync(parent, { throwIfNoEntry: false });
    if (!stat) mkdirSync(parent);
    else if (!stat.isDirectory() || stat.isSymbolicLink()) throw refuse('A correction parent is not an owned directory.');
  }
  const at = join(candidate, file.path), stat = lstatSync(at, { throwIfNoEntry: false });
  if (file.before_blob === null ? stat !== undefined : !stat?.isFile() || stat.isSymbolicLink()) {
    throw refuse('The correction destination is not its reviewed regular file or absence.');
  }
  writeFileSync(at, file.after, { flag: file.before_blob === null ? 'wx' : 'w' });
  chmodSync(at, 0o644);
}

function candidateDetails(candidate, policy) {
  const commit = gitRead(candidate, ['rev-parse', 'HEAD']);
  if (gitRead(candidate, ['rev-list', '--parents', '-n', '1', 'HEAD']) !== commit + ' ' + policy.commit) {
    throw refuse('The candidate does not have the exact single reviewed parent.');
  }
  const tree = gitRead(candidate, ['rev-parse', 'HEAD^{tree}']);
  const changed = gitRead(candidate, ['diff-tree', '--no-commit-id', '--name-only', '-r', commit]).split('\n').filter(Boolean).sort();
  if (JSON.stringify(changed) !== JSON.stringify([...FIXED_PATHS].sort())) throw refuse('The candidate changes an unapproved path.');
  const tracked = trackedAt(candidate, { ...policy, commit, tree, source_files: policy.candidate_files });
  for (const file of policy.files) if (tracked.get(file.path)?.blob !== file.after_blob || tracked.get(file.path)?.mode !== file.after_mode) {
    throw refuse('The candidate lacks the reviewed after blob or mode: ' + file.path);
  }
  const preserved = policy.preserved_files.map(file => {
    const replacement = policy.files.find(change => change.path === file.path);
    const expected = replacement?.after_blob ?? file.blob;
    if (tracked.get(file.path)?.blob !== expected) throw refuse('The candidate lost a required earlier correction: ' + file.path);
    return { path: file.path, before_blob: file.blob, blob: expected, superseded: Boolean(replacement) };
  });
  destinationGit(candidate, { commit, tree });
  return { commit, tree, changed, tracked, preserved };
}

export function requirePassingTap(log, expected, label) {
  const cases = Number(log.match(/^# tests (\d+)$/mu)?.[1]), passed = Number(log.match(/^# pass (\d+)$/mu)?.[1]);
  if (cases !== expected || passed !== expected || !/^# fail 0$/mu.test(log)
      || !/^# cancelled 0$/mu.test(log) || !/^# skipped 0$/mu.test(log) || !/^# todo 0$/mu.test(log)) {
    throw refuse('The fixed ' + label + ' did not prove all ' + expected + ' cases passed without skips.');
  }
  return { cases, passed };
}

function regressionChecks(candidate, work) {
  const fixtures = mkdtempSync(join(work, 'regression-fixtures-'));
  const env = { ...process.env, TMPDIR: fixtures, TMP: fixtures, TEMP: fixtures }; delete env.NODE_TEST_CONTEXT;
  const done = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...TESTS], {
    cwd: candidate, env, encoding: 'utf8', timeout: 240000,
    maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
  });
  const log = (done.stdout || '') + (done.stderr || ''), at = join(work, 'coordinator-source-regressions.log');
  writeFileSync(at, log, { flag: 'wx', mode: 0o400 });
  let fixturesRemoved = false;
  try { rmdirSync(fixtures); fixturesRemoved = true; } catch {}
  if (done.error || done.status !== 0) throw refuse('The fixed coordinator/source regressions failed; their log is ' + at + '.');
  const counts = requirePassingTap(log, REGRESSION_CASES, 'coordinator/source regressions');
  return { exit_code: 0, tests: TESTS, ...counts, log: at, log_sha256: digest(log), fixtures_removed: fixturesRemoved };
}

function samePages(candidate, pageReceipt) {
  const kept = join(candidate, '.git', 'workshop-pages.json');
  if (pageReceipt ? !present(kept) || !lstatSync(kept).isFile() || lstatSync(kept).isSymbolicLink()
    || digest(readFileSync(kept)) !== digest(pageReceipt) : present(kept)) {
    throw refuse('The copied native page-owner receipt differs.');
  }
}

function regularText(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw refuse('A durable preparation record is not a regular file.');
  return readFileSync(path, 'utf8');
}

/** Real-Git fixture entry point. Native input cannot replace this packaged policy or its checks. */
export function prepareCorrection(input, options) {
  const policy = checkedPolicy(options.policy), policyHash = digest(JSON.stringify(policy));
  const { sourceFolder: source, entryFolder: entries, targetFolder: target } = inputFolders(input, options, policy);
  const entry = bindEntry(source, entries, input.expected_entry_sha256, policy);
  const layout = layoutOf(source, entries, target, policy);
  const tracked = trackedAt(source, policy), beforeGit = gitState(source);
  const runtime = declaredRuntime(source, tracked, policy);
  const before = inventory(source, tracked, runtime.roots, layout.protectedRoots);
  guardBefore(before, tracked, policy);
  const expected = expectedAfter(before, policy);
  const beforeHash = digest(JSON.stringify(before)), afterHash = digest(JSON.stringify(expected));
  const final = join(target, 'workshop-coordinator-corrected-' + policy.reviewed_commit), candidate = join(final, 'source');
  const lock = join(target, '.workshop-coordinator-correction-' + policy.reviewed_commit + '.lock');
  const sourceStillUnchanged = () => {
    bindEntry(source, entries, input.expected_entry_sha256, policy);
    trackedAt(source, policy);
    if (gitState(source) !== beforeGit) throw refuse('The original Git owner changed during preparation.');
    sameInventory(before, inventory(source, tracked, runtime.roots, layout.protectedRoots));
  };
  const verifyExisting = () => {
    if (!lstatSync(final).isDirectory() || realpathSync(final) !== final) throw refuse('The fixed destination is not a real preparation directory.');
    const receipt = JSON.parse(regularText(join(final, 'preparation.json')));
    if (receipt.prepared !== true || receipt.placed !== false || receipt.parent !== policy.commit
        || receipt.source !== candidate || receipt.original_source !== source || receipt.correction_sha256 !== policyHash
        || receipt.expected_kept_entry_sha256 !== policy.entry_sha256 || receipt.inventory_sha256 !== afterHash
        || receipt.before_inventory_sha256 !== beforeHash || receipt.manifest !== join(final, 'source-manifest.json')) {
      throw refuse('The existing destination belongs to a different preparation; it will not be overwritten.');
    }
    const details = candidateDetails(candidate, policy);
    if (receipt.commit !== details.commit || receipt.tree !== details.tree || receipt.source_files !== details.tracked.size
        || JSON.stringify(receipt.changed_paths) !== JSON.stringify(details.changed)) throw refuse('The existing candidate identity differs from its receipt.');
    sameInventory(expected, inventory(candidate, details.tracked, runtime.roots, layout.protectedRoots));
    samePages(candidate, runtime.pageReceipt); checkNoHardlinks(source, candidate, before);
    const manifest = regularText(receipt.manifest);
    if (digest(manifest) !== receipt.manifest_sha256 || manifest !== JSON.stringify({ before, after: expected })) {
      throw refuse('The existing inventory manifest differs.');
    }
    if (receipt.checks?.log !== join(final, 'coordinator-source-regressions.log') || receipt.checks.exit_code !== 0
        || JSON.stringify(receipt.checks.tests) !== JSON.stringify(TESTS)) throw refuse('The existing regression receipt differs.');
    const log = regularText(receipt.checks.log), counts = requirePassingTap(log, REGRESSION_CASES, 'saved coordinator/source regressions');
    if (digest(log) !== receipt.checks.log_sha256 || receipt.checks.cases !== counts.cases || receipt.checks.passed !== counts.passed) {
      throw refuse('The existing regression log differs from its receipt.');
    }
    sourceStillUnchanged();
    return { ...receipt, existing_destination_verified: true };
  };
  // A completed, fully revalidated result is recoverable even if a writer stopped
  // after publication and left its lock. An incomplete directory is never resumed.
  if (present(final)) return verifyExisting();
  let lockFd, stage;
  try {
    lockFd = openSync(lock, 'wx', 0o600);
    writeFileSync(lockFd, JSON.stringify({ parent: policy.commit, correction_sha256: policyHash }));
    if (present(final)) return verifyExisting();
    stage = mkdtempSync(join(target, '.workshop-coordinator-correction-' + policy.reviewed_commit.slice(0, 12) + '-'));
    const prepared = join(stage, 'source');
    gitRead(stage, ['clone', '--local', '--no-hardlinks', '--no-checkout', '--dissociate', '--', source, prepared]);
    gitRead(prepared, ['remote', 'remove', 'origin']);
    gitRead(prepared, ['checkout', '--detach', policy.commit]);
    copyRuntime(source, prepared, before, tracked);
    if (runtime.pageReceipt) writeFileSync(join(prepared, '.git', 'workshop-pages.json'), runtime.pageReceipt, { flag: 'wx' });
    destinationGit(prepared, policy);
    sameInventory(before, inventory(prepared, trackedAt(prepared, policy), runtime.roots, layout.protectedRoots));
    checkNoHardlinks(source, prepared, before);
    for (const file of policy.files) writeCorrection(prepared, file);
    gitRead(prepared, ['add', '--', ...FIXED_PATHS]);
    gitRead(prepared, ['-c', 'user.name=Trillion source preparation', '-c', 'user.email=source-preparation@trillion.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '-m', 'Prepare reviewed coordinator connection lifecycle correction']);
    let details = candidateDetails(prepared, policy);
    sameInventory(expected, inventory(prepared, details.tracked, runtime.roots, layout.protectedRoots));
    const checked = regressionChecks(prepared, stage);
    details = candidateDetails(prepared, policy);
    const after = inventory(prepared, details.tracked, runtime.roots, layout.protectedRoots);
    sameInventory(expected, after); samePages(prepared, runtime.pageReceipt);
    checkNoHardlinks(source, prepared, before); sourceStillUnchanged();
    freeze(prepared);
    const manifestBytes = JSON.stringify({ before, after });
    const receipt = { prepared: true, placed: false, correction: policy.id, correction_sha256: policyHash,
      reviewed_commit: policy.reviewed_commit, source: candidate, original_source: source,
      commit: details.commit, parent: policy.commit, tree: details.tree, changed_paths: details.changed,
      source_files_before: tracked.size, source_files: details.tracked.size,
      guarded_corrections: details.preserved, unchanged_guarded_files: details.preserved.filter(file => !file.superseded).length,
      runtime_roots: runtime.roots, before_inventory_sha256: beforeHash, inventory_sha256: afterHash,
      page_owner_receipt_sha256: runtime.pageReceipt ? digest(runtime.pageReceipt) : null,
      source_git_state_sha256: beforeGit, expected_kept_entry_sha256: policy.entry_sha256, expected_kept_entry: entry,
      original_source_unchanged: true, git_self_contained: true, no_shared_hardlinks: true,
      location_checked_against_native_source_tree_rules: true,
      runtime_verification: 'Every copied runtime file byte and link text/target is preserved; external linked contents remain with their existing outside-state owner.',
      manifest: join(final, 'source-manifest.json'), manifest_sha256: digest(manifestBytes),
      checks: { ...checked, log: join(final, 'coordinator-source-regressions.log') },
      preparer_checks: options.preparerChecks ?? null };
    sourceStillUnchanged();
    // Exclusive mkdir reserves the absent final directory without overwriting any
    // other writer. Only a complete tree, manifest and passing log precede receipt.
    mkdirSync(final, { mode: 0o700 });
    const frozenRootMode = lstatSync(prepared).mode & 0o777;
    chmodSync(prepared, frozenRootMode | 0o200);
    renameSync(prepared, candidate); chmodSync(candidate, frozenRootMode);
    writeFileSync(join(final, 'source-manifest.json'), manifestBytes, { flag: 'wx', mode: 0o400 });
    writeFileSync(join(final, 'coordinator-source-regressions.log'), readFileSync(checked.log), { flag: 'wx', mode: 0o400 });
    writeFileSync(join(final, 'preparation.json'), JSON.stringify(receipt), { flag: 'wx', mode: 0o400 });
    unlinkSync(checked.log);
    // A fixed regression may retain its own ordinary temporary evidence. Do not
    // recursively delete it; the prepared source itself is complete and verified.
    try { rmdirSync(stage); stage = null; } catch {}
    return receipt;
  } catch (error) {
    if (stage && present(stage)) {
      try { writeFileSync(join(stage, 'refusal.json'), JSON.stringify({ prepared: false, placed: false,
        reason: error.message, source, stage, destination: final }), { flag: 'wx', mode: 0o400 }); } catch {}
    }
    throw refuse(error.message + (stage ? ' The unplaced staging directory is retained at ' + stage + '.' : ''));
  } finally {
    if (lockFd !== undefined) { closeSync(lockFd); unlinkSync(lock); }
  }
}

export function selfChecks(kept, target) {
  const folder = mkdtempSync(join(realFolder(kept), 'workshop-coordinator-self-check-'));
  // Synthetic account layouts must live under the granted ordinary target,
  // never below native kept state, whose path already contains that marker.
  const fixtures = mkdtempSync(join(realFolder(target), '.workshop-coordinator-fixtures-'));
  const env = { ...process.env, TMPDIR: fixtures, TMP: fixtures, TEMP: fixtures }; delete env.NODE_TEST_CONTEXT;
  const done = spawnSync(process.execPath, ['--test', '--test-reporter=tap', join(HERE, 'test', 'prepare-workshop-coordinator-correction.test.mjs')], {
    cwd: HERE, env, timeout: 240000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
  });
  let fixturesRemoved = false;
  try { rmdirSync(fixtures); fixturesRemoved = true; } catch {}
  const log = (done.stdout || '') + (done.stderr || ''), at = join(folder, 'self-checks.log');
  writeFileSync(at, log, { flag: 'wx' });
  if (done.error || done.status !== 0) throw refuse('The fixed correction self-tests did not pass; their log is ' + at + '.');
  const counts = requirePassingTap(log, 22, 'correction self-tests');
  return { ...counts, exit_code: 0, log: at, log_sha256: digest(log), fixture_parent: target, fixtures_removed: fixturesRemoved };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [targetFolder, keptFolder, ...extra] = process.argv.slice(2);
    if (extra.length || !targetFolder || !keptFolder) throw refuse('Only the admitted writable target and kept log folder are accepted.');
    const bytes = readFileSync(0);
    if (bytes.length > 16384) throw refuse('The fixed preparation input is too large.');
    const input = JSON.parse(bytes.toString('utf8'));
    const policy = checkedPolicy(JSON.parse(readFileSync(join(HERE, 'coordinator-correction.json'), 'utf8')));
    const folders = inputFolders(input, { targetFolder }, policy);
    bindEntry(folders.sourceFolder, folders.entryFolder, input.expected_entry_sha256, policy);
    layoutOf(folders.sourceFolder, folders.entryFolder, folders.targetFolder, policy);
    const preparerChecks = selfChecks(keptFolder, folders.targetFolder);
    console.log(JSON.stringify(prepareCorrection(input, { targetFolder, keptFolder, policy, preparerChecks })));
  } catch (error) {
    console.log(JSON.stringify({ prepared: false, placed: false, error: error.message }));
    process.exitCode = 1;
  }
}

