// tools/talk-to-my-ais-by-voice/test/barge-in.test.mjs
//
// The watcher on made sounds, and one whole playback against a stand-in speaker and a stand-in microphone made of
// silence and a tone, so nothing here needs a device, a model or a person speaking. The ticks do not wait.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SETTINGS, chunksOf, levelOf, makeOnsetWatcher, playUntilSpoken } from '../do-work/barge-in.mjs';

const SETTING = SETTINGS.barge_in;
const BYTES = Math.round(SETTING.sample_rate * SETTING.chunk_ms / 1000) * 2;

/** One chunk of a tone at `amplitude` (share of full scale), or of near silence when 0. */
function chunk(amplitude) {
  const bytes = Buffer.alloc(BYTES);
  for (let at = 0; at < BYTES / 2; at += 1) bytes.writeInt16LE(Math.round(Math.sin(at / 3) * amplitude * 32767) + (at % 2), at * 2);
  return bytes;
}

/** A microphone of `quiet` silent chunks and then `loud` chunks of speech-level tone. */
function microphone(quiet, loud) {
  return [...Array.from({ length: quiet }, () => chunk(0)), ...Array.from({ length: loud }, () => chunk(0.2))];
}

const reply = (count) => Array.from({ length: count }, () => chunk(0.3));
const speaker = () => { const written = []; return { written, write: bytes => written.push(bytes), end() { this.ended = true; } }; };

test('the level of silence is under floor_min and of a tone is over it', () => {
  assert.ok(levelOf(chunk(0)) < SETTING.floor_min);
  assert.ok(levelOf(chunk(0.2)) > SETTING.floor_min);
});

test('the watcher says onset only after onset_chunks loud chunks in a row, and one quiet chunk starts the count again', () => {
  const watcher = makeOnsetWatcher(SETTING);
  for (const sound of microphone(SETTING.floor_chunks + 5, 0)) assert.equal(watcher.push(sound).onset, false);
  assert.equal(watcher.push(chunk(0.2)).onset, false);
  assert.equal(watcher.push(chunk(0.2)).onset, false);
  assert.equal(watcher.push(chunk(0)).onset, false);
  assert.equal(watcher.push(chunk(0.2)).onset, false);
  assert.equal(watcher.push(chunk(0.2)).onset, false);
  const decided = watcher.push(chunk(0.2));
  assert.equal(decided.onset, true);
});

test('a reply plays to its end when nobody speaks', async () => {
  const out = speaker();
  const result = await playUntilSpoken({ reply: reply(40), mic: microphone(60, 0), sink: out, sleep: async () => {} });
  assert.equal(result.interrupted, false);
  assert.equal(out.written.length, 40);
  assert.equal(out.ended, true);
});

test('playback stops within one audio chunk of the onset: nothing is written after the tick that sees it', async () => {
  const quiet = SETTING.floor_chunks + 20;
  const out = speaker();
  let replyClosed = false;
  const stream = (function* () { try { for (let at = 0; at < 500; at += 1) yield chunk(0.3); } finally { replyClosed = true; } })();
  const result = await playUntilSpoken({ reply: stream, mic: microphone(quiet, 50), sink: out, sleep: async () => {} });
  assert.equal(result.interrupted, true);
  assert.equal(result.first_loud_chunk, quiet);
  assert.equal(result.onset_chunk, quiet + SETTING.onset_chunks - 1);
  assert.equal(out.written.length, quiet + SETTING.onset_chunks - 1);
  assert.equal(result.stopped_chunk, out.written.length);
  assert.equal(replyClosed, true, 'the stream still making the reply is told to stop');
  assert.equal(out.ended, true);
});

test('chunksOf cuts a sound into whole chunks and keeps the short last one', () => {
  const parts = [...chunksOf(Buffer.alloc(BYTES * 2 + 10), BYTES)];
  assert.deepEqual(parts.map(part => part.length), [BYTES, BYTES, 10]);
});
