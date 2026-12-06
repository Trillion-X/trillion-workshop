// Prepare the already-reviewed Workshop at an ordinary source location.
// This copies one fixed commit and its existing runtime entries; it never places
// a source, changes a commit, runs source hooks, fetches a remote or deploys anything.
// Native grants supply the current checkout, tool-places read and writable parent.
// Every source and destination identity is checked before publication.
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
  if (!policy || policy.id !== 'relocate-the-reviewed-workshop-source'
      || !SHA.test(policy.commit ?? '') || !SHA.test(policy.tree ?? '') || !SHA256.test(policy.entry_sha256 ?? '')
      || !Number.isInteger(policy.source_files) || policy.source_files < 1
      || !Array.isArray(policy.runtime_roots) || policy.runtime_roots.some(path => !plain(path))
      || new Set(policy.runtime_roots).size !== policy.runtime_roots.length) throw refuse('The fixed relocation policy is malformed.');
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

function layoutOf(source, entries, target) {
  const marker = '/Library/Application Support/Trillion/computer/persons/';
  const position = source.indexOf(marker);
  if (position <= 0 || source.indexOf(marker, position + 1) !== -1) throw refuse('The source is not in the expected native kept-source layout.');
  const home = source.slice(0, position), tail = source.slice(position + marker.length);
  const person = tail.split('/')[0];
  if (!person || tail.split('/')[1] !== 'tool-runs-kept') throw refuse('The source is not one kept native tool-run source.');
  const state = home + marker + person;
  if (entries !== join(state, 'tool-places')) throw refuse('The entry grant is not the source account tool-places folder.');
  if (target !== join(home, '.trillion', 'places')) throw refuse('The writable grant must be the existing ordinary source places folder.');
  const protectedRoots = [state, dirname(state), dirname(dirname(state)),
    join(home, '.ssh'), join(home, 'Library', 'Keychains')];
  if (target === home || under(target, home) || protectedRoots.some(root => overlap(root, target))
      || overlap(source, target) || overlap(entries, target)) throw refuse('The destination overlaps a protected native folder or the current source.');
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
  return { entries: result, counts };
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

/** Fixture entry point; the published CLI always loads the fixed policy beside it. */
export function prepareRelocation(input, options) {
  const policy = checkedPolicy(options.policy);
  const { sourceFolder: source, entryFolder: entries, targetFolder: target } = inputFolders(input, options, policy);
  const entry = bindEntry(source, entries, input.expected_entry_sha256, policy);
  const layout = layoutOf(source, entries, target);
  const tracked = trackedAt(source, policy), beforeGit = gitState(source);
  const runtime = declaredRuntime(source, tracked, policy);
  const before = inventory(source, tracked, runtime.roots, layout.protectedRoots);
  const inventoryHash = digest(JSON.stringify(before));
  const final = join(target, 'workshop-relocated-' + policy.commit), candidate = join(final, 'source');
  const lock = join(target, '.workshop-relocation-' + policy.commit + '.lock');
  const verifyExisting = () => {
      if (!lstatSync(final).isDirectory() || realpathSync(final) !== final) throw refuse('The fixed destination is not a real relocation directory.');
      if (!lstatSync(join(final, 'relocation.json')).isFile() || lstatSync(join(final, 'relocation.json')).isSymbolicLink()) {
        throw refuse('The existing completion receipt is not a regular file.');
      }
      const receipt = JSON.parse(readFileSync(join(final, 'relocation.json'), 'utf8'));
      if (receipt.prepared !== true || receipt.placed !== false || receipt.commit !== policy.commit
          || receipt.tree !== policy.tree || receipt.source !== candidate
          || receipt.expected_kept_entry_sha256 !== policy.entry_sha256 || receipt.inventory_sha256 !== inventoryHash) {
        throw refuse('The existing destination belongs to a different preparation; it will not be overwritten.');
      }
      destinationGit(candidate, policy);
      sameInventory(before, inventory(candidate, tracked, runtime.roots, layout.protectedRoots));
      const keptPages = join(candidate, '.git', 'workshop-pages.json');
      if (runtime.pageReceipt ? !present(keptPages) || digest(readFileSync(keptPages)) !== digest(runtime.pageReceipt) : present(keptPages)) {
        throw refuse('The copied native page-owner receipt differs.');
      }
      checkNoHardlinks(source, candidate, before);
      bindEntry(source, entries, input.expected_entry_sha256, policy);
      if (gitState(source) !== beforeGit) throw refuse('The original Git owner changed during verification.');
      sameInventory(before, inventory(source, tracked, runtime.roots, layout.protectedRoots));
      return { ...receipt, existing_destination_verified: true };
  };
  // A completion receipt permits a read-only recovery even when interruption left
  // the old writer's lock behind. A partial directory is never replaced or resumed.
  if (present(final)) return verifyExisting();
  let lockFd, stage;
  try {
    lockFd = openSync(lock, 'wx', 0o600);
    writeFileSync(lockFd, JSON.stringify({ commit: policy.commit, entry_sha256: policy.entry_sha256 }));
    if (present(final)) return verifyExisting();
    stage = mkdtempSync(join(target, '.workshop-relocation-' + policy.commit.slice(0, 12) + '-'));
    const prepared = join(stage, 'source');
    // Local copy semantics avoid hooks and network. --no-hardlinks owns every Git
    // object; --dissociate prevents borrowed object stores. No original ref changes.
    gitRead(stage, ['clone', '--local', '--no-hardlinks', '--no-checkout', '--dissociate', '--', source, prepared]);
    gitRead(prepared, ['remote', 'remove', 'origin']);
    gitRead(prepared, ['checkout', '--detach', policy.commit]);
    copyRuntime(source, prepared, before, tracked);
    if (runtime.pageReceipt) writeFileSync(join(prepared, '.git', 'workshop-pages.json'), runtime.pageReceipt, { flag: 'wx' });
    destinationGit(prepared, policy);
    const after = inventory(prepared, trackedAt(prepared, policy), runtime.roots, layout.protectedRoots);
    sameInventory(before, after);
    checkNoHardlinks(source, prepared, before);
    bindEntry(source, entries, input.expected_entry_sha256, policy);
    if (gitState(source) !== beforeGit) throw refuse('The original Git owner changed during preparation.');
    sameInventory(before, inventory(source, tracked, runtime.roots, layout.protectedRoots));
    freeze(prepared);
    const manifestBytes = JSON.stringify({ before, after });
    writeFileSync(join(stage, 'source-manifest.json'), manifestBytes, { flag: 'wx', mode: 0o400 });
    const receipt = { prepared: true, placed: false, relocation: policy.id,
      source: candidate, original_source: source, commit: policy.commit, tree: policy.tree,
      source_files: tracked.size, runtime_roots: runtime.roots, inventory_sha256: inventoryHash,
      page_owner_receipt_sha256: runtime.pageReceipt ? digest(runtime.pageReceipt) : null,
      source_git_state_sha256: beforeGit, expected_kept_entry_sha256: policy.entry_sha256, expected_kept_entry: entry,
      original_source_unchanged: true, git_self_contained: true, no_shared_hardlinks: true,
      location_checked_against_native_source_tree_rules: true,
      runtime_verification: 'Every copied runtime file byte and link text/target is preserved; external linked contents remain with their existing outside-state owner.',
      manifest: join(final, 'source-manifest.json'), manifest_sha256: digest(manifestBytes),
      preparer_checks: options.preparerChecks ?? null };
    bindEntry(source, entries, input.expected_entry_sha256, policy);
    // mkdir is the exclusive no-overwrite reservation. The new private directory
    // is ours; a completion receipt is written only after the already-verified
    // tree and manifest stand in it. A crash before that receipt leaves it unready.
    mkdirSync(final, { mode: 0o700 });
    // Moving a directory between parents requires its owner-write bit on some
    // filesystems. Only this new root is opened for the rename; all child bytes
    // remain frozen and the root is closed again before the completion receipt.
    const frozenRootMode = lstatSync(prepared).mode & 0o777;
    chmodSync(prepared, frozenRootMode | 0o200);
    renameSync(prepared, candidate);
    chmodSync(candidate, frozenRootMode);
    writeFileSync(join(final, 'source-manifest.json'), manifestBytes, { flag: 'wx', mode: 0o400 });
    writeFileSync(join(final, 'relocation.json'), JSON.stringify(receipt), { flag: 'wx', mode: 0o400 });
    unlinkSync(join(stage, 'source-manifest.json'));
    rmdirSync(stage); stage = null;
    return receipt;
  } catch (error) {
    if (stage && present(stage)) {
      try { writeFileSync(join(stage, 'refusal.json'), JSON.stringify({ prepared: false, placed: false,
        reason: error.message, source, stage, destination: final }), { flag: 'wx', mode: 0o400 }); } catch {}
    }
    throw refuse(error.message + (stage ? ' The unplaced staging directory is retained at ' + stage + '.' : ''));
  } finally {
    if (lockFd !== undefined) {
      closeSync(lockFd);
      unlinkSync(lock);
    }
  }
}

export function selfChecks(kept, target) {
  const folder = mkdtempSync(join(realFolder(kept), 'workshop-relocation-self-check-'));
  // The native kept folder already contains the protected-layout marker. Fake
  // account fixtures must live beneath the separately granted ordinary target,
  // after main has validated the real input, entry and destination layout.
  const fixtures = mkdtempSync(join(realFolder(target), '.workshop-relocation-fixtures-'));
  const env = { ...process.env, TMPDIR: fixtures }; delete env.NODE_TEST_CONTEXT;
  const done = spawnSync(process.execPath, ['--test', '--test-reporter=tap', join(HERE, 'test', 'prepare-workshop-source-relocation.test.mjs')], {
    cwd: HERE, env, timeout: 180000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
  });
  // The fixture suite removes its own children. Remove only an empty directory;
  // an interrupted suite's remaining evidence is kept without recursive deletion.
  let fixturesRemoved = false;
  try { rmdirSync(fixtures); fixturesRemoved = true; } catch {}
  const log = (done.stdout || '') + (done.stderr || '');
  const at = join(folder, 'self-checks.log'); writeFileSync(at, log, { flag: 'wx' });
  const cases = Number(log.match(/^# tests (\d+)$/mu)?.[1]), passed = Number(log.match(/^# pass (\d+)$/mu)?.[1]);
  if (done.error || done.status !== 0 || cases < 10 || passed !== cases || !/^# fail 0$/mu.test(log)) {
    throw refuse('The fixed relocation self-tests did not pass; their log is ' + at + '.');
  }
  return { cases, passed, exit_code: 0, log: at, log_sha256: digest(log), fixture_parent: target, fixtures_removed: fixturesRemoved };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [targetFolder, keptFolder] = process.argv.slice(2);
    const input = JSON.parse(readFileSync(0, 'utf8'));
    const policy = JSON.parse(readFileSync(join(HERE, 'relocation-policy.json'), 'utf8'));
    const folders = inputFolders(input, { targetFolder }, checkedPolicy(policy));
    bindEntry(folders.sourceFolder, folders.entryFolder, input.expected_entry_sha256, policy);
    layoutOf(folders.sourceFolder, folders.entryFolder, folders.targetFolder);
    const preparerChecks = selfChecks(keptFolder, folders.targetFolder);
    console.log(JSON.stringify(prepareRelocation(input, { targetFolder, keptFolder, policy, preparerChecks })));
  } catch (error) {
    console.log(JSON.stringify({ prepared: false, placed: false, error: error.message }));
    process.exitCode = 1;
  }
}
