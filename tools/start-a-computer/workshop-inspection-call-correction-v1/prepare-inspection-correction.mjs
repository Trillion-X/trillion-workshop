// Prepare one exact inspection correction with narrow folder and Git authority.
// This stage does not run tests or mark the candidate ready. The separate existing
// checker supplies test authority; the narrow finalizer verifies its evidence.
import { chmodSync, closeSync, copyFileSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXED_PATHS, digest, refuse, present, realFolder, checkedPolicy, bindEntry, layoutOf,
  trackedAt, gitState, declaredRuntime, inventory, guardBefore, sameInventory, destinationGit,
  checkNoHardlinks, candidatePaths, readState, readPrepared, packageProof, stateProof, gitRead } from './adoption-state.mjs';
const HERE = dirname(fileURLToPath(import.meta.url));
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

/** Real-Git fixture seam; native input cannot replace the packaged policy. */
export function prepareCorrection(input, { targetFolder, policy, packaged = HERE }) {
  checkedPolicy(policy);
  const { sourceFolder: source, entryFolder: entries, targetFolder: target } = inputFolders(input, { targetFolder }, policy);
  bindEntry(source, entries, input.expected_entry_sha256, policy);
  const layout = layoutOf(source, entries, target, policy), places = candidatePaths(target, policy);
  const tracked = trackedAt(source, policy), beforeGit = gitState(source);
  const runtime = declaredRuntime(source, tracked, policy);
  const before = inventory(source, tracked, runtime.roots, layout.protectedRoots);
  guardBefore(before, tracked, policy);
  const sourceStillUnchanged = () => {
    bindEntry(source, entries, policy.entry_sha256, policy); trackedAt(source, policy);
    if (gitState(source) !== beforeGit) throw refuse('The original Git owner changed during preparation.');
    sameInventory(before, inventory(source, tracked, runtime.roots, layout.protectedRoots));
  };
  const existing = () => {
    realFolder(places.stage);
    const candidate = present(places.published) ? places.published : places.retained;
    const state = readState({ source, entries, target, candidate }, policy);
    const saved = readPrepared(state, policy, packaged);
    sourceStillUnchanged();
    return { ...saved.receipt, preparation_receipt: places.draft, preparation_sha256: saved.sha256,
      existing_candidate_verified: true };
  };
  // Only a complete, independently revalidated staged receipt can be reused.
  // A stale lock never hides that result; a partial stage is never overwritten.
  if (present(places.stage)) return existing();
  const lock = join(target, '.inspection-preparation-' + policy.reviewed_commit + '.lock');
  let lockFd, madeStage = false;
  try {
    lockFd = openSync(lock, 'wx', 0o600);
    writeFileSync(lockFd, JSON.stringify({ parent: policy.commit, policy_sha256: digest(JSON.stringify(policy)) }));
    if (present(places.stage)) return existing();
    if (present(places.final)) throw refuse('A final destination without its staged receipt cannot be replaced.');
    mkdirSync(places.stage, { mode: 0o700 }); madeStage = true;
    const candidate = places.retained;
    gitRead(places.stage, ['clone', '--local', '--no-hardlinks', '--no-checkout', '--dissociate', '--', source, candidate]);
    gitRead(candidate, ['remote', 'remove', 'origin']);
    gitRead(candidate, ['checkout', '--detach', policy.commit]);
    copyRuntime(source, candidate, before, tracked);
    if (runtime.pageReceipt) writeFileSync(join(candidate, '.git', 'workshop-pages.json'), runtime.pageReceipt, { flag: 'wx' });
    destinationGit(candidate, policy);
    sameInventory(before, inventory(candidate, trackedAt(candidate, policy), runtime.roots, layout.protectedRoots));
    checkNoHardlinks(source, candidate, before);
    for (const file of policy.files) writeCorrection(candidate, file);
    gitRead(candidate, ['add', '--', ...FIXED_PATHS]);
    gitRead(candidate, ['-c', 'user.name=Trillion source preparation', '-c', 'user.email=source-preparation@trillion.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '-m', 'Prepare reviewed inspection named-call correction']);
    const state = readState({ source, entries, target, candidate }, policy);
    sourceStillUnchanged();
    const receipt = { staged: true, prepared: false, placed: false,
      ...stateProof(state, policy), helper_package_files: packageProof(packaged),
      manifest: places.draftManifest, original_source_unchanged: true, git_self_contained: true, no_shared_hardlinks: true,
      acceptance_boundary: 'This is a staged candidate only. Actual fixed-checker evidence and narrow finalization are still required before placement.' };
    writeFileSync(places.draftManifest, state.manifest, { flag: 'wx', mode: 0o400 });
    // Readiness is not asserted here. The complete staged receipt is written last.
    writeFileSync(places.draft, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o400 });
    return { ...receipt, preparation_receipt: places.draft, preparation_sha256: digest(readFileSync(places.draft)) };
  } catch (error) {
    if (madeStage) {
      try { writeFileSync(join(places.stage, 'refusal.json'), JSON.stringify({ staged: false, prepared: false, placed: false,
        reason: error.message, source, stage: places.stage }), { flag: 'wx', mode: 0o400 }); } catch {}
    }
    throw error;
  } finally {
    if (lockFd !== undefined) { closeSync(lockFd); unlinkSync(lock); }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [targetFolder, ...extra] = process.argv.slice(2);
    if (!targetFolder || extra.length) throw refuse('The preparer accepts only its actual native writable target.');
    const bytes = readFileSync(0);
    if (bytes.length > 16384) throw refuse('The fixed preparation input exceeds its bound.');
    const policy = checkedPolicy(JSON.parse(readFileSync(join(HERE, 'inspection-correction.json'), 'utf8')));
    console.log(JSON.stringify(prepareCorrection(JSON.parse(bytes.toString('utf8')), { targetFolder, policy })));
  } catch (error) {
    console.log(JSON.stringify({ staged: false, prepared: false, placed: false, error: error.message })); process.exitCode = 1;
  }
}
