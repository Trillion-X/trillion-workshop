import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runRow, select } from '../../../test-helpers/run-a-row.mjs';
import { packageFilesByRow } from '../../../test-helpers/tool-row-imports.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const id = 'tool:apply-a-native-review-configuration';
const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url))).records;
const row = rows.find(r => r.payload.id === id).payload;
const packed = JSON.parse(readFileSync(new URL('../../../package-files.json', import.meta.url)))[id];

test('the new service entry has the exact generated package closure', { timeout: 180000 }, () => {
  assert.ok(packed?.length);
  assert.deepEqual(packed, packageFilesByRow({ repo, ref: 'HEAD' })[id]);
});

test('the manifest-staged entry loads its canonical look and original owners without credentials or deployment', async () => {
  const effective = structuredClone(row); effective.invoke.files.package_files = packed;
  const ran = await runRow(effective, { operation: 'contract' }, { stand_in_programs: { wf: 'exit 91' } });
  assert.equal(ran.cannot, undefined, ran.cannot); assert.equal(ran.code, 0, ran.stderr);
  const result = select(ran.last, effective.result_selector);
  assert.equal(result.protocol, 'native-review-configuration/1'); assert.equal(result.contract, true); assert.equal(result.submitted, false);
  assert.deepEqual(ran.calls, []);
});

test('the manifest-staged host inspector uses only fixed build-info and does not require a workflow or credential', async () => {
  const effective = structuredClone(row); effective.invoke.files.package_files = packed;
  const host = { protocol: 'workflow-host-build/1', built_from: '8'.repeat(40), program: '/fixture/bin/wf', settings_file: '/fixture/wf.json' };
  const program = `test "$#" -eq 1 && test "$1" = build-info || exit 91\nprintf '%s\\n' '${JSON.stringify(host)}'`;
  const ran = await runRow(effective, { operation: 'inspect-host' }, { stand_in_programs: { wf: program } });
  assert.equal(ran.cannot, undefined, ran.cannot); assert.equal(ran.code, 0, ran.stderr);
  const result = select(ran.last, effective.result_selector);
  assert.equal(result.read_only, true); assert.equal(result.submitted, false); assert.deepEqual(result.host, host);
  assert.deepEqual(ran.calls, []);
});

test('existing engine adapters keep their original engine-only input boundaries', () => {
  const native = rows.find(r => r.payload.id === 'tool:apply-a-native-engine-build').payload;
  assert.equal(Object.hasOwn(native.input_schema.properties, 'player'), false);
  assert.equal(Object.hasOwn(native.input_schema.properties, 'sign_in'), false);
  const contained = rows.find(r => r.payload.id === 'tool:apply-a-computer-row').payload;
  assert.equal(contained.input_schema.properties.request.properties.scope.properties.kind.const, 'engine-slot');
  assert.equal(row.input_schema.additionalProperties, false);
  assert.equal(row.input_schema.properties.sign_in.additionalProperties, false);
  assert.equal(row.input_schema.properties.player.additionalProperties, false);
});
