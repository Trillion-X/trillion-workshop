// Rows: records that repeat (one group) read as one row with the newest title, the sum of their counts, the first and last
// times, and any unread; without a group, records that say the same thing that day are one row; running work is never
// joined; quiet records are told apart from All and named by their place. Runs the real notification-rows.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadBundle } from './bundle-for-test.mjs';

const rows = await loadBundle(fileURLToPath(new URL('../notification-rows.ts', import.meta.url)));
const center = await loadBundle(fileURLToPath(new URL('../notification-center.ts', import.meta.url)));
const day = () => 'Today';

function records(list) {
  // A made-up history, newest first, built by the real store.
  const store = center.createNotificationCenter({ now: () => 10_000 });
  for (const input of list) store.emit(input.title, input);
  return store.history();
}

test('records of one group are one row: newest title, summed count, first and last time, unread if any is', () => {
  const history = records([
    { title: 'Old warning', kind: 'server-warning', group: 'stopped record', count: 2, since: 100, at: 200, read: true },
    { title: 'Middle warning', kind: 'person-message', group: 'stopped record', count: 3, since: 300, at: 400 },
    { title: 'Other person', kind: 'person-message' },
  ]);
  const entries = rows.notificationRowsOf(history, day);
  assert.equal(entries.length, 2);
  const group = entries.find(entry => entry.records.length === 2);
  assert.equal(group.newest.title, 'Middle warning', 'the newest title leads');
  assert.equal(group.count, 5, 'how many times: the repeats added up');
  assert.equal(group.first, 100, 'first: the earliest since');
  assert.equal(group.last, 400, 'last: the latest time');
  assert.equal(group.unread, true, 'any unread record makes the row unread');
  assert.equal(group.grouped, true);
});

test('a group read in full reads every record it holds', () => {
  const history = records([
    { title: 'A', kind: 'person-message', group: 'g' },
    { title: 'B', kind: 'person-message', group: 'g' },
  ]);
  const group = rows.notificationRowsOf(history, day)[0];
  assert.equal(group.unread, true);
  for (const record of group.records) record.read = true;
  assert.equal(rows.notificationRowsOf(history, day)[0].unread, false);
});

test('without a group, records fold only by the thing they are about: a title never joins two people with one name', () => {
  const sameTitle = records([
    { title: 'Sam', kind: 'person-message' },
    { title: 'Sam', kind: 'person-message' },
  ]);
  assert.equal(rows.notificationRowsOf(sameTitle).length, 2, 'two people named Sam are two rows');
  const sameAbout = records([
    { title: 'Desk agent', kind: 'ai-working', about: 'desk' },
    { title: 'Desk agent', kind: 'ai-idle', about: 'desk' },
  ]);
  const entries = rows.notificationRowsOf(sameAbout);
  assert.equal(entries.length, 1, 'the same thing it is about is one row');
  assert.equal(entries[0].count, 2);
});

test('a single record with no group and no repeats is its own plain row', () => {
  const entries = rows.notificationRowsOf(records([{ title: 'Alone', kind: 'person-message' }]), day);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].grouped, false);
  assert.equal(entries[0].count, 1);
});

test('one server record that stands for many repeats is a row that opens its single records', () => {
  const entries = rows.notificationRowsOf(records([{ title: 'Warning', kind: 'server-warning', group: 'tool', count: 60, since: 1, at: 9 }]), day);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].count, 60);
  assert.equal(entries[0].grouped, true);
  assert.equal(entries[0].records.length, 1);
});

test('running work is never joined, even when it shares a group', () => {
  const entries = rows.notificationRowsOf(records([
    { title: 'Transfer', kind: 'transfer', group: 'move', running: true, progress: { value: 0.2 } },
    { title: 'Transfer', kind: 'transfer', group: 'move', running: true, progress: { value: 0.6 } },
  ]), day);
  assert.equal(entries.length, 2);
});

test('the main history leaves quiet kinds out, and a quiet kind is named by its place', () => {
  const history = records([
    { title: 'Person', kind: 'person-message' },
    { title: 'Warning', kind: 'server-warning', group: 'tool', count: 4 },
  ]);
  const main = rows.mainRecordsOf(history);
  assert.deepEqual(main.map(record => record.title), ['Person']);
  assert.equal(rows.placeOfRecord(history.find(record => record.kind === 'server-warning'), 'Quiet'), 'Servers');
  assert.equal(rows.placeOfRecord(history.find(record => record.kind === 'person-message'), 'Quiet'), null);
});

test('a quiet filter is offered only while something is in it, once per name', () => {
  assert.deepEqual(rows.quietPlaceNames([], 'Quiet'), []);
  const history = records([
    { title: 'Warning one', kind: 'server-warning', group: 'tool' },
    { title: 'Warning two', kind: 'server-warning', group: 'again record' },
    { title: 'Person', kind: 'person-message' },
  ]);
  assert.deepEqual(rows.quietPlaceNames(history, 'Quiet'), ['Servers']);
});

test('repeats are at least once and a missing time is the time the record was made', () => {
  const [record] = records([{ title: 'Plain', kind: 'person-message' }]);
  assert.equal(rows.repeatsOf({ ...record, count: 0 }), 1);
  assert.equal(rows.lastAt(record), record.createdAt);
  assert.equal(rows.firstAt(record), rows.lastAt(record));
});

test('within a day the rows whose kind needs the person come first; the rest keep their order', () => {
  const history = records([
    { title: 'Claude finished', kind: 'ai-finished', at: 3000 },
    { title: 'Codex needs you', kind: 'ai-needs-you', at: 1000 },
  ]);
  assert.deepEqual(rows.notificationRowsOf(history).map(entry => entry.newest.title), ['Codex needs you', 'Claude finished']);
});

test('days stay newest first: a needs-you row of an older day does not jump above a newer day', () => {
  const history = records([
    { title: 'Codex needs you', kind: 'ai-needs-you', at: 86400000 },
    { title: 'Claude finished', kind: 'ai-finished', at: 259200000 },
  ]);
  assert.deepEqual(rows.notificationRowsOf(history).map(entry => entry.newest.title), ['Claude finished', 'Codex needs you']);
});

// The same answers as the Mac list's (NoticeListing.swift now).
test('going on now: what waits on the person first, then the work being done, then the work that says how far it is', () => {
  const entries = rows.notificationRowsOf(records([
    { title: 'Uploading', kind: 'transfer', running: true, progress: { value: .4 }, at: 6000 },
    { title: 'Working', kind: 'ai-working', running: true, at: 5000 },
    { title: 'Said something', kind: 'ai-said', at: 4000 },
    { title: 'Asking', kind: 'ai-needs-you', at: 3000 },
    { title: 'Asked, and seen', kind: 'ai-needs-you', at: 2000, read: true },
    { title: 'Also working', kind: 'ai-working', running: true, at: 1000 },
  ]));
  assert.deepEqual(rows.rowsGoingOnNow(entries).map(entry => entry.newest.title), ['Asking', 'Working', 'Also working', 'Uploading']);
});
