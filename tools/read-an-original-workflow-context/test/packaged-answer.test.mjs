import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runRow, select, laidSpecs } from '../../../test-helpers/run-a-row.mjs';
import { packageFilesByRow } from '../../../test-helpers/tool-row-imports.mjs';

const id = 'tool:answer-an-original-workflow-step';
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const descriptor = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url))).records
  .find(record => record.payload.id === id).payload;
const packed = JSON.parse(readFileSync(new URL('../../../package-files.json', import.meta.url)))[id];

test('the published native-answer layout equals the package owner closure for this committed entry', { timeout: 180000 }, () => {
  const generated = packageFilesByRow({ repo, ref: 'HEAD' })[id];
  assert.ok(packed?.length, 'an installed tool with no manifest entry starts with no mapped program');
  assert.deepEqual(packed, generated);
});

test('the manifest-staged entry loads its installed source owner and refuses build drift before any native answer', async () => {
  const previous = process.env.WORKSHOP_SOURCE;
  process.env.WORKSHOP_SOURCE = repo;
  const input = {
    run: '/sample/original-run', step: 'audience', actor: 'ai:sample-successor',
    task_id: 'record:calendar-task:step-wf-sample:audience',
    answer_file: '1f:' + 'a'.repeat(64), expected_snapshot: '1f:' + 'b'.repeat(64),
    expected_host_commit: '0'.repeat(40),
  };
  const sample = { stand_in_programs: { wf:
    'case "$1" in build-info) printf \'%s\\n\' \'{"protocol":"workflow-host-build/1","built_from":"1111111111111111111111111111111111111111"}\';; *) echo "unexpected native verb" >&2; exit 71;; esac'
  } };
  const effective = structuredClone(descriptor);
  effective.invoke.files.package_files = packed;
  try {
    const ran = await runRow(effective, input, sample);
    assert.equal(ran.cannot, undefined, ran.cannot);
    assert.equal(ran.code, 0, ran.stderr);
    const result = select(ran.last, effective.result_selector);
    assert.equal(result.protocol, 'original-native-step-answer/1');
    assert.equal(result.outcome, 'host-build-mismatch');
    assert.equal(result.submitted, false);
    assert.equal(ran.calls.length, 0, 'no account call is made before host acceptance');

    // This is the actual installed failure observed before the manifest repair:
    // the engine overlays an absent package entry as [], leaving /opt unmapped.
    const missing = structuredClone(effective);
    // The shared runner always reloads a published row's manifest by id. Use an
    // explicitly unpublished fixture id to represent the absent-row overlay.
    missing.id = 'test:unpublished-original-workflow-answer';
    missing.invoke.files.package_files = [];
    assert.deepEqual(laidSpecs(missing), []);
    const refused = await runRow(missing, input, sample);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /MODULE_NOT_FOUND|Cannot find module/);
  } finally {
    if (previous === undefined) delete process.env.WORKSHOP_SOURCE;
    else process.env.WORKSHOP_SOURCE = previous;
  }
});
