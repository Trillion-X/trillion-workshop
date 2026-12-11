// Read-only identity and inventory checks for one fixed retained Workshop candidate.
// Neither this module nor the checker driver patches, clones, commits or places source.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, lstatSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
export const SHA = /^[0-9a-f]{40}$/;
export const SHA256 = /^[0-9a-f]{64}$/;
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
export const SCAFFOLD = "This directory belongs only to the fixed reviewed Workshop coordinator correction.\nThe native helper may create separate candidates and test fixtures here.\nThe current Workshop source is never inside this writable directory.\n";
export const REGRESSION_CASES = 111;

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const blob = bytes => createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
export const refuse = message => new Error(message);
export const under = (root, path) => path === root || path.startsWith(root + sep);
export const overlap = (a, b) => under(a, b) || under(b, a);
export const present = path => Boolean(lstatSync(path, { throwIfNoEntry: false }));
export const plain = path => typeof path === 'string' && path.length > 0 && !isAbsolute(path)
  && !path.split('/').some(part => !part || part === '.' || part === '..') && !path.includes('\0');

export function realFolder(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path) throw refuse('A granted folder must be an ordinary absolute path.');
  const real = realpathSync(path);
  if (real !== path || !lstatSync(real).isDirectory()) throw refuse('A granted folder must be a real directory, not a linked path.');
  return real;
}


export function gitEnv() {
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


export function hashes(path, size) {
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


export function trackedAt(source, policy) {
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


export function declaredRuntime(source, tracked, policy) {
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


export function checkedPolicy(policy) {
  if (!policy || policy.id !== 'contained-deployment-connection-correction'
      || !SHA.test(policy.reviewed_commit ?? '') || !SHA.test(policy.commit ?? '')
      || !SHA.test(policy.candidate_commit ?? '') || policy.retained_stage !== '.workshop-coordinator-correction-6fbb5883b993-WzLlyF'
      || policy.project_relative !== 'dev/trillion-workshop' || policy.checker_output_relative !== '.trillion-coordinator-checks-20261205/out'
      || !SHA256.test(policy.original_policy_sha256 ?? '') || !SHA256.test(policy.first_failed_gate_sha256 ?? '')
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


export function bindEntry(source, entries, expected, policy) {
  const bytes = readFileSync(join(entries, 'workshop.json'));
  if (expected !== policy.entry_sha256 || digest(bytes) !== expected) throw refuse('The current Workshop entry changed; read it again.');
  const entry = JSON.parse(bytes.toString('utf8'));
  if (entry.label !== 'workshop' || entry.packages !== 'tools' || entry.commit !== policy.commit
      || !entry.place || Object.keys(entry.place).length !== 1 || entry.place.at !== source) {
    throw refuse('The granted source is not the current fixed Workshop place.');
  }
  return entry;
}


export function layoutOf(source, entries, target, policy) {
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
  if (target !== join(home, policy.project_relative, '.trillion-coordinator-repair-20261205', 'tools', 'workshop-coordinator-correction', 'candidate-parent')
      || basename(target) !== 'candidate-parent' || basename(dirname(target)) !== 'workshop-coordinator-correction'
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


export function linkTarget(root, path, link, protectedRoots) {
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


export function inventory(root, tracked, runtime, protectedRoots) {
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


export function gitState(source) {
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


export function sameInventory(before, after) {
  if (JSON.stringify(before) !== JSON.stringify(after)) throw refuse('The destination differs from the complete tracked/runtime inventory.');
}


export function destinationGit(candidate, policy) {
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


export function checkNoHardlinks(source, candidate, before) {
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


export function guardBefore(before, tracked, policy) {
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


export function expectedAfter(before, policy) {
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


export function candidateDetails(candidate, policy) {
  const commit = gitRead(candidate, ['rev-parse', 'HEAD']);
  if (commit !== policy.candidate_commit) throw refuse('The retained candidate commit differs from the independently observed HEAD.');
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


export function samePages(candidate, pageReceipt) {
  const kept = join(candidate, '.git', 'workshop-pages.json');
  if (pageReceipt ? !present(kept) || !lstatSync(kept).isFile() || lstatSync(kept).isSymbolicLink()
    || digest(readFileSync(kept)) !== digest(pageReceipt) : present(kept)) {
    throw refuse('The copied native page-owner receipt differs.');
  }
}


export function regularText(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw refuse('A durable preparation record is not a regular file.');
  return readFileSync(path, 'utf8');
}

export const STEPS_FILE = 'tools/start-a-computer/workshop-coordinator-correction-v2/check-retained-candidate.steps.json';
export const CHECKER_STEP = 'check-fixed-retained-coordinator-candidate';
export const SPLIT_PACKAGE_FILES = ['check-retained-candidate.steps.json', 'check-retained-candidate.mjs',
  'correction-state.mjs', 'coordinator-correction.json', 'finalize-retained-candidate.mjs',
  'test/split-correction.test.mjs', 'what-this-tool-does-and-how-to-run-it.json'];

export function packageProof(folder) {
  return SPLIT_PACKAGE_FILES.map(name => {
    const at = join(folder, name), stat = lstatSync(at);
    if (!stat.isFile() || stat.isSymbolicLink()) throw refuse('A fixed split-helper file is not a regular file.');
    return { path: 'tools/start-a-computer/workshop-coordinator-correction-v2/' + name, blob: blob(readFileSync(at)) };
  });
}

export function taskPaths(home, policy) {
  realFolder(home);
  const project = join(home, policy.project_relative);
  return {
    home, project,
    source: join(home, '.trillion', 'places', 'workshop-relocated-' + policy.commit, 'source'),
    target: join(project, '.trillion-coordinator-repair-20261205', 'tools', 'workshop-coordinator-correction', 'candidate-parent'),
    outputParent: join(project, policy.checker_output_relative),
  };
}

export function candidatePaths(target, policy) {
  const stage = join(target, policy.retained_stage), final = join(target, 'workshop-coordinator-corrected-' + policy.reviewed_commit);
  return { stage, retained: join(stage, 'source'), final, published: join(final, 'source'),
    firstLog: join(stage, 'coordinator-source-regressions.log'), firstRefusal: join(stage, 'refusal.json') };
}

export function findCurrentEntries(home, source, policy) {
  const persons = realFolder(join(home, 'Library', 'Application Support', 'Trillion', 'computer', 'persons'));
  const names = readdirSync(persons);
  if (names.length > 128) throw refuse('The native account-folder lookup exceeds its fixed bound.');
  const matches = [];
  for (const name of names) {
    const person = join(persons, name), stat = lstatSync(person);
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
    const entries = join(person, 'tool-places'), at = join(entries, 'workshop.json');
    const file = lstatSync(at, { throwIfNoEntry: false });
    if (!file?.isFile() || file.isSymbolicLink() || file.size > 16384) continue;
    if (digest(readFileSync(at)) !== policy.entry_sha256) continue;
    realFolder(entries); bindEntry(source, entries, policy.entry_sha256, policy); matches.push(entries);
  }
  if (matches.length !== 1) throw refuse('The fixed current Workshop entry must have exactly one native account match.');
  return matches[0];
}

export function checkOutputFolder(out, home, checkerCommit, policy) {
  const real = realFolder(out), paths = taskPaths(home, policy);
  if (!SHA.test(checkerCommit ?? '') || dirname(real) !== paths.outputParent
      || !basename(real).startsWith(checkerCommit.slice(0, 12) + '-')
      || overlap(real, paths.source) || overlap(real, paths.target)) {
    throw refuse('The checker output is not its dedicated ordinary task output folder.');
  }
  return real;
}

export function readState({ source, entries, target, candidate }, policy) {
  checkedPolicy(policy);
  for (const folder of [source, entries, target, candidate]) realFolder(folder);
  const entry = bindEntry(source, entries, policy.entry_sha256, policy), layout = layoutOf(source, entries, target, policy);
  const places = candidatePaths(target, policy);
  if (candidate !== places.retained && candidate !== places.published) throw refuse('Only the fixed retained or completed candidate may be inspected.');
  const tracked = trackedAt(source, policy), sourceGit = gitState(source);
  const runtime = declaredRuntime(source, tracked, policy);
  const before = inventory(source, tracked, runtime.roots, layout.protectedRoots);
  guardBefore(before, tracked, policy);
  const details = candidateDetails(candidate, policy), candidateGit = gitState(candidate);
  const expected = expectedAfter(before, policy);
  const after = inventory(candidate, details.tracked, runtime.roots, layout.protectedRoots);
  sameInventory(expected, after); samePages(candidate, runtime.pageReceipt); checkNoHardlinks(source, candidate, before);
  const firstLog = regularText(places.firstLog), firstRefusal = regularText(places.firstRefusal);
  if (digest(firstLog) !== policy.first_failed_gate_sha256) throw refuse('The fixed first_failed_gate_sha256 changed.');
  if (!/^# tests 111$/mu.test(firstLog) || !/^# pass 102$/mu.test(firstLog) || !/^# fail 9$/mu.test(firstLog)) {
    throw refuse('The retained first failed gate is not the observed 102-of-111 result.');
  }
  const refused = JSON.parse(firstRefusal);
  if (refused.prepared !== false || refused.placed !== false || refused.source !== source || refused.stage !== places.stage) {
    throw refuse('The retained refusal does not identify this source and exact staging folder.');
  }
  const manifest = JSON.stringify({ before, after });
  return { source, entries, target, candidate, entry, details, before, after, manifest, firstLog,
    original_source_git_sha256: sourceGit, candidate_git_sha256: candidateGit,
    before_inventory_sha256: digest(JSON.stringify(before)), candidate_inventory_sha256: digest(JSON.stringify(after)),
    manifest_sha256: digest(manifest), first_failed_gate_sha256: digest(firstLog), first_refusal_sha256: digest(firstRefusal),
    runtime_roots: runtime.roots, page_owner_receipt_sha256: runtime.pageReceipt ? digest(runtime.pageReceipt) : null };
}

export function unchangedState(first, later) {
  for (const key of ['original_source_git_sha256', 'candidate_git_sha256', 'before_inventory_sha256',
    'candidate_inventory_sha256', 'manifest_sha256', 'first_failed_gate_sha256', 'first_refusal_sha256']) {
    if (first[key] !== later[key]) throw refuse('The checked source or candidate changed at ' + key + '.');
  }
  if (first.details.commit !== later.details.commit || first.details.tree !== later.details.tree
      || JSON.stringify(first.entry) !== JSON.stringify(later.entry)) throw refuse('The checked source or candidate identity changed.');
}

export function stateProof(state, policy) {
  return {
    policy_sha256: digest(JSON.stringify(policy)), reviewed_fix_commit: policy.reviewed_commit,
    parent: policy.commit, candidate_commit: state.details.commit, candidate_tree: state.details.tree,
    changed_paths: state.details.changed, original_source: state.source, native_entries: state.entries,
    candidate: state.candidate, candidate_parent: state.target, source_entry_sha256: policy.entry_sha256,
    source_files_before: policy.source_files, source_files: state.details.tracked.size,
    guarded_corrections: state.details.preserved, runtime_roots: state.runtime_roots,
    page_owner_receipt_sha256: state.page_owner_receipt_sha256,
    original_source_git_sha256: state.original_source_git_sha256, candidate_git_sha256: state.candidate_git_sha256,
    before_inventory_sha256: state.before_inventory_sha256, candidate_inventory_sha256: state.candidate_inventory_sha256,
    manifest_sha256: state.manifest_sha256, first_failed_gate_sha256: state.first_failed_gate_sha256,
    first_refusal_sha256: state.first_refusal_sha256,
  };
}

/** Real-Git fixture entry point. Native input cannot replace this packaged policy or its checks. */
