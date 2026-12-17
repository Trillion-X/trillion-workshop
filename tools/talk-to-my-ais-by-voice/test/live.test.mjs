// tools/talk-to-my-ais-by-voice/test/live.test.mjs
//
// The live loop against a stand-in microphone made of silence and a tone, a stand-in talk() and a stand-in speaker, so
// nothing here needs a device, a model, an account or a person speaking. The ticks do not wait.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SETTINGS } from '../do-work/barge-in.mjs';
import { collectUtterance, live, wavOf } from '../do-work/live.mjs';
import { makeOnsetWatcher } from '../do-work/barge-in.mjs';

const BYTES = Math.round(SETTINGS.barge_in.sample_rate * SETTINGS.barge_in.chunk_ms / 1000) * 2;

function chunk(amplitude) {
  const bytes = Buffer.alloc(BYTES);
  for (let at = 0; at < BYTES / 2; at += 1) bytes.writeInt16LE(Math.round(Math.sin(at / 3) * amplitude * 32767) + (at % 2), at * 2);
  return bytes;
}
const many = (count, amplitude) => Array.from({ length: count }, () => chunk(amplitude));
async function* stream(chunks) { for (const piece of chunks) yield piece; }

test('wavOf writes a mono 16-bit header that names the data length', () => {
  const wav = wavOf(Buffer.alloc(640), 16000);
  assert.equal(wav.toString('latin1', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(40), 640);
  assert.equal(wav.length, 44 + 640);
});

test('a piece starts at the onset, keeps the chunks before it, and ends after end_quiet_chunks quiet ones', async () => {
  const { end_quiet_chunks: endQuiet } = SETTINGS.live;
  const heard = await collectUtterance(stream([...many(20, 0), ...many(12, 0.2), ...many(endQuiet + 20, 0)]), makeOnsetWatcher(SETTINGS.barge_in), SETTINGS);
  assert.equal(heard.length, (SETTINGS.barge_in.preroll_chunks + 12 + endQuiet) * BYTES);
});

test('speech while a reply plays stops the reply and is taken as the next piece', async () => {
  const { floor_chunks: learn, onset_chunks: onsetChunks, preroll_chunks: preroll } = SETTINGS.barge_in;
  const { end_quiet_chunks: endQuiet } = SETTINGS.live;
  const gapBeforeSecond = 25;
  const microphone = [...many(learn + 5, 0), ...many(25, 0.2), ...many(endQuiet + gapBeforeSecond, 0), ...many(20, 0.2), ...many(endQuiet + 10, 0)];
  const output = mkdtempSync(join(tmpdir(), 'live-'));
  const given = [];
  const sinks = [];
  const talkFn = async request => {
    given.push(request.audio);
    return { heard: `piece ${given.length}`, to: 'Clive', reply: 'a long reply', sound: 'reply.wav', next: { name: 'Clive' }, times: {} };
  };
  const results = await live({
    request: { output },
    mic: stream(microphone),
    makeSink: () => { const written = []; sinks.push(written); return { write: bytes => written.push(bytes), end() {} }; },
    talkFn,
    decode: async () => Buffer.concat(many(400, 0.3)),
    turns: 2,
    sleep: async () => {},
  });
  assert.equal(results.length, 2);
  assert.equal(results[0].interrupted, true);
  assert.equal(results[0].chunks_played, gapBeforeSecond + onsetChunks - 1, 'the reply stopped within the chunks the onset needs');
  assert.equal(sinks[0].length, results[0].chunks_played, 'nothing was written after the tick that saw the onset');
  assert.equal(given.length, 2, 'the interruption was given to talk() as the next piece');
  const second = readFileSync(given[1]);
  const dataBytes = second.readUInt32LE(40);
  assert.ok(dataBytes >= (20 + endQuiet) * BYTES, 'the second piece holds the whole interruption and the quiet that ended it');
  assert.ok(dataBytes <= (preroll + 20 + endQuiet) * BYTES);
});

test('exactly one program owns the microphone per device kind: Freefall on macOS, live.mjs on every other kind', () => {
  const owner = SETTINGS.microphone_owner;
  assert.equal(owner.by_device_kind.macos.program, 'freefall');
  assert.equal(owner.otherwise.program, 'do-work/live.mjs');
  assert.ok(Object.values(owner.by_device_kind).every(entry => typeof entry.program === 'string' && typeof entry.why === 'string'));
});

test('a turn whose talk() fails says so and the loop listens on', async () => {
  const output = mkdtempSync(join(tmpdir(), 'live-'));
  const { floor_chunks: learn } = SETTINGS.barge_in;
  const { end_quiet_chunks: endQuiet } = SETTINGS.live;
  const microphone = [...many(learn, 0), ...many(10, 0.2), ...many(endQuiet + 5, 0), ...many(10, 0.2), ...many(endQuiet + 5, 0)];
  let count = 0;
  const results = await live({
    request: { output },
    mic: stream(microphone),
    makeSink: () => ({ write() {}, end() {} }),
    talkFn: async () => { count += 1; if (count === 1) throw Object.assign(new Error('Clive did not answer'), { heard: 'hello' }); return { heard: 'again', to: 'Clive', reply: 'ok', sound: 'r.wav', next: {}, times: {} }; },
    decode: async () => Buffer.concat(many(5, 0.3)),
    sleep: async () => {},
  });
  assert.equal(results[0].error, 'Clive did not answer');
  assert.equal(results[1].heard, 'again');
});
