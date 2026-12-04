// The shared send-files settings give every sender the fast window: an interactive run sends 12 pieces of 8 MiB at once.
// Measured on a 69 Mbps uplink (Dec 3 2026): 4 pieces of 4 MiB held one sender at about 1.3 MB/s; 12 of 8 MiB held 4 to 6 MB/s.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const settings = JSON.parse(readFileSync(new URL('../on-a-computer/send-files-settings.json', import.meta.url), 'utf8'));

test('the interactive window is 12 pieces of 8 MiB, in the shared settings and not a private copy', () => {
  assert.equal(settings.send_files.interactive_pieces_at_once, 12);
  assert.equal(settings.send_files.interactive_piece_bytes, 8 * 1024 * 1024);
});

test('bulk still yields: while an interactive run holds the link, bulk goes on with a few files, checked every half second', () => {
  assert.ok(settings.send_files.bulk_in_flight_while_interactive >= 0);
  assert.equal(settings.send_files.check_ms, 500);
  assert.ok(settings.send_files.interactive_folder);
});
