import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runRow, select } from '../../../test-helpers/run-a-row.mjs';
import { SSH_START_FIELDS } from '../do-work/contained-ssh-worker.mjs';
import { PROBE_START_FIELDS } from '../do-work/contained-probe.mjs';

const ids = ['tool:prepare-a-computer-renderer', 'tool:apply-a-computer-row', 'tool:run-a-held-engine-phase', 'tool:measure-an-engine-apply', 'tool:verify-a-computer-row-hold'];
const all = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records.map(record => record.payload);
const cards = new Map(ids.map(id => [id, all.find(card => card.id === id)]));

for (const [id, card] of cards) test(`${id} executes its declared packaged process and selects its own JSON answer`, async () => {
  assert.ok(card, 'the owner offers its bounded executable row');
  const sample = card.verify.find(item => item.kind === 'sample-run'), answer = await runRow(card, sample.input, sample);
  assert.equal(answer.cannot, undefined); assert.equal(answer.code, 0, answer.stderr); assert.deepEqual(answer.unanswered, []);
  const result = select(answer.last, card.result_selector);
  assert.ok(result && typeof result === 'object');
  if (id === 'tool:prepare-a-computer-renderer') {
    assert.equal(result.ancestry_verified, true); assert.match(result.source_identity, /^1f:[0-9a-f]{64}$/); assert.ok(result.source_bytes > 0);
  } else assert.equal(result.contract, true);
});

test('the installed cards preserve separate credentials, fixed runs and original-owner Files transport', () => {
  const owner = cards.get(ids[1]), worker = cards.get(ids[2]), probe = cards.get(ids[3]), verifier = cards.get(ids[4]), source = cards.get(ids[0]);
  assert.deepEqual(owner.invoke.key.map(item => item.secret_name_from_input), ['credential_name']);
  assert.deepEqual(worker.invoke.key.map(item => item.secret_name_from_input), ['ssh_credential_name']);
  assert.deepEqual(verifier.invoke.key.map(item => item.secret_name_from_input), ['credential_name']);
  assert.equal(source.invoke.key, undefined); assert.equal(probe.invoke.key, undefined);
  assert.equal(source.invoke.public_read, true); assert.equal(probe.invoke.public_read, true);
  for (const card of [owner, worker, verifier]) { assert.deepEqual(card.invoke.may_reach, []); assert.equal(card.invoke.public_read, undefined); }
  assert.deepEqual(owner.invoke.records.runs, ['tool:run-a-held-engine-phase', 'tool:measure-an-engine-apply']);
  assert.deepEqual(worker.invoke.records.runs, ['tool:verify-a-computer-row-hold']);
  assert.deepEqual(owner.invoke.records.rights, []); assert.deepEqual(worker.invoke.records.rights, []);
  assert.equal(owner.input_schema.properties.source_bundle.format, 'namespace-file');
  assert.equal(owner.input_schema.properties.artifact.format, undefined, 'the database process receives only an artifact identity');
  assert.equal(worker.input_schema.properties.artifact.format, 'namespace-file');
  assert.equal(source.invoke.outputs[0].keep_in, 'files');
  assert.ok(source.invoke.programs['git-remote-https'], 'the fixed public fetch helper is an admitted companion');
});

test('session source, targets, snapshots and absolute deadlines are immutable native start fields', () => {
  for (const [id, fields] of [[ids[2], SSH_START_FIELDS], [ids[3], PROBE_START_FIELDS]]) {
    const card = cards.get(id), invoke = card.invoke;
    assert.equal(invoke.session.keep_open, false); assert.equal(invoke.session.calls, true); assert.equal(invoke.stdin, undefined);
    assert.deepEqual(new Set(invoke.session.runs.start_on), new Set(['operation', ...fields]));
    assert.ok(invoke.max_run_ms <= 13 * 60000); assert.equal(invoke.programs_named_by_input, undefined);
    assert.ok(invoke.files.package_files.some(spec => spec.package === 'start-a-computer' && spec.paths.includes('read-data')), 'the sealed renderer allowlist is included');
  }
  assert.deepEqual(cards.get(ids[2]).invoke.request_file, { fields: ['snapshots'] });
});

test('every fetched dependency has an explicit immutable native package declaration', () => {
  for (const card of cards.values()) for (const item of card.invoke.files.package_files) for (const name of item.packages ?? []) {
    const declaration = card.invoke.packages[name]; assert.ok(declaration, `${card.id} declares ${name}`);
    assert.equal(declaration.archive, 'tgz'); assert.match(declaration.fetch.any.blake3, /^[0-9a-f]{64}$/);
    assert.ok(declaration.fetch.any.url.startsWith('https://registry.npmjs.org/'));
  }
});
