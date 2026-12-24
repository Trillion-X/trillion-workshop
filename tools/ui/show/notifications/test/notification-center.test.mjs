// The store: a quiet kind is kept and never counted or popped up; a key updates its one record in place whatever its state;
// a record without a key or a group behaves as before. Runs the real notification-center.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadBundle } from './bundle-for-test.mjs';

const { createNotificationCenter } = await loadBundle(fileURLToPath(new URL('../notification-center.ts', import.meta.url)));

test('a quiet kind is kept in history, never pops up, is never counted and is always read', () => {
  const center = createNotificationCenter({ now: () => 1000 });
  const handle = center.emit('Elestio had a problem', { kind: 'server-warning', group: 'tool', count: 60, since: 100, at: 900 });
  assert.equal(center.history().length, 1);
  assert.equal(center.visible().length, 0, 'a quiet kind never pops up');
  assert.equal(center.unreadCount(), 0, 'a quiet kind never raises the unread count');
  assert.equal(center.get(handle.id).read, true);
  center.setRead(handle.id, false);
  assert.equal(center.get(handle.id).read, true, 'a quiet kind stays read');
  assert.equal(center.unreadCount(), 0);
});

test('an ordinary kind pops up and counts until it is read', () => {
  const center = createNotificationCenter({ now: () => 1000 });
  const handle = center.emit('Ana sent a message', { kind: 'person-message' });
  assert.equal(center.visible().length, 1);
  assert.equal(center.unreadCount(), 1);
  center.setRead(handle.id, true);
  assert.equal(center.unreadCount(), 0);
});

test('a record with a key is updated in place in every state, and the change is news', () => {
  const center = createNotificationCenter({ now: () => 1000 });
  center.emit('Mac agent', { key: 'ai:a1', kind: 'ai-working', running: true, working: true, detail: 'Reading the file' });
  assert.equal(center.history().length, 1);
  center.emit('Mac agent', { key: 'ai:a1', kind: 'ai-idle', running: false, detail: 'Done for now' });
  assert.equal(center.history().length, 1, 'the same row, not a second one');
  const row = center.history()[0];
  assert.equal(row.kind, 'ai-idle');
  assert.equal(row.running, false);
  assert.equal(row.detail, 'Done for now');
  assert.equal(row.visible, true, 'a new state is news and comes back into view');
  assert.equal(center.unreadCount(), 1);
  center.emit('Mac agent', { key: 'ai:a1', kind: 'ai-finished' });
  assert.equal(center.history().length, 1);
  assert.equal(center.history()[0].kind, 'ai-finished');
  assert.equal(center.history()[0].detail, 'Done for now', 'words not given stay as they were');
});

test('a keyed record that was removed is not revived: the next emit with its key makes a new row', () => {
  const center = createNotificationCenter({ now: () => 1000 });
  const first = center.emit('Upload', { key: 'upload:1', kind: 'upload-finished' });
  center.remove(first.id);
  center.emit('Upload', { key: 'upload:1', kind: 'upload-finished' });
  assert.equal(center.history().length, 1);
  assert.notEqual(center.history()[0].id, first.id);
});

test('without a key, two emits are two rows, and a group or a count changes nothing about that', () => {
  const center = createNotificationCenter({ now: () => 1000 });
  center.emit('Same words', { kind: 'person-message' });
  center.emit('Same words', { kind: 'person-message' });
  assert.equal(center.history().length, 2);
  assert.equal(center.history()[0].group, undefined);
  assert.equal(center.history()[0].count, undefined);
});

test('a quiet record stays uncounted when a later change to it says so', () => {
  const center = createNotificationCenter({ now: () => 1000 });
  center.emit('Warning', { key: 'stopped record:x', kind: 'server-warning', group: 'stopped record', count: 1 });
  center.emit('Warning', { key: 'stopped record:x', kind: 'server-warning', group: 'stopped record', count: 2, read: false });
  assert.equal(center.unreadCount(), 0);
  assert.equal(center.history()[0].count, 2);
  assert.equal(center.history()[0].read, true);
});

test('the bell counts rows with a dot, not records: 500 repeats in one row are 1, and two people with one name are 2', () => {
  const center = createNotificationCenter({ now: () => 1000 });
  for (let index = 0; index < 500; index += 1) center.emit('Repeated warning', { kind: 'person-message', group: 'launch room', read: false });
  assert.equal(center.unreadCount(), 1, 'one group row with a dot');
  center.emit('Sam', { kind: 'person-message' });
  center.emit('Sam', { kind: 'person-message' });
  assert.equal(center.unreadCount(), 3, 'two people named Sam are two rows, plus the group');
  center.markAllRead();
  assert.equal(center.unreadCount(), 0);
});
