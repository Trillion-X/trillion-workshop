// The one typed sync status record from the files' DATA rules: the generic where-sync-stands
// (tools/keep-named-things-in-step-between-places) given sync-files.json `sync_status`, and the tool seam
// (do-work/say-where-file-sync-stands.mjs). Moved from old trillion test/drive-sync-status.test.mjs: the first two tests one
// to one; the two that started the old Drive on its loopback port went with that Drive (the record's reader at GET /?sync and
// the Drives screen are not moved). Dec 7 2026: the state and cause rows are the formula engine's classify rules; the
// custom-state row below is written in that shape, with the same assertion.
import assert from 'node:assert/strict';
import test from 'node:test';
import { causeOf, whereSyncStands as driveSyncStatus } from '../../keep-named-things-in-step-between-places/do-work/where-sync-stands.mjs';
import { sayWhereFileSyncStands, settingsOf as settings } from '../do-work/say-where-file-sync-stands.mjs';

const rules = settings().sync_status;
const at = Date.parse('2026-10-19T10:00:00.000Z');
const feed = (over = {}) => ({ version: 7, reached_at: at, failure: null, ...over });

test('each state comes from the first DATA row whose conditions hold', () => {
  assert.equal(driveSyncStatus({ rules, feed: feed({ version: null, reached_at: null }) }).state, 'starting', 'never answered is not empty');
  const synced = driveSyncStatus({ rules, feed: feed(), writes: { owing: [], conflicts: [], failed: [] } });
  assert.deepEqual({ state: synced.state, version: synced.version, moving: synced.moving, error: synced.error }, { state: 'synced', version: 7, moving: { count: 0, bytes: 0 }, error: null });
  const sending = driveSyncStatus({ rules, feed: feed(), writes: { owing: [{ size: 10 }, { size: 5 }], conflicts: [], failed: [] } });
  assert.deepEqual([sending.state, sending.moving, sending.said], ['syncing', { count: 2, bytes: 15 }, 'Sending 2 saves to Trillion.']);
  assert.equal(driveSyncStatus({ rules, feed: feed(), writes: { owing: [], conflicts: [{}], failed: [{}] } }).state, 'conflict');
  assert.equal(driveSyncStatus({ rules, feed: feed(), writes: { owing: [], conflicts: [], failed: [{}] } }).state, 'error');
  const offline = driveSyncStatus({ rules, feed: feed({ failure: { at: at + 1 } }), writes: { owing: [{ size: 3 }], conflicts: [], failed: [] } });
  assert.equal(offline.state, 'offline');
  assert.deepEqual(offline.error.cause, 'no_network');
  assert.match(offline.said, /cannot reach Trillion\. 1 saves wait/);
  assert.equal(driveSyncStatus({ rules, feed: feed({ failure: { at: at - 1 } }) }).state, 'synced', 'a failure before the last answer is over');
  const custom = { ...rules, states: [{ key: 'quiet', label: 'q', requires: [{ fact: 'moving', op: 'gte', value: 0 }] }] };
  assert.equal(driveSyncStatus({ rules: custom, feed: feed() }).state, 'quiet', 'a new state is a DATA row');
});

test('a failed ask is filed under the cause its status names', () => {
  assert.equal(causeOf(rules, { at }), 'no_network');
  assert.equal(causeOf(rules, { status: 401, at }), 'signed_out');
  assert.equal(causeOf(rules, { status: 507, at }), 'storage_full');
  assert.equal(causeOf(rules, { status: 429, at }), 'busy');
  assert.equal(causeOf(rules, { status: 503, at }), 'trillion_unavailable');
  assert.equal(causeOf(rules, { status: 404, at }), 'refused');
  assert.equal(causeOf(rules, null), null);
});

test('the tool row answers the same record from its input, and a missing feed is refused in words', () => {
  assert.equal(sayWhereFileSyncStands({ feed: feed(), writes: { owing: [{ size: 4 }], conflicts: [], failed: [] } }).state, 'syncing');
  assert.equal(sayWhereFileSyncStands({ feed: { version: null, reached_at: null, failure: null } }).state, 'starting');
  assert.equal(sayWhereFileSyncStands({ feed: feed({ failure: { status: 401, at: at + 1 } }) }).error.cause, 'signed_out');
  assert.throws(() => sayWhereFileSyncStands({}), /Give feed/);
});
