// tools/workflows/test/checks-verdicts-key-the-version-given-as-cut.test.mjs
// A check that measures a version writes its verdict rows for that version id, with no made list from the edit step (Dec 11 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { correction, correctedDefinition } from '../do-work/correct-checks-read-bindings.mjs';

const record = correction('checks-verdicts-key-the-version-given-as-cut');
const part = record.steps[0];
const sql = part.changes[0].value_after;

test('the record changes only checks#verdicts, and a step that is not its reviewed original is refused', () => {
  assert.equal(record.recipe, 'workflow:make-one-piece-checks');
  assert.deepEqual(record.steps.map(item => item.step), ['checks#verdicts']);
  const other = { id: 'checks#verdicts', kind: 'ask', config: { input: { sql: 'select 1', params: [] } } };
  assert.throws(() => correctedDefinition({ steps: [other], edges: [] }, record), /step_changed/);
  assert.notEqual(part.original_step_sha256, part.corrected_step_sha256);
});

test('a version is the identity of its verdicts, whatever a result cites as the preview it measured', () => {
  assert.match(sql, /SELECT k\.version, k\.kind, k\.piece, q\.check_id/, 'a version is a required check\'s file identity');
  assert.match(sql, /req\.fid IN \(SELECT version FROM k WHERE version IS NOT NULL\)/, 'a result of a measured preview counts for its version');
  assert.match(sql, /t\.kind='piece' AND t\.facts->>'timeline' = p\.timeline/, 'with no made list the piece is the one whose timeline is the run\'s piece');
  assert.equal(part.changes[1].value_after.length, part.changes[1].value_before.length + 2, 'the version and the piece are handed in');
});
