import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, chownSync, cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { hash, correctedDefinition, correctedInputSchema, applyCorrection } from '../do-work/correct-checks-read-bindings.mjs';
import { admittedSource, checkedRequest, readReviewedPayload, requestInSource, reviewedPartHashes, REVIEWED_CLAIM_GUARD, runCorrection } from '../do-work/correct-a-stored-step-on-this-computer.mjs';

const source = { commit: 'a'.repeat(40), files: [] };
// A test row witness only; native PostgreSQL tests separately use md5(to_jsonb(actual_row)::text).
const fixtureRowHash = row => createHash('md5').update(JSON.stringify(row)).digest('hex');
function graphFixture(options = {}) {
  const first = { id: 'first', kind: 'return', config: { value: 'first' } };
  const last = { id: 'last', kind: 'return', config: { value: 'last' } };
  const added = { id: 'added', kind: 'return', config: { value: 'reviewed new step' } };
  const beforeEdge = { from: 'first', to: 'last', kind: 'always' };
  const raw = { recipe: 'workflow:fixture', source_key: 'fixture_correction', why: 'Exercise real existing graph operations.', steps: [
    { step: 'added', added_step: added, corrected_step_sha256: hash(added) },
    { edges_changed: [{ before: beforeEdge }, { after: { from: 'first', to: 'added', kind: 'always' } }, { after: { from: 'added', to: 'last', kind: 'always' } }] },
  ] };
  let row = { recipe: raw.recipe, definition: { steps: [first, last], edges: [beforeEdge] }, input_schema: { type: 'object' }, source: { prior: 'preserved' }, source_is_sql_null: false, read_kept_at: '2026-12-12 20:00:00.123456+00' };
  const rule = { ...raw, name: 'fixture' };
  if (options.alreadyCurrent) row.definition = correctedDefinition(row.definition, rule).definition;
  const request = { database: 'fixture', by: 'ai:actual', task_id: 'record:calendar-task:original', taken_at: '2026-12-12T20:00:00Z', claim_key: 'actual-current-claim', correction_name: rule.name,
    rule_sha256: hash(raw), part_hashes: reviewedPartHashes(rule), reviewed_head: { original_row_md5: fixtureRowHash(row), corrected_definition_sha256: hash(correctedDefinition(row.definition, rule).definition) } };
  const calls = []; let writes = 0;
  const ask = transaction => {
    calls.push(structuredClone(transaction));
    if (transaction.sql) {
      assert.equal(writes, 1);
      if (options.readbackLost) throw new Error('readback unavailable');
      return { result: { rows: [structuredClone(row)] } };
    }
    assert.equal(transaction.then, 'commit');
    const [guard, owner] = transaction.statements;
    const changing = /^update public.workflow_recipes/.test(owner.sql);
    assert.equal(guard.sql, REVIEWED_CLAIM_GUARD);
    assert.equal(guard.params.length, 6);
    if (options.changeBeforeWrite && changing) row.definition.steps[1].config.value = 'newer unrelated work';
    if (options.changeMetadataBeforeWrite && changing) row.read_kept_at = '2026-12-12 20:00:00.123457+00';
    if (guard.params[5] !== fixtureRowHash(row) || options.noClaim || (options.loseClaim && changing)) return { error: 'guard refused', result: { statements: [{ statement: 0, error: 'division by zero' }] } };
    let rows;
    if (changing) {
      const [definition, nextSource, recipe, previous, previousSource, schema, previousSchema, token] = owner.params;
      assert.equal(token, row.read_kept_at);
      assert.equal(previous, JSON.stringify(row.definition)); assert.equal(previousSchema, JSON.stringify(row.input_schema)); assert.equal(previousSource, JSON.stringify(row.source));
      row = { ...row, definition: JSON.parse(definition), source: JSON.parse(nextSource), input_schema: schema === null ? row.input_schema : JSON.parse(schema) };
      writes++; rows = [{ recipe }];
      if (options.unknownWrite) throw Object.assign(new Error('reply lost after write'), { code: 'reader_outcome_unknown' });
    } else rows = [structuredClone(row)];
    return { result: { statements: [{ statement: 0, rows: [{ verified_claim: 1 }] }, { statement: 1, rows }] } };
  };
  return { request, raw, rule, ask, calls, writes: () => writes, current: () => structuredClone(row), deps: { source, ask, loadRule: () => rule } };
}

test('the existing owner admits added steps and edge-only parts without a fabricated original hash or step id', async () => {
  const f = graphFixture(); const before = f.current();
  assert.equal(f.rule.steps[0].original_step_sha256, undefined);
  assert.equal(f.rule.steps[1].step, undefined);
  const inspected = await runCorrection('inspect', f.request, f.deps);
  assert.equal(inspected.read_only, true); assert.equal(inspected.planned_definition_sha256, f.request.reviewed_head.corrected_definition_sha256); assert.equal(f.writes(), 0);
  const result = await runCorrection('apply', f.request, f.deps);
  assert.equal(result.outcome, 'verified_committed'); assert.equal(result.after_definition_sha256, inspected.planned_definition_sha256); assert.equal(f.writes(), 1);
  assert.deepEqual(f.current().definition.steps.slice(0, 2), before.definition.steps); assert.equal(f.current().source.prior, 'preserved');
  assert.deepEqual(f.current().input_schema, before.input_schema);
});

test('the complete ordered part witness and whole rule identity both fail closed before SQL', async () => {
  for (const change of [r => r.part_hashes.reverse(), r => r.part_hashes.pop(), r => r.part_hashes.push('b'.repeat(64)), r => r.part_hashes[0] = 'b'.repeat(64), r => r.rule_sha256 = 'b'.repeat(64)]) {
    const f = graphFixture(); const request = structuredClone(f.request); change(request);
    await assert.rejects(runCorrection('inspect', request, f.deps), /reviewed_parts_differ|reviewed_rule_differs/);
    assert.equal(f.calls.length, 0);
  }
  const f = graphFixture();
  assert.throws(() => checkedRequest({ ...f.request, step_hashes: [{ step: 'made-up', original: 'a'.repeat(64), corrected: 'b'.repeat(64) }] }), /one_reviewed_part_witness/);
  const missingHead = structuredClone(f.request); delete missingHead.reviewed_head;
  assert.throws(() => checkedRequest(missingHead), /exact_reviewed_recipe_head/);
});

test('a changed whole row or lost actual claim refuses before the owner write and preserves the later data', async () => {
  for (const options of [{ changeBeforeWrite: true }, { changeMetadataBeforeWrite: true }, { noClaim: true }, { loseClaim: true }]) {
    const f = graphFixture(options); const result = await runCorrection('apply', f.request, f.deps);
    assert.equal(result.outcome, 'refused_before_write'); assert.equal(f.writes(), 0);
    assert.equal(f.current().definition.steps.length, 2);
    if (options.changeBeforeWrite) assert.equal(f.current().definition.steps[1].config.value, 'newer unrelated work');
    if (options.changeMetadataBeforeWrite) assert.equal(f.current().read_kept_at, '2026-12-12 20:00:00.123457+00');
  }
});

test('a different complete candidate cannot be inspected as reviewed or sent to the writer', async () => {
  for (const mode of ['inspect', 'apply']) {
    const f = graphFixture(); f.request.reviewed_head.corrected_definition_sha256 = 'b'.repeat(64);
    if (mode === 'inspect') await assert.rejects(runCorrection(mode, f.request, f.deps), /reviewed_candidate_differs/);
    else { const result = await runCorrection(mode, f.request, f.deps); assert.equal(result.outcome, 'refused_before_write'); assert.equal(result.mutation_attempted, false); }
    assert.equal(f.writes(), 0); assert.equal(f.calls.length, 1);
  }
});

test('an already-current rule cannot bypass the exact complete candidate check in inspect or direct public apply', async () => {
  for (const mode of ['inspect', 'apply']) {
    const f = graphFixture({ alreadyCurrent: true });
    f.request.reviewed_head.corrected_definition_sha256 = 'b'.repeat(64);
    if (mode === 'inspect') await assert.rejects(runCorrection(mode, f.request, f.deps), /reviewed_candidate_differs/);
    else {
      const result = await runCorrection(mode, f.request, f.deps);
      assert.equal(result.confirmed, false); assert.equal(result.outcome, 'refused_before_write');
      assert.equal(result.mutation_attempted, false); assert.match(result.error, /reviewed_candidate_differs/);
    }
    assert.equal(f.writes(), 0); assert.equal(f.calls.length, 1);
  }
  const f = graphFixture({ alreadyCurrent: true });
  const result = await runCorrection('apply', f.request, f.deps);
  assert.equal(result.confirmed, true); assert.equal(result.outcome, 'verified_already_current');
  assert.equal(result.after_definition_sha256, f.request.reviewed_head.corrected_definition_sha256);
  assert.equal(f.writes(), 0);
});

test('a committed effect with missing readback remains distinct from an unknown write', async () => {
  const missing = graphFixture({ readbackLost: true }); const first = await runCorrection('apply', missing.request, missing.deps);
  assert.equal(first.outcome, 'committed_readback_failed'); assert.equal(first.confirmed, false); assert.equal(missing.writes(), 1);
  const unknown = graphFixture({ unknownWrite: true }); const second = await runCorrection('apply', unknown.request, unknown.deps);
  assert.equal(second.outcome, 'outcome_unknown'); assert.equal(second.confirmed, false); assert.equal(unknown.writes(), 1);
});

test('schema-only, removed-step, added-use and parent constraints use the same exact owner parts', async () => {
  const base = { steps: [{ id: 'old', kind: 'return', config: { value: 'old' } }], edges: [] };
  const used = { id: 'workflow:child', steps: [{ id: 'answer', kind: 'return', config: { value: 'done' } }], edges: [] };
  const cases = [
    { steps: [{ step: 'old', removed_step: true, original_step_sha256: hash(base.steps[0]) }] },
    { steps: [{ use: used.id, added_use: used, corrected_use_sha256: hash(used) }] },
    { steps: [{ starts_only_inside: ['workflow:parent'] }] },
    { steps: [], input_schema: { original_sha256: hash({ type: 'object' }), corrected_sha256: hash({ type: 'object', description: 'reviewed' }), changes: [{ path: ['description'], value_after: 'reviewed' }] } },
  ];
  for (const body of cases) {
    const raw = { recipe: 'workflow:fixture', source_key: 'fixture', why: 'Existing documented part.', ...body };
    const rule = { ...raw, name: 'fixture' };
    const f = graphFixture();
    const request = { ...f.request, rule_sha256: hash(raw), part_hashes: reviewedPartHashes(rule), reviewed_head: { original_row_md5: 'a'.repeat(32), corrected_definition_sha256: hash(correctedDefinition(base, rule).definition) } };
    assert.ok(request.part_hashes.length);
    let called = 0;
    const inspected = await runCorrection('inspect', request, { source, loadRule: () => rule, ask: query => {
      called++; assert.equal(query.statements[0].sql, REVIEWED_CLAIM_GUARD);
      return { result: { statements: [{ rows: [{ verified_claim: 1 }] }, { rows: [{ recipe: raw.recipe, definition: base, input_schema: { type: 'object' }, source: null, source_is_sql_null: true }] }] } };
    } });
    assert.equal(inspected.planned_definition_sha256, request.reviewed_head.corrected_definition_sha256); assert.equal(called, 1);
    assert.equal(inspected.planned_input_schema_sha256, hash(correctedInputSchema({ type: 'object' }, rule).input_schema));
  }
});

function privateFixture() {
  const top = mkdtempSync(join(tmpdir(), 'reviewed-correction-'));
  const root = join(top, 'checkout'); mkdirSync(root);
  const f = graphFixture(); const payload = { request: f.request, correction: f.raw };
  const requestRelative = 'tools/workflows/checks/requests/fixture.request.json';
  const privatePath = join(top, 'private.json'); const requestPath = join(root, requestRelative);
  mkdirSync(dirname(requestPath), { recursive: true });
  const git = args => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  git(['init', '-q']);
  const commit = () => {
    git(['add', '--', requestRelative]);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'Keep exact request fixture']);
    return git(['rev-parse', 'HEAD']);
  };
  const setReference = given => { writeFileSync(requestPath, JSON.stringify(given)); return commit(); };
  const keep = data => { const bytes = Buffer.from(JSON.stringify(data)); writeFileSync(privatePath, bytes, { mode: 0o600 }); setReference({ private_input: { path: privatePath, identity: makeHashCodeHexFromBytes(bytes) } }); };
  const admit = () => requestInSource(root, requestRelative, git(['rev-parse', 'HEAD']));
  const read = async () => readReviewedPayload(admit(), root);
  keep(payload);
  return { ...f, top, root, privatePath, requestPath, requestRelative, payload, keep, setReference, commit, admit, read, git, cleanup: () => rmSync(top, { recursive: true, force: true }) };
}

test('direct private apply refuses before SQL and inspection reports no raw claim material', async () => {
  const f = privateFixture();
  try {
    const loaded = await f.read();
    const deps = { ...f.deps, source: { ...source, private_input: loaded.private_input }, loadRule: loaded.loadRule };
    await assert.rejects(runCorrection('apply', loaded.request, deps), /private_apply_requires_existing_guarded_adoption_owner/);
    assert.equal(f.calls.length, 0); assert.equal(f.writes(), 0);
    const result = await runCorrection('inspect', loaded.request, deps);
    assert.equal(result.source.private_input.identity, loaded.private_input.identity);
    assert.equal(Object.hasOwn(result, 'claim_key'), false);
    assert.equal(JSON.stringify(result).includes(f.request.claim_key), false);
    assert.equal(f.writes(), 0);
  } finally { f.cleanup(); }
});

test('an invalid private source identity is refused before any read or write', async () => {
  const f = graphFixture();
  for (const source_identity of [null, '', '1f:not-a-hash', '12:' + 'a'.repeat(64), 'a'.repeat(64)]) {
    await assert.rejects(applyCorrection({ database: f.request.database, by: f.request.by, rule: f.rule, source_identity }, { sqlRows: () => { throw new Error('SQL must not run'); } }), /verified_correction_source_identity_required/);
  }
  for (const identity of [undefined, null, 'not-an-identity']) {
    await assert.rejects(runCorrection('apply', f.request, { ...f.deps, source: { ...source, private_input: { identity } } }), /verified_private_correction_required/);
  }
  assert.equal(f.calls.length, 0);
});

test('a committed private reference verifies complete bytes, exact rule and original head before admission', async () => {
  const f = privateFixture();
  try {
    const loaded = await f.read();
    assert.deepEqual(loaded.request, f.request); assert.deepEqual(loaded.loadRule('fixture'), f.rule);
    assert.equal(loaded.private_input.identity, makeHashCodeHexFromBytes(readFileSync(f.privatePath)));
    assert.equal(loaded.private_input.bytes, readFileSync(f.privatePath).length);
    const calls = [];
    const git = (_program, args) => { calls.push(args); return args.includes('HEAD') ? source.commit : args.includes('status') ? '' : 'b'.repeat(40); };
    const admitted = admittedSource(f.root, 'tools/workflows/checks/requests/private.request.json', 'fixture', source.commit, git, loaded.private_input);
    assert.deepEqual(admitted.private_input, loaded.private_input);
    const listed = calls.find(args => args.includes('ls-files'));
    assert.equal(listed.includes('tools/workflows/corrections/fixture.json'), false);
    assert.equal(listed.includes('tools/content-identity/read-data/identity.mjs'), true);
    assert.equal(listed.includes('package-lock.json'), true);
    assert.throws(() => loaded.loadRule('another'), /reviewed_rule_differs/);
  } finally { f.cleanup(); }
});

test('altered private bytes, unreviewed payload fields, invalid UTF-8 and unbound heads are refused', async () => {
  const f = privateFixture();
  try {
    writeFileSync(f.privatePath, readFileSync(f.privatePath, 'utf8') + ' ');
    await assert.rejects(() => f.read(), /private_correction_identity_differs/);
    for (const mutate of [p => p.sql_reader = ['arbitrary'], p => p.correction.why = 'unreviewed', p => delete p.request.reviewed_head, p => p.request.program = 'arbitrary', p => p.correction.name = 'another']) {
      const payload = structuredClone(f.payload); mutate(payload); f.keep(payload);
      await assert.rejects(() => f.read(), /private_correction_payload_required|reviewed_rule_differs|exact_reviewed_recipe_head_required|Only the reviewed/);
    }
    const invalid = Buffer.from([0xff]); writeFileSync(f.privatePath, invalid); f.setReference({ private_input: { path: f.privatePath, identity: makeHashCodeHexFromBytes(invalid) } });
    await assert.rejects(() => f.read(), /encoded data was not valid/);
  } finally { f.cleanup(); }
});

test('private data cannot be inside the public checkout, oversized, absent or named by an unbound reference', async () => {
  const f = privateFixture();
  try {
    const inside = join(f.root, 'private.json'); writeFileSync(inside, readFileSync(f.privatePath));
    const link = join(f.top, 'link.json'); symlinkSync(inside, link);
    for (const path of [inside, link]) {
      f.setReference({ private_input: { path, identity: makeHashCodeHexFromBytes(readFileSync(inside)) } });
      await assert.rejects(() => f.read(), /outside_source_checkout/);
    }
    f.keep(f.payload); writeFileSync(f.privatePath, Buffer.alloc(1048577));
    await assert.rejects(() => f.read(), /private_correction_size_refused/);
    f.keep(f.payload); rmSync(f.privatePath);
    await assert.rejects(() => f.read(), /ENOENT/);
    for (const ref of [{ path: '../private.json', identity: '1f:' + 'a'.repeat(64) }, { path: f.privatePath, identity: 'not-an-identity' }, { path: f.privatePath, identity: '1f:' + 'a'.repeat(64), sql: 'SELECT 1' }]) {
      f.setReference({ private_input: ref });
      await assert.rejects(() => f.read(), /committed_private_reference_required/);
    }
  } finally { f.cleanup(); }
});

test('a real committed request symlink cannot admit mutable external reference bytes', async () => {
  const f = privateFixture();
  try {
    const outside = join(f.top, 'mutable-reference.json');
    writeFileSync(outside, readFileSync(f.requestPath));
    rmSync(f.requestPath); symlinkSync(outside, f.requestPath); f.commit();
    assert.equal(f.git(['status', '--porcelain']), '');
    assert.throws(() => f.admit(), /reviewed_request_must_be_a_regular_git_blob/);
    writeFileSync(outside, '{}');
    assert.equal(f.git(['status', '--porcelain']), '');
    await assert.rejects(() => f.read(), /reviewed_request_must_be_a_regular_git_blob/);
  } finally { f.cleanup(); }
});

test('payload parsing uses the exact admitted Git blob after a checkout change and rejects unadmitted paths', async () => {
  const f = privateFixture();
  try {
    const admitted = f.admit();
    writeFileSync(f.requestPath, '{}');
    assert.deepEqual((await readReviewedPayload(admitted, f.root)).request, f.request);
    assert.equal(admitted.git_blob, f.git(['rev-parse', `${admitted.commit}:${f.requestRelative}`]));
    assert.throws(() => f.admit(), /reviewed_request_is_changed/);
    await assert.rejects(() => readReviewedPayload(f.requestPath, f.root), /reviewed_request_blob_admission_required/);
    await assert.rejects(() => readReviewedPayload({ ...admitted }, f.root), /reviewed_request_blob_admission_required/);
  } finally { f.cleanup(); }
});

test('a file beginning with two dots inside the checkout is still private data inside the checkout', async () => {
  const f = privateFixture();
  try {
    const inside = join(f.root, '..private.json'); writeFileSync(inside, readFileSync(f.privatePath));
    f.setReference({ private_input: { path: inside, identity: makeHashCodeHexFromBytes(readFileSync(inside)) } });
    await assert.rejects(() => f.read(), /private_correction_must_stay_outside_source_checkout/);
  } finally { f.cleanup(); }
});

test('digest-matching malformed private JSON never puts its words into a CLI or failure-artifact diagnostic', async () => {
  const f = privateFixture();
  try {
    const secret = 'synthetic-sensitive-claim-for-json-failure';
    const bytes = Buffer.from(`{"${secret}": not-json}`); writeFileSync(f.privatePath, bytes);
    f.setReference({ private_input: { path: f.privatePath, identity: makeHashCodeHexFromBytes(bytes) } });
    let failure;
    try { await f.read(); } catch (error) { failure = error; }
    assert.equal(failure.message, 'private_correction_payload_is_not_valid_json');
    // These are the unchanged two consumers of this exception, not new writer paths.
    const cliDiagnostic = JSON.stringify({ error: String(failure.message).slice(0, 1500) });
    const nativeFailureArtifact = JSON.stringify({ error: { code: failure.code ?? null, message: failure.message } });
    for (const text of [cliDiagnostic, nativeFailureArtifact, String(failure.stack)]) assert.equal(text.includes(secret), false);
  } finally { f.cleanup(); }
});

test('Git replacement refs cannot substitute the request tree of the exact reviewed commit', async () => {
  const f = privateFixture();
  try {
    const original = f.git(['rev-parse', 'HEAD']);
    const replacement = f.setReference({ private_input: { path: f.privatePath, identity: '1f:' + 'b'.repeat(64) } });
    f.git(['checkout', '--detach', '-q', original]);
    f.git(['replace', original, replacement]);
    f.git(['reset', '--hard', '-q', original]);
    assert.equal(f.git(['rev-parse', 'HEAD']), original);
    assert.equal(f.git(['status', '--porcelain']), '');
    const replacedBlob = f.git(['rev-parse', `${original}:${f.requestRelative}`]);
    const actualBlob = f.git(['--no-replace-objects', 'rev-parse', `${original}:${f.requestRelative}`]);
    assert.notEqual(replacedBlob, actualBlob);
    assert.throws(() => requestInSource(f.root, f.requestRelative, original), /reviewed_request_is_changed/);
    // Restoring the unreplaced tracked bytes admits the original, never the replacement.
    f.git(['--no-replace-objects', 'reset', '--hard', '-q', original]);
    const admitted = requestInSource(f.root, f.requestRelative, original);
    assert.equal(admitted.git_blob, actualBlob);
    assert.deepEqual((await readReviewedPayload(admitted, f.root)).request, f.request);
  } finally { f.cleanup(); }
});

test('private admission checks owner-only POSIX modes on the same descriptor it reads', async () => {
  const f = privateFixture();
  try {
    assert.equal(typeof process.getuid, 'function', 'This POSIX permission proof requires the actual user ID.');
    for (const mode of [0o644, 0o640, 0o604, 0o660]) {
      chmodSync(f.privatePath, mode);
      await assert.rejects(() => f.read(), /private_correction_requires_current_owner_and_owner_only_mode/);
    }
    for (const mode of [0o400, 0o600]) {
      chmodSync(f.privatePath, mode);
      const loaded = await f.read();
      assert.equal(loaded.private_input.file_owner_uid, process.getuid());
      assert.equal(loaded.private_input.file_mode, mode.toString(8));
    }
    chmodSync(f.privatePath, 0o600);
    // A root-run fixture can also exercise an actual different inode owner. Ordinary
    // Mac checks prove the permission bits without claiming a privileged chown test.
    if (process.getuid() === 0) {
      chownSync(f.privatePath, 65534, 65534);
      await assert.rejects(() => f.read(), /private_correction_requires_current_owner_and_owner_only_mode/);
      chownSync(f.privatePath, 0, 0);
    }
  } finally { f.cleanup(); }
});

test('a private FIFO without a writer is refused by the actual admission entry within a bounded subprocess', () => {
  const f = privateFixture();
  try {
    rmSync(f.privatePath); execFileSync('mkfifo', ['-m', '600', f.privatePath]);
    const adapter = new URL('../do-work/correct-a-stored-step-on-this-computer.mjs', import.meta.url).href;
    const script = `import {requestInSource,readReviewedPayload} from ${JSON.stringify(adapter)};\n` +
      `try {await readReviewedPayload(requestInSource(${JSON.stringify(f.root)},${JSON.stringify(f.requestRelative)},${JSON.stringify(f.git(['rev-parse', 'HEAD']))}),${JSON.stringify(f.root)});process.exitCode=2;}\n` +
      `catch(e){process.stdout.write(JSON.stringify({error:e.message}));}\n`;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script],
      { encoding: 'utf8', timeout: 5000, maxBuffer: 65536 });
    assert.equal(result.error, undefined, 'A FIFO must be rejected before waiting for its writer.');
    assert.equal(result.status, 0, result.stderr); assert.equal(result.signal, null);
    assert.equal(JSON.parse(result.stdout).error, 'private_correction_size_refused');
  } finally { f.cleanup(); }
});

test('the actual public CLI still inspects a fixture with no content-identity or npm dependency installed', async () => {
  const f = privateFixture();
  try {
    const repository = fileURLToPath(new URL('../../../', import.meta.url));
    const files = ['tools/workflows/do-work/correct-a-stored-step-on-this-computer.mjs',
      'tools/workflows/do-work/correct-checks-read-bindings.mjs', 'tools/run-sql-in-my-database/do-work/sql-reader.mjs'];
    for (const path of files) {
      const target = join(f.root, path); mkdirSync(dirname(target), { recursive: true });
      cpSync(join(repository, path), target);
    }
    const correctionPath = join(f.root, 'tools/workflows/corrections/fixture.json');
    mkdirSync(dirname(correctionPath), { recursive: true }); writeFileSync(correctionPath, JSON.stringify(f.raw));
    const settings = join(f.top, 'fixture-sql-settings.json'), reader = join(f.top, 'fixture-sql-reader.mjs');
    const response = { result: { statements: [{ statement: 0, rows: [{ verified_claim: 1 }] },
      { statement: 1, rows: [f.current()] }] } };
    writeFileSync(reader, `import {readFileSync} from 'node:fs';\nconst r=JSON.parse(readFileSync(0,'utf8'));\nif(r.statements?.length!==2||!r.statements[1].sql.startsWith('select '))throw Error('Only this read-only SQL fixture is allowed');\nprocess.stdout.write(${JSON.stringify(JSON.stringify(response))}+'\\n');\n`);
    writeFileSync(settings, JSON.stringify({ local_reader: [process.execPath, reader] }));
    const config = join(f.root, 'tools/run-sql-in-my-database/read-data/sql-here.json');
    mkdirSync(dirname(config), { recursive: true }); writeFileSync(config, JSON.stringify({ settings_file: settings }));
    f.setReference(f.request); f.git(['add', '--all']); const commit = f.commit();
    const missing = spawnSync(process.execPath, ['--input-type=module', '-e', "import.meta.resolve('@noble/hashes/utils.js')"],
      { cwd: f.root, encoding: 'utf8' });
    assert.notEqual(missing.status, 0); assert.match(missing.stderr, /ERR_MODULE_NOT_FOUND/);
    const result = spawnSync(process.execPath, [join(f.root, files[0]), 'inspect', '--request', f.requestRelative,
      '--source-commit', commit], { cwd: f.root, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr); assert.equal(result.signal, null);
    const answer = JSON.parse(result.stdout);
    assert.equal(answer.mode, 'inspect'); assert.equal(answer.read_only, true); assert.equal(answer.mutation_attempted, false);
    assert.equal(answer.planned_definition_sha256, f.request.reviewed_head.corrected_definition_sha256);
  } finally { f.cleanup(); }
});
