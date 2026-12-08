// The share step on a fake Files door and a fake database read: a listed identity is shared once; an unlisted one shares nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readLessonVideoLinks, LISTED_SQL } from '../do-work/read-lesson-video-links-run.mjs';

const identity = `1f:${'a'.repeat(64)}`;
const use = { purpose: 'members', surface: 'members' };
const base = { database: 'example', identity, use };

function fakeDoor(answer = { url: 'https://files.example/v?sig=x', expires_at: '2026-12-03T12:00:00Z' }) {
  const calls = [];
  return { calls, files: async (operation, input) => { calls.push({ operation, input }); return answer; } };
}
function fakeQuery(rows) {
  const reads = [];
  const run = async (sql, params) => { reads.push({ sql, params }); return { rows }; };
  run.reads = reads;
  return run;
}

test('a listed identity is shared once with the seconds and answers url and expires_at', async () => {
  const door = fakeDoor();
  const runQuery = fakeQuery([{ '?column?': 1 }]);
  const answer = await readLessonVideoLinks({ ...base, seconds: 600 }, { door, runQuery });
  assert.deepEqual(answer, { url: 'https://files.example/v?sig=x', expires_at: '2026-12-03T12:00:00Z' });
  assert.deepEqual(door.calls, [{ operation: 'share_file', input: { name_or_identity: identity, seconds: 600 } }]);
  assert.deepEqual(runQuery.reads, [{ sql: LISTED_SQL, params: [identity] }]);
});

test('seconds default to an hour', async () => {
  const door = fakeDoor();
  await readLessonVideoLinks(base, { door, runQuery: fakeQuery([{}]) });
  assert.equal(door.calls[0].input.seconds, 3600);
});

test('an identity no row lists shares nothing and is refused', async () => {
  const door = fakeDoor();
  await assert.rejects(readLessonVideoLinks(base, { door, runQuery: fakeQuery([]) }), /not a lesson video/);
  assert.equal(door.calls.length, 0);
});

test('a bad identity shape, a missing database and a missing use are refused before any read', async () => {
  const door = fakeDoor();
  const runQuery = fakeQuery([{}]);
  for (const bad of [{ ...base, identity: 'nope' }, { ...base, identity: `1f:${'A'.repeat(64)}` }, { ...base, identity: `1f:${'a'.repeat(63)}` }, { ...base, identity: `/lessons/a.mp4` },
    { identity, use }, { ...base, database: '' }, { database: 'example', identity }]) {
    await assert.rejects(readLessonVideoLinks(bad, { door, runQuery }));
  }
  assert.equal(runQuery.reads.length, 0);
  assert.equal(door.calls.length, 0);
});

test('a door answer without an https url is refused', async () => {
  for (const answer of [{}, { url: 'http://files.example/v' }, { url: 7 }, null]) {
    await assert.rejects(readLessonVideoLinks(base, { door: fakeDoor(answer), runQuery: fakeQuery([{}]) }), /no link/);
  }
});

test('seconds out of range or not whole are refused before any read', async () => {
  const door = fakeDoor();
  const runQuery = fakeQuery([{}]);
  for (const seconds of [59, 86401, 0, -1, 60.5, '3600']) {
    await assert.rejects(readLessonVideoLinks({ ...base, seconds }, { door, runQuery }), /seconds/);
  }
  assert.equal(runQuery.reads.length, 0);
  assert.equal(door.calls.length, 0);
});

test('a file Files will not let go out answers the refusal words and no link', async () => {
  const refused = { code: 'original_input_refused', detail: { words: 'This file was not checked by a workflow. Make or correct it through its workflow, then share it.' } };
  await assert.rejects(readLessonVideoLinks(base, { door: fakeDoor(refused), runQuery: fakeQuery([{}]) }), /no link for the lesson video: This file was not checked by a workflow/);
});
