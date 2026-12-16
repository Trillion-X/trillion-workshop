// The Media screen's one suggestion (read-data/media-next-edit.mjs). Ports every case of the older repository's
// test/media-library.test.mjs (at its worker-retire tag) that ran the owner itself: its choices of three
// playable unused recordings, Another, Not now, started, the bounded started history, a pursuit and a scorer, the
// zero/one/two-recording boundaries, destinations and every choice that makes it choose again, and the fallbacks when a
// private source fails. The old tests read their rows out of the retired Worker's database; these hand the owner the
// same rows as data through its `readLibrary`, which is how the owner takes them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { candidateText, dayOf, describePick, makeMediaNextEdit, pickCandidates, pickDestinations, rankPicks } from '../read-data/media-next-edit.mjs';
import settings from '../read-data/media-next-edit.json' with { type: 'json' };

const DAY = 86_400_000;
const NOW = new Date(2026, 8, 30, 12).getTime();
const drive = index => `drive-${index}`;

// One library row, as the screen's library read gives it to the owner.
const recording = (index, { stored = true, duration = 90, edits = 0 } = {}) => ({
  identity: drive(index), file: drive(index), name: `boundary-${index}.mp4`, title: `Boundary clip ${index}`, media_kind: 'video', media_type: 'video/mp4',
  stored, duration, edits, words: 60, captured_ms: NOW - index * DAY, bytes: `bytes/${drive(index)}`,
});

// A library that answers its revision as unchanged when it is asked about the revision it holds, and records each read.
function library(rows, revision = 'one') {
  const reads = [];
  return { reads, readLibrary: async known => { reads.push(known); return known === revision ? { revision, unchanged: true } : { revision, rows }; } };
}

function owner({ rows = [], config = settings, pursuits = async () => [], readSaid = async () => ({}), score = async () => { throw new Error('no scorer'); }, destinations, now = () => NOW } = {}) {
  let state = null;
  const held = library(rows);
  const next = makeMediaNextEdit({ config, readLibrary: held.readLibrary, readSaid, pursuits, score, readState: () => state, writeState: value => { state = value; }, destinations, now });
  return { next, held, state: () => state };
}

const ids = shown => shown.pick.clips.map(clip => clip.identity);

test('the suggestion uses three playable, unused recordings of known length, newest first, and says only what was measured', async () => {
  const rows = [...Array.from({ length: 7 }, (_, index) => recording(index + 1)), recording(8, { edits: 1 }), recording(9, { stored: false }), recording(10, { duration: 0 })];
  const shown = await owner({ rows }).next.read();
  assert.equal(shown.state, 'ready');
  assert.equal(shown.pick.title, 'Make a YouTube video from these 3 clips');
  assert.deepEqual(ids(shown), [drive(1), drive(2), drive(3)]);
  assert.equal(shown.pick.clips[0].bytes, `bytes/${drive(1)}`);
  assert.match(shown.pick.reason, /^4 min 30 s together · you speak in each · filmed Sep \d+ to Sep \d+ · none used yet$/);
  assert.equal(shown.count, 2);
});

test('without words, capture times or a pursuit the reason claims none of them', async () => {
  const rows = Array.from({ length: 3 }, (_, index) => ({ ...recording(index + 1), words: 0, captured_ms: null }));
  const shown = await owner({ rows }).next.read();
  assert.equal(shown.pick.reason, '4 min 30 s together · none used yet');
});

test('Another moves to the next set, Not now holds for the day, and a started edit leaves its recordings out', async () => {
  const { next } = owner({ rows: Array.from({ length: 9 }, (_, index) => recording(index + 1)) });
  assert.deepEqual(ids(await next.act({ action: 'another' })), [drive(4), drive(5), drive(6)]);
  const started = await next.act({ action: 'started', identities: [drive(1), drive(2), drive(3)] });
  assert.deepEqual(ids(started), [drive(4), drive(5), drive(6)]);
  assert.equal(started.count, 2);
  assert.equal((await next.act({ action: 'not-now' })).state, 'not-now');
});

test('Another after the last set comes back to the first, and an unknown action is refused in words', async () => {
  const { next } = owner({ rows: Array.from({ length: 6 }, (_, index) => recording(index + 1)) });
  await next.act({ action: 'another' });
  assert.deepEqual(ids(await next.act({ action: 'another' })), [drive(1), drive(2), drive(3)]);
  await assert.rejects(next.act({ action: 'delete' }), /Choose Another, Not now, a destination, or start the edit/);
  await assert.rejects(next.act({ action: 'destination' }), /Choose Another/);
});

test('a full started-history cache key follows its identities and reuses an unchanged semantic set', async () => {
  const rows = Array.from({ length: 1_010 }, (_, index) => ({
    identity: `clip-${String(index).padStart(4, '0')}`, media_kind: 'video', stored: true, duration: 90, edits: 0, words: 60, captured_ms: NOW - index,
  }));
  let state = { started: rows.slice(0, 1_000).map(row => row.identity) };
  let fullReads = 0;
  const next = makeMediaNextEdit({
    readLibrary: async known => {
      if (known) return { revision: 'steady-library', unchanged: true };
      fullReads += 1;
      return { revision: 'steady-library', rows };
    },
    readSaid: async () => ({}), pursuits: async () => [], score: async () => null,
    readState: () => state, writeState: value => { state = value; }, now: () => NOW,
  });
  const first = await next.read();
  const suggested = ids(first);
  assert.deepEqual(suggested, ['clip-1000', 'clip-1001', 'clip-1002']);
  const afterStart = await next.act({ action: 'started', identities: suggested });
  const afterIds = ids(afterStart);
  assert.deepEqual(afterIds, ['clip-0000', 'clip-0001', 'clip-0002'], 'clips evicted by the bounded history become eligible again');
  assert.equal(afterIds.some(id => suggested.includes(id)), false, 'the same-sized history invalidates and excludes newly started clips');
  assert.equal(state.started.length, 1_000);
  assert.equal(fullReads, 2, 'one full read rebuilds after the effective set changes');
  state = { ...state, started: [...state.started].reverse() };
  await next.read();
  assert.equal(fullReads, 2, 'reordering the same semantic set reuses the cached suggestion');
});

test('with a pursuit and a scorer, the suggestion names the pursuit and follows its scores', async () => {
  const favoured = new Set([drive(4), drive(5), drive(6)]);
  const score = async ({ criteria }) => ({ ranked: Object.keys(criteria).map(id => ({ id, probability: favoured.has(id) ? 0.3 : 0.01 })) });
  const shown = await owner({ rows: Array.from({ length: 6 }, (_, index) => recording(index + 1)), pursuits: async () => [{ id: 'p', title: 'Teach the serve', status: 'active' }], score }).next.read();
  assert.deepEqual(ids(shown).sort(), [...favoured].sort());
  assert.match(shown.pick.reason, /^Closest to “Teach the serve” · /);
});

test('with no pursuit and no scorer, as the screen runs it, the ranking shares the pursuit weight over the other measures', async () => {
  const rows = Array.from({ length: 3 }, (_, index) => recording(index + 1));
  const withoutScorer = makeMediaNextEdit({ readLibrary: library(rows).readLibrary, readSaid: async () => ({}), pursuits: async () => [], readState: () => ({}), writeState: () => {}, now: () => NOW });
  const shown = await withoutScorer.read();
  assert.equal(shown.state, 'ready');
  assert.doesNotMatch(shown.pick.reason, /Closest to/);
  const format = settings.formats.find(row => row.id === settings.default_format);
  const [set] = rankPicks({ candidates: pickCandidates(rows), config: settings, format, now: NOW });
  const weights = settings.weights;
  const share = weights.pursuit / 3;
  const first = set[0];
  const expected = (weights.words + share) * 0.5 + (weights.length + share) * 1 + (weights.recency + share) * Math.pow(0.5, 1 / settings.recency_half_life_days);
  assert.ok(Math.abs(first.score - expected) < 1e-9);
});

test('zero, one and two eligible recordings read no pursuit, transcript or scorer', async () => {
  assert.equal(settings.clips_per_pick, 3, 'this witnesses the actual three-clip format');
  const unused = async () => { throw new Error('An unused private source was entered.'); };
  for (const count of [0, 1, 2]) {
    const rows = [...Array.from({ length: count }, (_, index) => recording(index + 1)), recording(80, { edits: 1 }), recording(81, { stored: false }), recording(82, { duration: 0 })];
    const { next } = owner({ rows, pursuits: unused, readSaid: unused, score: unused });
    assert.deepEqual(await next.read(), { destination: null, destinations: [], state: 'nothing-unused', candidates: count });
  }
});

test('an explicit one-clip format keeps the exact two-candidate scoring boundary', async () => {
  const config = { ...settings, clips_per_pick: 1 };
  const trace = [];
  const one = owner({ rows: [recording(1)], config, pursuits: async () => { trace.push('pursuits'); return []; } });
  const first = await one.next.read();
  assert.equal(first.state, 'ready'); assert.equal(first.pick.clips.length, 1); assert.deepEqual(trace, []);
  const two = owner({
    rows: [recording(1), recording(2)], config,
    pursuits: async () => { trace.push('pursuits'); return [{ id: 'p', title: 'A real fixture pursuit', status: 'active' }]; },
    readSaid: async () => { trace.push('said'); return {}; },
    score: async question => { trace.push('score'); return { ranked: Object.keys(question.criteria).map((id, index) => ({ id, probability: index + 1 })) }; },
  });
  const shown = await two.next.read();
  assert.equal(shown.state, 'ready'); assert.equal(shown.pick.clips[0].identity, drive(2));
  assert.deepEqual(trace, ['pursuits', 'said', 'score']);
  assert.match(shown.pick.reason, /^Closest to “A real fixture pursuit” · /);
});

test('scoring keeps statuses, order, destinations and every choice that makes it choose again', async () => {
  let clock = NOW;
  const trace = [];
  const known = [
    { id: 'archived', title: 'Archived', status: 'archived' }, { id: 'ended', title: 'Ended', status: 'ended' },
    { id: 'active', title: 'Active aim', status: 'active' }, { id: 'unclear', title: 'Teach the serve', after: 'A repeatable toss', status: 'unclear' },
    { id: 'implicit', title: 'Implicitly active' },
  ];
  const favoured = new Set([drive(4), drive(5), drive(6)]);
  const rows = [...Array.from({ length: 6 }, (_, index) => recording(index + 1)), recording(80, { edits: 1 }), recording(81, { stored: false }), recording(82, { duration: 0 })];
  const f = owner({
    rows, now: () => clock,
    pursuits: async () => { trace.push(['pursuits']); return known; },
    readSaid: async identities => { trace.push(['said', [...identities]]); return Object.fromEntries(identities.map(identity => [identity, 'we start the serve with the toss'])); },
    destinations: async () => [
      { id: 'short', label: 'Shorts', capabilities: ['video', 'reel'] },
      { id: 'long', label: 'Channel', capabilities: ['video', 'thumbnail'] },
      { id: 'audio', label: 'Audio only', capabilities: ['audio'] },
    ],
    score: async question => {
      trace.push(['score', question]);
      return question.instructions === settings.questions.pursuit ? { choice: 'unclear' }
        : { ranked: Object.keys(question.criteria).map(id => ({ id, probability: favoured.has(id) ? 0.9 : 0.01 })) };
    },
  });
  const reads = () => trace.filter(row => row[0] === 'pursuits').length;
  const first = await f.next.read();
  assert.equal(first.state, 'ready'); assert.equal(first.pick.format.id, 'short_video');
  assert.deepEqual(first.destinations.map(row => row.id), ['short', 'long']);
  assert.deepEqual(ids(first), [drive(4), drive(5), drive(6)]);
  assert.match(first.pick.reason, /^Closest to “Teach the serve” · /); assert.equal(first.count, 2);
  assert.deepEqual(trace.map(row => row[0]), ['pursuits', 'score', 'said', 'score']);
  assert.deepEqual(Object.keys(trace[1][1].criteria), ['active', 'unclear', 'implicit']);
  assert.equal(trace[1][1].state, 'Short video for Shorts');
  assert.equal(trace[3][1].state, 'Teach the serve. A repeatable toss');
  assert.match(trace[3][1].criteria[drive(1)], /^Boundary clip 1\. we start the serve/);
  const another = await f.next.act({ action: 'another' });
  assert.deepEqual(ids(another), [drive(1), drive(2), drive(3)]); assert.equal(reads(), 1);
  assert.ok(f.held.reads.slice(1).every(known => known === 'one'), 'Another asks only whether the library changed');
  const long = await f.next.act({ action: 'destination', id: 'long' });
  assert.equal(long.pick.format.id, 'youtube_video'); assert.equal(long.destination.id, 'long'); assert.equal(long.index, 0); assert.equal(reads(), 2);
  assert.equal(trace.filter(row => row[0] === 'score' && row[1].instructions === settings.questions.pursuit).at(-1)[1].state, 'YouTube video for Channel');
  assert.equal((await f.next.act({ action: 'not-now' })).state, 'not-now');
  const beforeDismissedRead = f.held.reads.length;
  assert.equal((await f.next.read()).state, 'not-now'); assert.equal(f.held.reads.length, beforeDismissedRead); assert.equal(reads(), 2);
  clock += DAY;
  const tomorrow = await f.next.read(); assert.equal(tomorrow.state, 'ready'); assert.equal(reads(), 3);
  const started = await f.next.act({ action: 'started', identities: ids(tomorrow) });
  assert.deepEqual(ids(started), [drive(1), drive(2), drive(3)]); assert.equal(reads(), 4);
  const exhausted = await f.next.act({ action: 'started', identities: ids(started) });
  assert.equal(exhausted.state, 'nothing-unused'); assert.equal(exhausted.candidates, 0); assert.equal(reads(), 4, 'a changed started set with no shortlist cannot read unused pursuits');
});

test('a private-source error keeps the unscored or title-only fallback', async () => {
  for (const mode of ['pursuits', 'pursuit-score', 'said', 'clip-score']) {
    const trace = [];
    const known = [{ id: 'p', title: 'Teach the serve', status: 'active' }, ...(mode === 'pursuit-score' ? [{ id: 'other', title: 'Another aim', status: 'active' }] : [])];
    const f = owner({
      rows: Array.from({ length: 6 }, (_, index) => recording(index + 1)),
      pursuits: async () => { trace.push('pursuits'); if (mode === 'pursuits') throw new Error('Private pursuits unavailable.'); return known; },
      readSaid: async () => { trace.push('said'); if (mode === 'said') throw new Error('Private transcript unavailable.'); return {}; },
      score: async question => {
        trace.push('score');
        if (mode === 'pursuit-score' || mode === 'clip-score') throw new Error('Private scorer unavailable.');
        assert.equal(question.criteria[drive(1)], 'Boundary clip 1', 'a failed transcript keeps actual titles only');
        return { ranked: Object.keys(question.criteria).map(id => ({ id, probability: [drive(4), drive(5), drive(6)].includes(id) ? 0.9 : 0.01 })) };
      },
    });
    const shown = await f.next.read(); assert.equal(shown.state, 'ready');
    const scored = mode === 'said';
    assert.deepEqual(ids(shown), (scored ? [4, 5, 6] : [1, 2, 3]).map(drive));
    assert.equal(shown.pick.reason.startsWith('Closest to “Teach the serve”'), scored);
    assert.deepEqual(trace, mode === 'pursuits' ? ['pursuits'] : mode === 'pursuit-score' ? ['pursuits', 'score'] : ['pursuits', 'said', 'score']);
  }
});

test('a destination takes the format its capabilities name, and one that cannot take a video offers none', () => {
  const choices = pickDestinations([
    { id: 'a', label: 'A', capabilities: ['video', 'reel'] }, { id: 'b', label: 'B', capabilities: ['video', 'thumbnail'] },
    { id: 'c', label: 'C', capabilities: ['video'] }, { id: 'd', label: 'D', capabilities: ['audio'] }, { id: 'e', label: 'E' },
  ]);
  assert.deepEqual(choices.map(row => [row.id, row.format_id]), [['a', 'short_video'], ['b', 'youtube_video'], ['c', 'short_video']]);
  assert.deepEqual(pickDestinations(undefined), []);
});

test('with the screen\'s own destinations (none), the card offers no destination and keeps the default format', async () => {
  const shown = await owner({ rows: [1, 2, 3].map(index => recording(index)), destinations: async () => [] }).next.read();
  assert.equal(shown.destination, null); assert.deepEqual(shown.destinations, []);
  assert.equal(shown.pick.format.id, settings.default_format); assert.equal(shown.pick.destination, null);
});

test('a candidate is a stored video of known length no edit uses and none just started; its text and day are plain', () => {
  const rows = [recording(1), recording(2, { stored: false }), recording(3, { duration: 0 }), recording(4, { edits: 2 }), { ...recording(5), media_kind: 'audio' }, { ...recording(6), identity: undefined }];
  assert.deepEqual(pickCandidates(rows).map(row => row.identity), [drive(1)]);
  assert.deepEqual(pickCandidates([recording(1), recording(2)], new Set([drive(1)])).map(row => row.identity), [drive(2)]);
  assert.equal(candidateText({ title: ' A title ', name: 'n' }, ' said words ', 500), 'A title. said words');
  assert.equal(candidateText({ title: null, name: 'file.mp4' }, '', 500), 'file.mp4');
  assert.equal(candidateText({ title: 'x'.repeat(600) }, 'y', 500).length, 500);
  assert.equal(dayOf(new Date(2026, 0, 5, 23, 59).getTime()), '2026-01-05');
  const picked = describePick({ set: rankPicks({ candidates: [recording(1), recording(2), recording(3)], config: settings, format: settings.formats[1], now: NOW })[0], format: settings.formats[1] });
  assert.equal(picked.title, 'Make a Short video from these 3 clips');
});
