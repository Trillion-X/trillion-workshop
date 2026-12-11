// tools/workflows/test/checks-verdicts-key-the-version-given-as-cut.test.mjs
// A check that measures a version writes its verdict rows for that version id, with no made list from the edit step (Dec 11 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { correction, correctedDefinition, hash } from '../do-work/correct-checks-read-bindings.mjs';

const record = correction('checks-verdicts-key-the-version-given-as-cut');
const part = record.steps[0];
const sql = part.changes[0].value_after;

test('the record changes only checks#verdicts and applies to its reviewed original once', () => {
  const original = { id: 'checks#verdicts', kind: 'ask', config: { input: { sql: part.changes[0].value_before, params: part.changes[1].value_before } } };
  assert.equal(hash(original), part.original_step_sha256);
  const answer = correctedDefinition({ steps: [original], edges: [] }, record);
  assert.equal(answer.changed, true);
  assert.equal(hash(answer.definition.steps[0]), part.corrected_step_sha256);
  assert.equal(correctedDefinition(answer.definition, record).changed, false);
});

test('a version is the identity of its verdicts, whatever a result cites as the preview it measured', () => {
  assert.match(sql, /SELECT k\.version, k\.kind, k\.piece, q\.check_id/, 'a version is a required check\'s file identity');
  assert.match(sql, /req\.fid IN \(SELECT version FROM k WHERE version IS NOT NULL\)/, 'a result of a measured preview counts for its version');
  assert.match(sql, /t\.kind='piece' AND t\.facts->>'timeline' = p\.timeline/, 'with no made list the piece is the one whose timeline is the run\'s piece');
  assert.equal(part.changes[1].value_after.length, part.changes[1].value_before.length + 2, 'the version and the piece are handed in');
});
