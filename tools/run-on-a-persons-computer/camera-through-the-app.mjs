// computer/camera-through-the-app.mjs
//
// A camera's program in tools/look-at-screen/read-data/device-senses.json: the named camera's frames, read through the
// relay the computer reader hosts in the app (computer/camera-relay.mjs), so the camera opens under the app's one Camera
// answer.
//   node camera-through-the-app.mjs "MacBook Pro Camera" [size] [fps]                  MJPEG on standard output
//   node camera-through-the-app.mjs "MacBook Pro Camera" [size] [fps] --still FILE     the first whole frame to FILE
// Exits 1 with the relay's words on standard error when the relay refuses (no grant, a bad name), 3 when no relay is
// running (the app is not open), and 4 when the camera ended before a whole frame.
import { writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { cameraRelaySettings, relaySocket } from './camera-relay.mjs';

const settings = cameraRelaySettings();
const args = process.argv.slice(2);
const at = args.indexOf('--still');
const still = at >= 0 ? args.splice(at, 2)[1] : null;
const [device, size, fps] = args;
const connection = createConnection(relaySocket(settings));
connection.on('connect', () => connection.write(`${JSON.stringify({ device, ...(size ? { size } : {}), ...(fps ? { fps: Number(fps) } : {}) })}\n`));
let first = true;
let held = Buffer.alloc(0);
connection.on('data', chunk => {
  // A refusal is one JSON line; frames start with a JPEG start marker.
  if (first && chunk[0] === 0x7b) { process.stderr.write(chunk); process.exitCode = 1; return; }
  first = false;
  if (still) {
    held = Buffer.concat([held, chunk]);
    const end = held.indexOf(Buffer.from([0xff, 0xd9]));
    if (end < 0) return;
    writeFileSync(still, held.subarray(held.indexOf(Buffer.from([0xff, 0xd8])), end + 2));
    process.exitCode = 0;
    connection.destroy();
    return;
  }
  if (!process.stdout.write(chunk)) { connection.pause(); process.stdout.once('drain', () => connection.resume()); }
});
connection.on('end', () => { if (still && process.exitCode === undefined) process.exitCode = 4; });
connection.on('error', error => { process.stderr.write(`${settings.words.no_relay.replace('{code}', error.code)}\n`); process.exitCode = 3; });
process.stdout.on('error', () => connection.destroy());
for (const signal of ['SIGTERM', 'SIGINT', 'SIGPIPE']) process.once(signal, () => { connection.destroy(); process.exit(0); });
