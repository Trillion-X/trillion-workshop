// Finalize only the same retained candidate after the existing test owner succeeds.
// This tool keeps narrow read/change/Git support. It never runs tests, clones,
// fetches, patches, commits, changes the current source or places any source.
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHA, SHA256, TESTS, HELPER_CASES, STEPS_FILE, CHECKER_STEP, digest, refuse, present, realFolder,
  checkedPolicy, bindEntry, layoutOf, candidatePaths, checkOutputFolder, readState,
  unchangedState, stateProof, readPrepared, packageProof, regularText, requirePassingTap } from './adoption-state.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

function foldersFor(input, targetFolder, policy) {
  const allowed = ['computer', 'expected_entry_sha256', 'expected_checker_commit',
    'expected_checker_receipt_sha256', 'expected_checker_log_sha256', 'expected_candidate_commit', 'expected_preparation_sha256'];
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !allowed.includes(key))
      || input.expected_entry_sha256 !== policy.entry_sha256 || !SHA.test(input.expected_checker_commit ?? '')
      || !SHA256.test(input.expected_checker_receipt_sha256 ?? '') || !SHA256.test(input.expected_checker_log_sha256 ?? '')
      || !SHA.test(input.expected_candidate_commit ?? '') || !SHA256.test(input.expected_preparation_sha256 ?? '')) {
    throw refuse('Finalization requires the fixed entry and exact parent-observed preparation and checker identities.');
  }
  const computer = input.computer;
  if (!computer || Object.keys(computer).sort().join('|') !== 'change-a-folder|read-a-folder'
      || !Array.isArray(computer['read-a-folder']) || computer['read-a-folder'].length !== 3) {
    throw refuse('Finalization requires exactly three read targets and one isolated writable target.');
  }
  for (const grant of [...computer['read-a-folder'], computer['change-a-folder']]) {
    if (!grant || Object.keys(grant).join(',') !== 'folder') throw refuse('A finalizer folder grant has an unexpected shape.');
  }
  const [source, entries, out] = computer['read-a-folder'].map(grant => realFolder(grant.folder));
  const target = realFolder(targetFolder);
  if (computer['change-a-folder'].folder !== target) throw refuse('The writable input differs from the native admitted target.');
  bindEntry(source, entries, policy.entry_sha256, policy);
  const layout = layoutOf(source, entries, target, policy);
  checkOutputFolder(out, layout.home, input.expected_checker_commit, policy);
  return { source, entries, target, out };
}

export function checkedEvidence(input, folders, state, policy, packaged = HERE) {
  const prepared = readPrepared(state, policy, packaged);
  if (state.details.commit !== input.expected_candidate_commit || prepared.sha256 !== input.expected_preparation_sha256) {
    throw refuse('The candidate or staged receipt differs from the parent-observed preparation.');
  }
  const receiptAt = join(folders.out, 'inspection-check-receipt.json'), tapAt = join(folders.out, 'inspection-check.tap');
  const receiptText = regularText(receiptAt), tap = regularText(tapAt);
  if (digest(receiptText) !== input.expected_checker_receipt_sha256 || digest(tap) !== input.expected_checker_log_sha256) {
    throw refuse('The actual checker receipt or TAP differs from the exact bytes observed by the parent.');
  }
  const receipt = JSON.parse(receiptText), counts = requirePassingTap(tap, policy.regression_cases, 'actual checker TAP');
  if (receipt.checked !== true || receipt.prepared !== false || receipt.placed !== false
      || receipt.checker_commit !== input.expected_checker_commit || receipt.steps_file !== STEPS_FILE
      || receipt.preparation_receipt !== candidatePaths(folders.target, policy).draft
      || receipt.preparation_sha256 !== input.expected_preparation_sha256
      || receipt.checker_step !== CHECKER_STEP || receipt.output !== folders.out
      || receipt.tap !== tapAt || receipt.tap_sha256 !== digest(tap)
      || receipt.cases !== counts.cases || receipt.passed !== counts.passed || receipt.failed !== 0
      || receipt.skipped !== 0 || receipt.cancelled !== 0 || receipt.todo !== 0 || receipt.test_exit_code !== 0
      || receipt.source_and_candidate_unchanged !== true || receipt.original_source_unchanged !== true || receipt.candidate_unchanged !== true
      || JSON.stringify(receipt.test_files) !== JSON.stringify(TESTS)
      || JSON.stringify(receipt.checker_package_files) !== JSON.stringify(packageProof(packaged))) {
    throw refuse('The actual checker result does not bind this exact reviewed package and focused successful invocation.');
  }
  const proof = { ...stateProof(state, policy), candidate: candidatePaths(folders.target, policy).retained };
  for (const [key, expected] of Object.entries(proof)) if (JSON.stringify(receipt[key]) !== JSON.stringify(expected)) {
    throw refuse('The actual checker receipt no longer matches the candidate/source proof at ' + key + '.');
  }
  if (!receipt.interpreter || typeof receipt.interpreter.executable !== 'string' || !receipt.interpreter.executable.startsWith('/')
      || !/^v(?:2[2-9]|[3-9][0-9])\./.test(receipt.interpreter.version ?? '') || !SHA256.test(receipt.interpreter.sha256 ?? '')) {
    throw refuse('The checker did not record its actual supported interpreter identity.');
  }
  const manifestAt = join(folders.out, 'inspection-inventories.json'), manifest = regularText(manifestAt);
  if (receipt.manifest !== manifestAt || digest(manifest) !== receipt.manifest_sha256 || manifest !== state.manifest) {
    throw refuse('The actual checker inventory file differs from the current full source/candidate inventory.');
  }
  const helperAt = join(folders.out, 'inspection-helper-self-tests.log'), helperLog = regularText(helperAt);
  const helperCounts = requirePassingTap(helperLog, HELPER_CASES, 'actual inspection-helper tests');
  if (receipt.helper_checks?.log !== helperAt || receipt.helper_checks.log_sha256 !== digest(helperLog)
      || receipt.helper_checks.exit_code !== 0 || receipt.helper_checks.cases !== helperCounts.cases
      || receipt.helper_checks.passed !== helperCounts.passed) throw refuse('The actual inspection-helper self-test evidence differs.');
  return { receipt, receiptText, tap, manifest, helperLog, prepared };
}

function freeze(folder) {
  for (const name of readdirSync(folder)) {
    const at = join(folder, name), stat = lstatSync(at);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) freeze(at);
    else chmodSync(at, stat.mode & ~0o222);
  }
  chmodSync(folder, lstatSync(folder).mode & ~0o222);
}

/** Fixture entry point; native input carries only observed identity pins and grants. */
export function finalizeCandidate(input, { targetFolder, policy, packaged = HERE }) {
  checkedPolicy(policy);
  const folders = foldersFor(input, targetFolder, policy), places = candidatePaths(folders.target, policy);
  const stateAt = candidate => readState({ ...folders, candidate }, policy);
  const readVerified = candidate => {
    const state = stateAt(candidate), evidence = checkedEvidence(input, folders, state, policy, packaged);
    return { state, evidence };
  };
  const verifyCompleted = () => {
    realFolder(places.final);
    const complete = JSON.parse(regularText(join(places.final, 'preparation.json')));
    if (complete.prepared !== true || complete.placed !== false || complete.source !== places.published
        || complete.commit !== input.expected_candidate_commit || complete.parent !== policy.commit
        || complete.correction_sha256 !== digest(JSON.stringify(policy))
        || complete.expected_kept_entry_sha256 !== policy.entry_sha256
        || complete.preparation_sha256 !== input.expected_preparation_sha256
        || complete.checker_commit !== input.expected_checker_commit
        || complete.checker_receipt_sha256 !== input.expected_checker_receipt_sha256
        || complete.checker_log_sha256 !== input.expected_checker_log_sha256) {
      throw refuse('The existing final directory belongs to a different completion and will not be overwritten.');
    }
    const { state, evidence } = readVerified(places.published);
    if (complete.tree !== state.details.tree || complete.manifest_sha256 !== state.manifest_sha256
        || complete.source_files !== state.details.tracked.size || complete.source_git_state_sha256 !== state.original_source_git_sha256
        || JSON.stringify(complete.changed_paths) !== JSON.stringify(state.details.changed)
        || regularText(join(places.final, 'source-manifest.json')) !== evidence.manifest
        || regularText(join(places.final, 'checker-receipt.json')) !== evidence.receiptText
        || regularText(join(places.final, 'inspection-source-regressions.log')) !== evidence.tap
        || regularText(join(places.final, 'inspection-helper-self-tests.log')) !== evidence.helperLog) {
      throw refuse('The existing completed source or its exact checker evidence changed.');
    }
    return { ...complete, existing_destination_verified: true };
  };
  if (present(places.final)) return verifyCompleted();
  const lock = join(folders.target, '.inspection-finalization-' + input.expected_candidate_commit + '.lock');
  let lockFd;
  try {
    lockFd = openSync(lock, 'wx', 0o600);
    writeFileSync(lockFd, JSON.stringify({ candidate: input.expected_candidate_commit, checker_receipt_sha256: input.expected_checker_receipt_sha256 }));
    if (present(places.final)) return verifyCompleted();
    const { state: before, evidence } = readVerified(places.retained);
    freeze(places.retained);
    const after = stateAt(places.retained); unchangedState(before, after);
    // Re-read actual checker bytes after the final inventory so an intervening
    // replacement of a receipt/log does not authorize publication.
    checkedEvidence(input, folders, after, policy, packaged);
    const final = { prepared: true, placed: false, source: places.published, original_source: folders.source,
      commit: after.details.commit, parent: policy.commit, tree: after.details.tree,
      changed_paths: after.details.changed, source_files_before: policy.source_files, source_files: after.details.tracked.size,
      correction: policy.id, correction_sha256: digest(JSON.stringify(policy)), reviewed_commit: policy.reviewed_commit,
      expected_kept_entry_sha256: policy.entry_sha256, expected_kept_entry: after.entry,
      guarded_corrections: after.details.preserved, runtime_roots: after.runtime_roots,
      page_owner_receipt_sha256: after.page_owner_receipt_sha256,
      before_inventory_sha256: after.before_inventory_sha256, inventory_sha256: after.candidate_inventory_sha256,
      source_git_state_sha256: after.original_source_git_sha256, candidate_git_state_sha256: after.candidate_git_sha256,
      preparation_receipt: places.draft, preparation_sha256: input.expected_preparation_sha256,
      checker_commit: input.expected_checker_commit, checker_step: CHECKER_STEP,
      checker_receipt_sha256: input.expected_checker_receipt_sha256, checker_log_sha256: input.expected_checker_log_sha256,
      checker_output: folders.out, checker_receipt: join(places.final, 'checker-receipt.json'),
      checks: { exit_code: 0, tests: TESTS, cases: policy.regression_cases, passed: policy.regression_cases, failed: 0, skipped: 0, cancelled: 0, todo: 0,
        log: join(places.final, 'inspection-source-regressions.log'), log_sha256: digest(evidence.tap), interpreter: evidence.receipt.interpreter },
      preparer_checks: { ...evidence.receipt.helper_checks, log: join(places.final, 'inspection-helper-self-tests.log') },
      manifest: join(places.final, 'source-manifest.json'), manifest_sha256: after.manifest_sha256,
      original_source_unchanged: true, checked_candidate_unchanged: true, git_self_contained: true, no_shared_hardlinks: true,
      runtime_verification: 'All copied runtime bytes and valid link targets remain identical; external linked contents remain with their existing owner.',
      acceptance_boundary: 'The parent verified the authenticated outer native checker result. This narrow finalizer independently verified its exact observed receipt/TAP bytes and current full source/candidate state.' };
    // Exclusive mkdir provides no-overwrite publication. The staged receipt
    // and its manifest remain in their original directory.
    mkdirSync(places.final, { mode: 0o700 });
    const frozenMode = lstatSync(places.retained).mode & 0o777;
    chmodSync(places.retained, frozenMode | 0o200);
    renameSync(places.retained, places.published); chmodSync(places.published, frozenMode);
    writeFileSync(join(places.final, 'source-manifest.json'), evidence.manifest, { flag: 'wx', mode: 0o400 });
    writeFileSync(join(places.final, 'checker-receipt.json'), evidence.receiptText, { flag: 'wx', mode: 0o400 });
    writeFileSync(join(places.final, 'inspection-source-regressions.log'), evidence.tap, { flag: 'wx', mode: 0o400 });
    writeFileSync(join(places.final, 'inspection-helper-self-tests.log'), evidence.helperLog, { flag: 'wx', mode: 0o400 });
    writeFileSync(join(places.final, 'preparation.json'), JSON.stringify(final, null, 2) + '\n', { flag: 'wx', mode: 0o400 });
    return final;
  } finally {
    if (lockFd !== undefined) { closeSync(lockFd); unlinkSync(lock); }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [targetFolder, ...extra] = process.argv.slice(2);
    if (!targetFolder || extra.length) throw refuse('The finalizer accepts only its actual native writable target.');
    const bytes = readFileSync(0);
    if (bytes.length > 16384) throw refuse('The finalizer input exceeds its fixed bound.');
    const input = JSON.parse(bytes.toString('utf8'));
    const policy = checkedPolicy(JSON.parse(readFileSync(join(HERE, 'inspection-correction.json'), 'utf8')));
    console.log(JSON.stringify(finalizeCandidate(input, { targetFolder, policy })));
  } catch (error) {
    console.log(JSON.stringify({ prepared: false, placed: false, error: error.message })); process.exitCode = 1;
  }
}
