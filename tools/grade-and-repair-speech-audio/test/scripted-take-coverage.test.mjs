import test from 'node:test';
import assert from 'node:assert/strict';
import { measureScriptedTakeCoverage as assess } from '../read-data/scripted-take-coverage.mjs';

const expected = 'Watch where the movement starts';
const timed = text => text.split(' ').map((text, index) => ({
  text, start_ms: 1000 + index * 380, end_ms: 1300 + index * 380,
}));
const piece = (text = expected) => ({
  lines: [{ id: 'line', text: expected }],
  recordings: [{ identity: 'first', transcript: 'transcript-first', words: timed(text) }],
});
const row = input => assess(input).verdicts[0];
const evidence = {
  integrated_lufs: -17, peak_dbfs: -2, clipping: false, face_in_frame: true,
  eye_line_to_camera: true, speaker_is_owner: true, evidence_ref: 'verified recording measurements',
};
const reviewed = { verdict: 'pass', why: 'Natural delivery', evidence_ref: 'verified delivery review' };

test('aligns an exact interior line to timed words without counting outer speech', () => {
  const take = row(piece('Then watch where the movement starts here')).best_take;
  assert.deepEqual([take.start_ms, take.end_ms], [1380, 3200]);
  assert.deepEqual(take.issues, []);
  assert.equal(take.match_ratio, 1);
});

test('cannot pass based on words alone, incorrect speaker or a clipped span', () => {
  const input = piece();
  const key = row(input).best_take.key;
  assert.equal(row(input).verdict, 'needs_review');
  input.measurements = { [key]: evidence };
  input.judgments = { [key]: reviewed };
  assert.equal(row(input).verdict, 'good');
  for (const bad of [{ speaker_is_owner: false }, { clipping: true }, { eye_line_to_camera: null }]) {
    const result = row({ ...input, measurements: { [key]: { ...evidence, ...bad } } });
    assert.notEqual(result.verdict, 'good');
  }
});

test('does not accept shuffled words or combine words across a separate take', () => {
  assert.notEqual(row(piece('movement watch the starts where')).verdict, 'good');
  const input = piece();
  for (const word of input.recordings[0].words.slice(2)) {
    word.start_ms += 2000;
    word.end_ms += 2000;
  }
  assert.ok(!row(input).best_take || row(input).best_take.match_ratio < 1);
});

test('keeps restarts, explicit fillers and repeated usable spans distinct', () => {
  const filled = piece('watch where like the movement starts');
  filled.recordings[0].words[2].filler = true;
  assert.deepEqual(row(filled).best_take.fillers, ['like']);
  const repeat = piece('watch where watch where the movement starts here watch where the movement starts');
  const first = row(repeat);
  assert.equal(first.matching_takes, 2);
  assert.equal(first.best_take.prior_possible_restart, true);
  const key = first.best_take.key;
  repeat.measurements = { [key]: evidence };
  repeat.judgments = { [key]: reviewed };
  repeat.lines.push({ id: 'again', text: expected });
  repeat.measurements[key.replace(/^line:/, 'again:')] = evidence;
  repeat.judgments[key.replace(/^line:/, 'again:')] = reviewed;
  assert.deepEqual(assess(repeat).verdicts.map(v => v.verdict), ['good', 'needs_review']);
});

test('missing transcripts block a claim that a line must be remade', () => {
  const input = piece('totally unrelated tennis footage');
  input.recordings.push({ identity: 'pending', transcript: null, words: [] });
  const result = assess(input);
  assert.equal(result.state, 'transcripts_pending');
  assert.deepEqual(result.rerecord_card, []);
  assert.equal(result.verdicts[0].verdict, 'pending_transcripts');
  assert.deepEqual(result.untranscribed.map(recording => recording.identity), ['pending']);
  assert.equal(row(piece('totally unrelated tennis footage')).verdict, 'missing');
});

test('same timed source version is skipped, and changed words or script produce a new basis', () => {
  const input = piece();
  input.recordings.push({ identity: 'second', transcript: 'transcript-second', words: timed('other words here') });
  const original = assess(input).basis;
  assert.match(original, /^1f:[a-f0-9]{64}$/);
  input.recordings.reverse();
  assert.deepEqual(assess({ ...input, previous_basis: original }), { state: 'unchanged', basis: original });
  input.recordings[0].words[0].text = 'different';
  assert.notEqual(assess(input).basis, original);
  assert.notEqual(assess({ ...piece(), lines: [{ id: 'line', text: 'Another line' }] }).basis, original);
});

test('fails closed on incomplete lines, missing recordings and bad timing', () => {
  assert.throws(() => assess({ ...piece(), lines: [] }), /ordered list/);
  assert.throws(() => assess({ ...piece(), recordings: [] }), /linked recordings/);
  assert.throws(() => assess({ ...piece(), lines: [{ id: 'line', text: '...' }] }), /1–300 words/);
  const input = piece();
  input.recordings[0].words[0].end_ms = 500;
  assert.throws(() => assess(input), /invalid timed word/);
});
