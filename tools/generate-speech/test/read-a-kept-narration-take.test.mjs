import assert from 'node:assert/strict';
import test from 'node:test';
import { narrationTakeReader } from '../do-work/read-a-kept-narration-take.mjs';

const database = 'voice_owner';
const key = '1f:' + 'a'.repeat(64);
const file = '1f:' + 'b'.repeat(64);
const scope = { database, pursuit: 'work', maxBytes: 100 };
const mapping = {
  database,
  sources: [{
    database, schema: 'public', table: 'things', writes: true,
    writer: 'workflow:keep-a-thing', where: "kind = 'voice_line'",
  }],
};
const row = {
  identity: file,
  facts: {
    bytes: 4, word_timing: { source: file, words: [{ text: 'One.', start: 0.1, end: 0.4 }] },
    pace_ok: true, read_back: { ok: true }, voice_model: 'owner model', seconds: 0.5,
  },
};

test('the take reader follows the owner map and reads the exact private WAV range only once per lookup', async () => {
  const audio = Buffer.from('RIFF');
  const asked = [];
  const read = narrationTakeReader(scope, {
    readSql: async input => {
      asked.push(input);
      return { exit_code: 0, result: { rows: [asked.length === 1 ? mapping : row] } };
    },
    openFiles: async () => async (...args) => {
      assert.deepEqual(args, [file, 0, 4]);
      return { total: 4, bytes: audio };
    },
  });
  assert.equal(await read({ key, owner: 'other_owner' }), null);
  assert.equal(asked.length, 0);
  const take = await read({ key, owner: database });
  assert.equal(take.take_key, key);
  assert.deepEqual(take.audio, audio);
  assert.deepEqual(take.timing, row.facts.word_timing);
  assert.deepEqual(asked.map(input => input.params), [['voice_line', 'work'], [key]]);
  assert.ok(asked.every(input => input.read_only === true));
  assert.match(asked[1].sql, /"public"\."things"/);
  assert.match(asked[1].sql, /matched_stored_bytes/);
  await read({ key, owner: database });
  assert.equal(asked.length, 3);
});

test('old, wrong-sized or mismatched takes do not reach Files', async () => {
  for (const facts of [
    {},
    { ...row.facts, bytes: 101 },
    { ...row.facts, word_timing: { ...row.facts.word_timing, source: key } },
  ]) {
    const read = narrationTakeReader(scope, {
      readSql: async ({ params }) => ({
        exit_code: 0, result: { rows: [params.length === 2 ? mapping : { ...row, facts }] },
      }),
      openFiles() { assert.fail('Only a matching bounded take can reach Files.'); },
    });
    assert.equal(await read({ key, owner: database }), null);
  }
});

test('a foreign database or an ambiguous map cannot name the take table', async () => {
  for (const map of [{ ...mapping, database: 'other_owner' }, { ...mapping, sources: [...mapping.sources, ...mapping.sources] }]) {
    const read = narrationTakeReader(scope, {
      readSql: async () => ({ exit_code: 0, result: { rows: [map] } }),
      openFiles() { assert.fail('The database must identify itself before reading Files.'); },
    });
    await assert.rejects(read({ key, owner: database }), /owner map/);
  }
});
