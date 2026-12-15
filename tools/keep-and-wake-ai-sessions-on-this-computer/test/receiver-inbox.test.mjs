import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { receiverInbox } from '../harness/receiver-inbox.mjs';

test('an unreadable receipt is never overwritten or allowed to strand unrelated events', () => {
  const folder = tempFolder(join(tmpdir(), 'receiver-receipt-'));
  try {
    const inbox = receiverInbox(folder);
    const path = join(folder, 'broken.json');
    const event = { type: 'proof.result', subject_id: 'h_result' };
    inbox.accept('healthy', event);
    for (const raw of ['{', 'null', '{}', '{"state":"pending","event":false}',
      ...[{ attempts: -1 }, { next_at: 'invalid' }, { event: { ...event, event_id: 'other' } }]
        .map(fields => JSON.stringify({ event, state: 'pending', ...fields }))]) {
      writeFileSync(path, raw);
      assert.throws(() => inbox.accept('broken', event));
      assert.equal(readFileSync(path, 'utf8'), raw);
      assert.deepEqual(inbox.pending().map(([id]) => id), ['healthy']);
    }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('a signed event kept before 202 survives restart and is not replayed after completion', () => {
  const folder = tempFolder(join(tmpdir(), 'trillion-receiver-inbox-'));
  try {
    receiverInbox(folder).accept('ev_retry_1', { type: 'handoff.created', subject_id: 'h_1' });
    const afterRestart = receiverInbox(folder);
    assert.equal(afterRestart.pending().length, 1);
    assert.equal(afterRestart.pending()[0][1].event.subject_id, 'h_1');
    afterRestart.accept('ev_retry_1', { type: 'handoff.created', subject_id: 'different' });
    assert.equal(afterRestart.pending()[0][1].event.subject_id, 'h_1');
    afterRestart.done('ev_retry_1');
    assert.deepEqual(receiverInbox(folder).pending(), []);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('failed delivery retries retain their backoff and budget through restart and duplicate events', () => {
  const folder = tempFolder(join(tmpdir(), 'receiver-budget-'));
  let at = new Date('2026-12-04T06:00:00Z');
  const open = () => receiverInbox(folder, { now: () => at, retrySeconds: [5, 30] });
  try {
    const event = { type: 'handoff.finished', subject_id: 'h_result' };
    open().accept('ev_result', event);
    assert.equal(open().begin('ev_result').attempts, 1);
    open().failed('ev_result', 'Recipient exited 7.');
    open().accept('ev_result', event);
    assert.equal(open().begin('ev_result'), null);
    assert.deepEqual(open().pending(), []);
    at = new Date(at.getTime() + 5000);
    assert.equal(open().begin('ev_result').attempts, 2);
    open().failed('ev_result', 'Recipient still unavailable.');
    at = new Date(at.getTime() + 30000);
    assert.equal(open().begin('ev_result').attempts, 3);
    const exhausted = open().failed('ev_result', 'Final allowed attempt failed.');
    assert.equal(exhausted.state, 'failed');
    assert.equal(exhausted.next_at, null);
    assert.equal(exhausted.event.subject_id, 'h_result');
    assert.equal(exhausted.last_error, 'Final allowed attempt failed.');
    at = new Date(at.getTime() + 86_400_000);
    open().accept('ev_result', event);
    assert.equal(open().begin('ev_result'), null);
    assert.deepEqual(open().pending(), []);
    assert.equal(open().read('ev_result').state, 'failed');
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('an interrupted work command cannot be launched again after restart or duplicate delivery', () => {
  const folder = tempFolder(join(tmpdir(), 'receiver-ambiguous-'));
  const open = () => receiverInbox(folder, { retrySeconds: [0, 0] });
  const event = { event_id: 'ambiguous', type: 'handoff.created', subject_id: 'h1' };
  open().accept(event.event_id, event);
  open().begin(event.event_id);
  open().executing(event.event_id);
  const held = open().begin(event.event_id);
  assert.equal(held.state, 'failed');
  assert.equal(held.attempts, 1);
  assert.deepEqual(open().accept(event.event_id, event), held);
  assert.equal(open().begin(event.event_id), null);
  assert.deepEqual(open().pending(), []);
});

test('disappearing during every command cannot create an unbounded restart loop', () => {
  const folder = tempFolder(join(tmpdir(), 'receiver-interrupted-'));
  let at = new Date('2026-12-04T06:00:00Z');
  const open = () => receiverInbox(folder, { now: () => at, retrySeconds: [5] });
  try {
    open().accept('ev_interrupted', { type: 'proof.result', subject_id: 'h_result' });
    assert.equal(open().begin('ev_interrupted').attempts, 1);
    assert.equal(open().begin('ev_interrupted'), null);
    at = new Date(at.getTime() + 5000);
    assert.equal(open().begin('ev_interrupted').attempts, 2);
    at = new Date(at.getTime() + 5000);
    const exhausted = open().begin('ev_interrupted');
    assert.equal(exhausted.state, 'failed');
    assert.match(exhausted.last_error, /stopped during/);
    assert.equal(exhausted.attempts, 2);
    assert.deepEqual(open().pending(), []);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
