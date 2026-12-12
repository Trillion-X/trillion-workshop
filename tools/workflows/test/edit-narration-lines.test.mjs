import assert from 'node:assert/strict';
import test from 'node:test';
import { collectEditNarration, prepareEditNarration } from '../do-work/edit-narration-lines.mjs';

const identity = word => '1f:' + word.repeat(64);
const script = {
  database: 'piece_owner',
  owner: 'piece',
  script_identity: identity('a'),
  work_place: '/project',
  kept_in: { database: 'recipe_owner' },
  store: { credential_name: 'recipe_owner-connection' },
  uses_store: { credential_name: 'public_owner-connection' },
  card: [
    { line: 'start', verdict: 'usable', say: 'Use the recording.' },
    { line: 'middle', verdict: 'redo', say: 'Keep this line.' },
    { line: 'end', verdict: 'missing', say: 'Add these words.' },
  ],
};

test('the edit passes the same work place, private owner and script verdict to the narration action', async () => {
  const prepared = await prepareEditNarration(script, async request => {
    assert.deepEqual(request, { database: script.database, identity: script.script_identity });
    return { database: script.database, facts: { coverage_cards: { a: { voice_verdict_id: 23 } } } };
  }, async database => {
    assert.equal(database, 'recipe_owner');
    return 'the configured hearing model';
  });
  assert.equal(prepared.needed, true);
  assert.deepEqual(prepared.request, {
    work_place: '/project', take_owner: { database: 'piece_owner', pursuit: 'piece' },
    kept_in: script.kept_in, store: script.store, uses_store: script.uses_store,
    models: undefined, speech_python: undefined, hear_model: 'the configured hearing model',
    lines: [{ line: 2, text: 'Keep this line.', verdict_id: 23 }, { line: 3, text: 'Add these words.', verdict_id: 23 }],
  });
  const narration = {
    lines: [
      { line: 3, text: 'Add these words.', file: identity('c'), parts: [] },
      { line: 2, text: 'Keep this line.', file: identity('b'), parts: [{ file: identity('a'), name: 'first' }], joined: true },
    ],
  };
  const collected = collectEditNarration({ prepared, narration });
  assert.deepEqual(collected.voiced.map(line => [line.line, line.file]), [['middle', identity('b')], ['end', identity('c')]]);
  assert.deepEqual(collected.voiced[0].parts, [{ file: identity('a'), name: 'first' }]);
  assert.throws(() => collectEditNarration({ prepared, narration: { lines: [] } }), /card line middle/);
  assert.throws(() => collectEditNarration({ prepared, narration: { lines: [narration.lines[0], narration.lines[0]] } }), /repeated line/);
  assert.throws(() => collectEditNarration({ prepared, narration: { lines: [narration.lines[0], { ...narration.lines[1], text: 'Wrong words.' }] } }), /card line middle/);
});

test('edits with no narration skip before opening any owner reader', async () => {
  const prepared = await prepareEditNarration({ card: [] }, () => assert.fail('There is no script to read.'));
  assert.deepEqual(collectEditNarration({ prepared }), { voiced: [], skipped: 'No line on the card needs the clone.' });
});

test('another database or a missing saved verdict stops the edit before narration', async () => {
  await assert.rejects(prepareEditNarration(script, async () => ({ database: 'other' })), /named owner database/);
  await assert.rejects(prepareEditNarration(script, async () => ({ database: script.database, facts: {} })), /no saved voice verdict/);
});
