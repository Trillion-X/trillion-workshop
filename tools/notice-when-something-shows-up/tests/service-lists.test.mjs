// The service-lists leaf over a stand-in service: the first read tells nothing, a new thing is told added, a changed
// one changed, a missing one removed only when the list is whole, a refused tell is told again, pages are followed,
// and the credential goes only into the header the row names. Made-up rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { at, compare, itemsAt, kindsOf, readList, readSettings, watchForTransitions } from '../do-work/mechanisms/service-lists.mjs';

const ROW = { where: 'my-bookings', request: { url: 'https://bookings.example.com/api/bookings', headers: { Authorization: 'Bearer {credential}' } },
  shape: { items: 'data', place: { value: 'booking' }, key: 'id', at: 'updated_at', at_unit: 'iso' }, list_is_whole: true, look_again_seconds: 3600 };
const booking = (id, status = 'confirmed', updated = '2026-11-18T20:00:00Z') => ({ id, status, updated_at: updated });

function service(pages) {
  const asked = [];
  let answer = pages;
  return {
    asked, set: (next) => { answer = next; },
    fetch: async (url, options) => { asked.push({ url, options }); const page = typeof answer === 'function' ? answer(url) : answer; return { ok: true, status: 200, json: async () => page }; },
  };
}

test('the credential goes only into the header the row names, and pages are followed', async () => {
  const stand = service((url) => (url.endsWith('page=2') ? { data: [booking(2)] } : { data: [booking(1)], next: 'https://bookings.example.com/api/bookings?page=2' }));
  const own = readSettings({ ...ROW, shape: { ...ROW.shape, next: 'next' } });
  const { items } = await readList(own, 'made-up-token', stand.fetch);
  assert.deepEqual(items.map((item) => item.id), [1, 2]);
  assert.equal(stand.asked[0].options.headers.Authorization, 'Bearer made-up-token');
  assert.equal(stand.asked.length, 2);
});

test('added, changed and removed are told from the compare; removed only for a whole list', () => {
  const own = readSettings(ROW);
  const first = compare({ own, seen: {}, items: [booking(1), booking(2)], whole: true }).now;
  const { changes } = compare({ own, seen: first, items: [booking(1, 'cancelled', '2026-11-18T21:00:00Z'), booking(3, 'confirmed', '2026-11-18T21:30:00Z')], whole: true });
  assert.deepEqual(changes.map((one) => [one.detail.key, one.detail.change]).sort(), [['1', 'changed'], ['2', 'removed'], ['3', 'added']]);
  const part = compare({ own: readSettings({ ...ROW, list_is_whole: false }), seen: first, items: [booking(1)], whole: false });
  assert.deepEqual(part.changes, []);
});

test('the first read tells nothing; the next tells what changed; a refused tell is told again', async () => {
  const stand = service({ data: [booking(1)] });
  const told = [];
  let refuse = 1;
  let kept = null;
  let reads = 0;
  const control = new AbortController();
  const done = watchForTransitions({ ...ROW, look_again_seconds: 1 }, {
    credential: 'made-up-token', fetch: async (...args) => { reads += 1; if (reads === 2) stand.set({ data: [booking(1), booking(4, 'confirmed', '2026-11-18T22:00:00Z')] }); if (reads >= 4) control.abort(); return stand.fetch(...args); },
    signal: control.signal, keepState: async (state) => { kept = state; },
    onTransition: async (transition) => { if (refuse-- > 0) return false; told.push(transition); return true; },
  });
  await done;
  assert.deepEqual(told.map((one) => [one.detail.key, one.detail.change, one.detail.place, one.detail.where]), [['4', 'added', 'booking', 'my-bookings']]);
  assert.ok(kept.seen['4']);
});

// Made-up booking-kind rules of the shape a booking waiter row gives; the kind words are any a workflow's fires_when reads.
const KINDS = [
  { change: 'added', lacks: 'cancelled_at', kinds: ['a-booking-made'] },
  { change: 'changed', kinds: ['a-booking-moved'] },
  { has: 'cancelled_at', kinds: ['a-booking-moved'] },
  { change: 'removed', kinds: ['a-booking-moved'] },
];

test('each change is labelled by the row rules over the whole thing, and only the carried paths travel', () => {
  const own = readSettings({ ...ROW, shape: { ...ROW.shape, at: ['cancelled_at', 'updated_at'], kinds: KINDS, carry: ['id', 'email', 'starts_at', 'cancelled_at'] } });
  const big = (id, extra = {}) => ({ ...booking(id), email: `b${id}`, starts_at: '2026-11-20T15:00:00Z', cancelled_at: null, questions: 'x'.repeat(4000), ...extra });
  const first = compare({ own, seen: {}, items: [big(1), big(2)], whole: true }).now;
  const { changes } = compare({ own, seen: first, whole: true,
    items: [big(1, { cancelled_at: '2026-11-18T23:00:00Z' }), big(3)] });
  const by = Object.fromEntries(changes.map((one) => [one.detail.key, one.detail]));
  assert.equal(by['3'].kinds, JSON.stringify(['a-booking-made']));
  assert.equal(by['1'].kinds, JSON.stringify(['a-booking-moved']));
  assert.equal(by['1'].at, '2026-11-18T23:00:00.000Z', 'a cancel is told at its cancelled_at');
  assert.equal(by['2'].kinds, JSON.stringify(['a-booking-moved']));
  assert.deepEqual(JSON.parse(by['3'].after), { id: 3, email: 'b3', starts_at: '2026-11-20T15:00:00Z', cancelled_at: null });
  assert.equal(compare({ own: readSettings(ROW), seen: {}, items: [big(4)], whole: false }).changes[0].detail.after, null, 'without carry a thing over 1,000 bytes is not carried');
  const renamed = readSettings({ ...ROW, tell_what_is_there_at_first: true, shape: { ...ROW.shape, carry: { starts_at: 'event.start_time', email: ['invitee.email', 'email'] } } });
  const [one] = compare({ own: renamed, seen: {}, whole: false, items: [{ id: 5, event: { start_time: '2026-11-21T10:00:00Z' }, email: 'b5', questions: 'x'.repeat(4000) }] }).changes;
  assert.deepEqual(JSON.parse(one.detail.after), { starts_at: '2026-11-21T10:00:00Z', email: 'b5' }, 'a service field is carried under the name its readers read');
});

test('no rule that holds gives no kinds, and a booking made already cancelled is not a booking made', () => {
  assert.equal(kindsOf(undefined, 'added', {}), null);
  assert.equal(kindsOf([{ change: 'removed', kinds: ['x'] }], 'added', {}), null);
  assert.equal(kindsOf(KINDS, 'added', { cancelled_at: '2026-11-18T23:00:00Z' }), JSON.stringify(['a-booking-moved']));
});

test('with print, a field that moves on every read does not tell a thing as changed; a named field does', () => {
  const post = (id, views, text = 'made-up words') => ({ id, text, views, updated_at: '2026-11-21T19:00:00Z' });
  const own = readSettings({ ...ROW, list_is_whole: false, shape: { ...ROW.shape, print: ['id', 'text'] } });
  const first = compare({ own, seen: {}, items: [post(1, 10), post(2, 10)], whole: false }).now;
  assert.deepEqual(compare({ own, seen: first, items: [post(1, 99), post(2, 500)], whole: false }).changes, [], 'views moved, nothing told');
  const { changes } = compare({ own, seen: first, items: [post(1, 99, 'edited words'), post(3, 1)], whole: false });
  assert.deepEqual(changes.map((one) => [one.detail.key, one.detail.change]).sort(), [['1', 'changed'], ['3', 'added']]);
  const whole = readSettings({ ...ROW, list_is_whole: false });
  assert.equal(compare({ own: whole, seen: compare({ own: whole, seen: {}, items: [post(1, 10)], whole: false }).now, items: [post(1, 11)], whole: false }).changes.length, 1, 'without print the whole thing is the fingerprint');
});

// A list kept inside another list (each Instagram post's comments, each comment's replies) is read as one flat list:
// a path's `*` step gathers from each member, and `shape.items` may name several paths whose lists are joined.
// Dec 4 2026: the keyword DM had to notice each new comment and reply as its own fact, and the account's answer holds
// comments inside posts and replies inside comments.
const NESTED = { result: { data: { data: [
  { id: 'post-1', comments: { data: [
    { id: 'c1', text: 'SWING', replies: { data: [{ id: 'r1', text: 'swing too' }, { id: 'r2', text: 'nice' }] } },
    { id: 'c2', text: 'nice video' },
  ] } },
  { id: 'post-2' },
  { id: 'post-3', comments: { data: [{ id: 'c3', text: 'Swing', replies: { data: [] } }] } },
] } } };

test('a * step reads a list inside a list as one flat list', () => {
  assert.deepEqual(at(NESTED, 'result.data.data.*.comments.data').map((c) => c.id), ['c1', 'c2', 'c3']);
  assert.deepEqual(at(NESTED, 'result.data.data.*.comments.data.*.replies.data').map((c) => c.id), ['r1', 'r2']);
  assert.deepEqual(at(NESTED, 'result.data.data.*.id'), ['post-1', 'post-2', 'post-3']);
});

test('a * step on anything but a list finds nothing, and a plain path is read as before', () => {
  assert.equal(at({ a: { b: 1 } }, 'a.*.b'), undefined);
  assert.equal(at(NESTED, 'result.data.data.0.id'), 'post-1');
  assert.equal(at({ a: null }, 'a.b'), undefined);
  assert.equal(at({ a: 1 }, ['missing', 'a']), 1);
});

test('items given as several paths are read in order and joined', () => {
  const items = itemsAt(NESTED, ['result.data.data.*.comments.data', 'result.data.data.*.comments.data.*.replies.data']);
  assert.deepEqual(items.map((c) => c.id), ['c1', 'c2', 'c3', 'r1', 'r2']);
  assert.equal(itemsAt(NESTED, ['result.data.data.*.comments.data', 'result.nothing']), undefined);
});

test('a reader tool answer with nested comments is told one change per new comment or reply', async () => {
  const own = readSettings({ where: 'instagram', request: { tool: { name: 'tool:run-a-composio-action', input: {} } },
    shape: { items: ['result.data.data.*.comments.data', 'result.data.data.*.comments.data.*.replies.data'],
      place: { value: 'comment' }, key: 'id', print: ['id', 'text'] }, list_is_whole: false });
  const { items } = await readList(own, null, undefined, async () => NESTED);
  const first = compare({ own, seen: {}, items, whole: false });
  assert.deepEqual(first.changes.map((c) => c.key).sort(), ['c1', 'c2', 'c3', 'r1', 'r2']);
  const later = { result: { data: { data: [...NESTED.result.data.data, { id: 'post-4', comments: { data: [{ id: 'c4', text: 'SWING', replies: { data: [{ id: 'r4', text: 'me too swing' }] } }] } }] } } };
  const { items: again } = await readList(own, null, undefined, async () => later);
  const next = compare({ own, seen: first.now, items: again, whole: false });
  assert.deepEqual(next.changes.map((c) => c.key).sort(), ['c4', 'r4']);
});
