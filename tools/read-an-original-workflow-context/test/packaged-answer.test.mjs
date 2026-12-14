import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runRow, select, laidSpecs } from '../../../test-helpers/run-a-row.mjs';
import { packageFilesByRow } from '../../../test-helpers/tool-row-imports.mjs';

const ids = ['tool:answer-an-original-workflow-step', 'tool:resume-an-original-workflow-after-repair', 'tool:correct-an-original-workflow-step', 'tool:reconcile-an-original-workflow-subject'];
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const descriptors = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url))).records;
const packing = JSON.parse(readFileSync(new URL('../../../package-files.json', import.meta.url)));

test('the published native-answer layout equals the package owner closure for this committed entry', { timeout: 180000 }, () => {
  const generated = packageFilesByRow({ repo, ref: 'HEAD' });
  for (const id of ids) {
    assert.ok(packing[id]?.length, 'an installed tool with no manifest entry starts with no mapped program');
    assert.deepEqual(packing[id], generated[id]);
  }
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
  try {
    for (const id of ids) {
    const effective = structuredClone(descriptors.find(record => record.payload.id === id).payload);
    effective.invoke.files.package_files = packing[id];
    const expected_claim = { taken_by: input.actor, taken_at: '2026-12-13T01:00:00Z', take_request: { key: 'take-original-apply', signature: 'fixture-token', taken_at: '2026-12-13T01:00:00Z' } };
    const given = id.includes('reconcile-') ? { run: input.run, actor: input.actor, task_id: input.task_id, expected_snapshot: input.expected_snapshot,
      expected_host_commit: input.expected_host_commit, expected_claim, apply: false, request_key: 'fixture-subject-repair' }
      : id.includes('resume-') ? { ...input, failed_step: 'audience#keep' } : id.includes('correct-') ? { ...input, authority_step: 'apply', why: 'Replace the superseded request.', expected_claim } : input;
    const ran = await runRow(effective, given, sample);
    assert.equal(ran.cannot, undefined, ran.cannot);
    assert.equal(ran.code, 0, ran.stderr);
    const result = select(ran.last, effective.result_selector);
    assert.equal(result.protocol, id.includes('reconcile-') ? 'original-native-run-subject/1' : id.includes('resume-') ? 'original-native-run-resume/1' : id.includes('correct-') ? 'original-native-step-correction/1' : 'original-native-step-answer/1');
    assert.equal(result.outcome, 'host-build-mismatch');
    assert.equal(id.includes('resume-') ? result.resumed : result.submitted, false);
    assert.equal(ran.calls.length, 0, 'no account call is made before host acceptance');

    // This is the actual installed failure observed before the manifest repair:
    // the engine overlays an absent package entry as [], leaving /opt unmapped.
    const missing = structuredClone(effective);
    // The shared runner always reloads a published row's manifest by id. Use an
    // explicitly unpublished fixture id to represent the absent-row overlay.
    missing.id = 'test:unpublished-original-workflow-answer';
    missing.invoke.files.package_files = [];
    assert.deepEqual(laidSpecs(missing), []);
    const refused = await runRow(missing, given, sample);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /MODULE_NOT_FOUND|Cannot find module/);
    }
  } finally {
    if (previous === undefined) delete process.env.WORKSHOP_SOURCE;
    else process.env.WORKSHOP_SOURCE = previous;
  }
});
