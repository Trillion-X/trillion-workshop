// The answer on a fake database read: each clip's cut and stills are answered at the site's own published addresses
// (/published-clips/<hex>...), which the site serves from its store; no Files call and no share is made.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readPublishedClips } from '../do-work/read-published-clips-run.mjs';

const hex = char => char.repeat(64);
const name = char => `/published-clips/${hex(char)}.mp4`;

// A door that records any Files call: the reader must make none.
function watchedDoor() {
  const calls = [];
  return { calls, files: async (operation, input) => { calls.push({ operation, input }); return {}; } };
}

const rows = [
  { id: 'record:recording-moment:clip-a', moment: 'comparison', kind: 'comparison', aspect: '16x9', cut: `1f:${hex('a')}`, picture: null, published_file_name: name('a'), captured_day: '2026-11-01', extra: { kind: 'comparison', pair: { left: { person: 'Learner A', day: '2026-10-01' }, right: { person: 'Learner A', day: '2026-11-01' } } } },
  { id: 'record:recording-moment:clip-e', moment: 'reel', kind: 'reel', aspect: '9x16', cut: `1f:${hex('e')}`, picture: null, published_file_name: name('e'), captured_day: '2026-11-02', extra: { kind: 'reel', aspect: '9x16' } },
];

test('each clip is answered at its published addresses, and no share is made', async () => {
  const door = watchedDoor();
  const answer = await readPublishedClips({ database: 'example', use: { purpose: 'members', surface: 'members-page' } }, { door, runQuery: async () => ({ rows }) });
  assert.equal(door.calls.length, 0, 'no Files call, so no share');
  assert.equal(answer.clips[0].cut_url, name('a'));
  assert.equal(answer.clips[0].pair.left.picture_url, `/published-clips/${hex('a')}-left.jpg`);
  assert.equal(answer.clips[0].pair.right.picture_url, `/published-clips/${hex('a')}-right.jpg`);
  assert.equal(answer.clips[0].pair.left.cut_url, undefined, 'a side carries its still, not a video');
  assert.equal(answer.clips[1].picture_url, `/published-clips/${hex('e')}.jpg`, 'a reel answers its cover, <hex>.jpg');
});

test('the answer carries no identity', async () => {
  const answer = await readPublishedClips({ database: 'example', use: { purpose: 'publish', surface: 'site' } }, { runQuery: async () => ({ rows }) });
  assert.equal(JSON.stringify(answer).includes('1f:'), false);
});

test('a row whose published name is not a published file is left out', async () => {
  const odd = { ...rows[1], id: 'record:recording-moment:odd', published_file_name: '/elsewhere/secret.mp4' };
  const answer = await readPublishedClips({ database: 'example', use: { purpose: 'publish', surface: 'site' } }, { runQuery: async () => ({ rows: [odd, rows[1]] }) });
  assert.deepEqual(answer.clips.map(clip => clip.id), ['record:recording-moment:clip-e']);
});

test('the request must name the database and the use', async () => {
  await assert.rejects(readPublishedClips({ use: { purpose: 'publish', surface: 'site' } }, { runQuery: async () => ({ rows }) }), /database/);
  await assert.rejects(readPublishedClips({ database: 'example', purpose: 'publish', surface: 'site' }, { runQuery: async () => ({ rows }) }), /use/);
});
