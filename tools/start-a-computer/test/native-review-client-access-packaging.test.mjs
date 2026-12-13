import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { runRow, select } from '../../../test-helpers/run-a-row.mjs';
import { packageFilesByRow } from '../../../test-helpers/tool-row-imports.mjs';
import { publicTest } from '../../../test-helpers/imports-past-public-files.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const id = 'tool:apply-a-native-review-client-access';
const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url))).records;
const row = rows.find(item => item.payload.id === id).payload;
const packages = JSON.parse(readFileSync(new URL('../../../package-files.json', import.meta.url)));
const packed = packages[id];

test('the fixed access entry and original row owners have their generated evidence dependency', { timeout: 180000 }, () => {
  const part = JSON.parse(readFileSync(new URL('../../play-an-edit-from-its-recipe/part.json', import.meta.url)));
  assert.equal(publicTest(part)('read-data/client-access-evidence.mjs'), true);
  const generated = packageFilesByRow({ repo, ref: 'HEAD' });
  // The incremental keeper retains old entry order and appends new entries.
  // Compare exact entries without treating that stable order as a runtime gap.
  const entries = value => value.map(item => JSON.stringify(item)).sort();
  assert.deepEqual(entries(packed), entries(generated[id]));
  const evidence = value => value.filter(item => item.package === 'play-an-edit-from-its-recipe'
    && item.paths?.includes('read-data/client-access-evidence.mjs'));
  for (const key of [id, 'tool:apply-a-computer-row', 'tool:measure-an-engine-apply', 'tool:run-a-held-engine-phase', 'tool:verify-a-computer-row-hold']) {
    assert.equal(evidence(packages[key]).length, 1, key);
    assert.deepEqual(evidence(packages[key]), evidence(generated[key]), key);
    assert.ok(rows.find(item => item.payload.id === key).payload.uses_tools.includes('trillion-workshop/play-an-edit-from-its-recipe'), key);
  }
});

test('the packaged contract loads the original owners without credentials, membership or deployment', async () => {
  const effective = structuredClone(row); effective.invoke.files.package_files = packed;
  const ran = await runRow(effective, { operation: 'contract' }, { stand_in_programs: { wf: 'exit 91' } });
  assert.equal(ran.cannot, undefined, ran.cannot); assert.equal(ran.code, 0, ran.stderr);
  const result = select(ran.last, effective.result_selector);
  assert.equal(result.protocol, 'native-review-client-access/1'); assert.equal(result.contract, true); assert.equal(result.submitted, false); assert.equal(result.verified_live, false);
  assert.deepEqual(ran.calls, []);
});

test('the closed descriptor exposes only the fixed phase, actual binding and original workflow guards', () => {
  const validate = new Ajv({ strict: false }).compile(row.input_schema);
  assert.equal(validate({ operation: 'contract' }), true);
  for (const extra of [{ command: 'anything' }, { credentials: {} }, { edits: [] }, { sql: 'select 1' }, { team_defaults: {} }]) assert.equal(validate({ operation: 'contract', ...extra }), false);
  assert.equal(row.input_schema.properties.binding.additionalProperties, false);
  assert.equal(row.input_schema.properties.player.additionalProperties, false);
  assert.equal(row.input_schema.properties.sign_in.additionalProperties, false);
  const original = rows.find(item => item.payload.id === 'tool:apply-a-native-review-configuration').payload;
  assert.equal(Object.hasOwn(original.input_schema.properties, 'binding'), false);
  const engine = rows.find(item => item.payload.id === 'tool:apply-a-computer-row').payload;
  assert.equal(engine.input_schema.properties.request.properties.scope.properties.kind.const, 'engine-slot');
});
