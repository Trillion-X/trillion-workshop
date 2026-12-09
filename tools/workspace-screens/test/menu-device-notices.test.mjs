import assert from 'node:assert/strict';
import test from 'node:test';
import { receiveDeviceNotices } from '../../notifications/show/workspace/menu-device-notices.mjs';

test('the native menu replaces notice snapshots without repeating a toast or opening a notice', () => {
  const records = new Map();
  const asked = [];
  const receive = receiveDeviceNotices({
    emit: (title, row) => records.set(row.id, { title, ...row }),
    forget: id => records.delete(id),
  }, message => asked.push(message));
  const notice = { id: 'told:17', title: 'Invoice ready', body: 'Review the balance', read: false, open: true };
  receive([notice]);
  receive([notice, null]);
  assert.equal(records.size, 1);
  const row = records.get('device-notice:told:17');
  assert.equal(row.toast, false);
  assert.equal(row.read, false);
  assert.deepEqual(asked, []);
  row.actions[0].onAction();
  row.onRead(true);
  assert.deepEqual(asked, [
    { kind: 'open_device_notice', id: 'told:17' },
    { kind: 'read_device_notice', id: 'told:17', read: true },
  ]);
  receive([{ ...notice, read: true }]);
  assert.equal(records.get('device-notice:told:17').read, true);
  receive([]);
  assert.equal(records.size, 0);
});
