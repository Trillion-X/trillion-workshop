// tools/workflows/test/checks-verdicts-write-clip-quality-spans.test.mjs
// Content run 1797338226-78975553431000 wrote no-upscaled-low-quality-sources failed at 12:09:57 UTC Dec 17 2026 with no evidence.spans:
// only tool:measure-a-cut-against-its-limits handed seconds. check_clip_quality.py now writes start_s/end_s on each failed clip, and both
// verdict writers turn those into evidence.spans of a failed clip-quality verdict.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { correction } from '../do-work/correct-checks-read-bindings.mjs';

const records = [['checks-verdicts-write-clip-quality-spans', 'checks#verdicts', 'checks#clip-quality', 9],
  ['checks-reverdicts-write-clip-quality-spans', 'checks#reverdicts', 'checks#reclip-quality', 7]].map(([name, writer, step, n]) => ({ name, writer, step, n, record: correction(name) }));
const cut = '1f:' + 'a'.repeat(64);

for (const { name, writer, step, n, record } of records) {
  test(`${name}: one step, three changes, the original evidence kept and the clip spans its only alternative`, () => {
    assert.deepEqual(record.steps.map(part => part.step), [writer]);
    const [cte, evidence, params] = record.steps[0].changes;
    assert.ok(cte.text_after.endsWith(cte.text_before) && cte.text_after.startsWith('clip_spans AS ('));
    assert.match(cte.text_after, new RegExp(`\\$${n}::jsonb AS clips`));
    assert.match(cte.text_after, new RegExp(`'step', '${step}'`));
    assert.equal(evidence.text_after.replace(",(SELECT clip_spans.evidence FROM clip_spans WHERE clip_spans.fid=pick.fid AND clip_spans.check_id=pick.check_id)", ''), evidence.text_before);
    assert.deepEqual(params.value_after.slice(0, -1), params.value_before);
    assert.equal(params.value_after.length, n);
    assert.deepEqual(params.value_after.at(-1).transform[0].args.values[0].select, { key: step, from: 'steps', path: 'output' });
  });
}

test('the clip spans are each failed clip\'s seconds, only for a failed clip-quality result whose measure failed', async () => {
  const { record, n } = records[0];
  const cte = record.steps[0].changes[0].text_after.replace('ins AS (INSERT INTO public.piece_check_verdicts', '');
  const db = new PGlite();
  const spansOf = async (results, clips) => {
    const params = Array.from({ length: n }, () => null);
    params[0] = JSON.stringify(results); params[n - 1] = clips === undefined ? null : JSON.stringify(clips);
    const sql = `WITH pick AS (SELECT x->>'cut' fid, x->>'check' check_id, x FROM jsonb_array_elements($1::jsonb) x WHERE $2::text IS NULL AND $3::text IS NULL
      AND $4::text IS NULL AND $5::text IS NULL AND $6::text IS NULL AND $7::text IS NULL AND $8::text IS NULL), ${cte} done AS (SELECT 1)
      SELECT check_id, evidence FROM clip_spans ORDER BY check_id`;
    return (await db.query(sql, params)).rows;
  };
  const failed = { cut, check: 'no-upscaled-low-quality-sources', status: 'failed', by: 'tool:check-clip-scale-and-bitrate', evidence: 'verdict fail: 2 of 3 clips' };
  const clips = { verdict: 'fail', clips: 3, failed: [{ clip: 'later', start_s: 9.867, end_s: 10.7 }, { clip: 'hook', start_s: 0, end_s: 2.3 }, { clip: 'unplaced' },
    { clip: 'backwards', start_s: 4, end_s: 3 }] };
  const [row] = await spansOf([failed, { ...failed, check: 'breath-between-cuts', by: 'tool:measure-a-cut-against-its-limits' }], clips);
  assert.equal(row.check_id, 'no-upscaled-low-quality-sources');
  assert.deepEqual(row.evidence.spans, [{ start_s: 0, end_s: 2.3, passed: false }, { start_s: 9.867, end_s: 10.7, passed: false }]);
  assert.deepEqual(row.evidence.spans_source, { step: 'checks#clip-quality', tool: 'tool:check-clip-scale-and-bitrate', check: 'no-upscaled-low-quality-sources', passed: false, locations: 'failed[].start_s/end_s' });
  assert.deepEqual(await spansOf([{ ...failed, status: 'passed' }], clips), [], 'a passed result has no failed spans');
  assert.deepEqual(await spansOf([failed], { ...clips, verdict: 'pass' }), [], 'the measure itself must have failed');
  assert.deepEqual(await spansOf([failed], { verdict: 'fail', failed: [{ clip: 'unplaced' }] }), [], 'no seconds, no spans');
  assert.deepEqual(await spansOf([failed], undefined), [], 'no clip-quality answer, no spans');
  await db.close();
});
