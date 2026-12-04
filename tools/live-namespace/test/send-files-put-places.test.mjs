// The machine's send queue has 12 PUT places by default: one PUT stream moves under 1 MB/s on a 184 ms round trip, so
// four places (the old default) held one sender at about 1.3 MB/s; twelve held 4 to 5 MB/s on a 69 Mbps uplink (Dec 3 2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const settings = JSON.parse(readFileSync(new URL('../on-a-computer/send-files-settings.json', import.meta.url), 'utf8'));

test('the shared settings give the machine 12 PUT places, so every sender gets them', () => {
  assert.equal(settings.send_files.put_places, 12);
});

test('small objects still skip the queue and an interactive sender is still checked every 50 ms', () => {
  assert.ok(settings.send_files.put_queue_from_bytes >= 1024 * 1024);
  assert.equal(settings.send_files.put_queue_check_ms, 50);
});
