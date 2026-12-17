// read-data/speak.mjs hearEnd: every made line is ended on its own last word by a warm program of its own (speak-with-mlx.py
// `ends`, invariant 6), and a hearing that fails or never answers keeps the sound whole and says why, never refusing the line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { hearEnd, speakSettings } from '../read-data/speak.mjs';

// A stand-in warm program: answers each `ends` request line with `reply(request)`, or never when reply is null.
function program(reply, seen) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
    child.stdin = { write: line => { const request = JSON.parse(line); seen.push(request); const answer = reply?.(request); if (answer) setImmediate(() => child.stdout.emit('data', `${JSON.stringify(answer)}\n`)); }, end: () => setImmediate(() => child.emit('exit', 0)) };
    return child;
  };
}

test('a line is cut where its last word ends, by the ends request the speech program answers', async () => {
  const settings = speakSettings();
  const seen = [];
  const ended = await hearEnd({ recording: '/x/line.wav', text: 'ready', ...settings.ends }, { settings: { ...settings, ends: { ...settings.ends, most_seconds: 5 } },
    spawnProgram: program(() => ({ ok: true, cut: true, at_seconds: 0.585, was_seconds: 1.84, heard: 'Ready and now.', took_seconds: 0.08 }), seen) });
  assert.deepEqual(ended, { cut: true, at_seconds: 0.585, was_seconds: 1.84, heard: 'Ready and now.', took_seconds: 0.08 });
  assert.equal(seen[0].ends.recording, '/x/line.wav');
  assert.equal(seen[0].ends.text, 'ready');
  assert.equal(seen[0].ends.hear_model, settings.ends.hear_model);
});

test('a hearing that never answers keeps the sound whole within most_seconds and says why', async () => {
  const settings = { ...speakSettings() };
  settings.ends = { ...settings.ends, most_seconds: 0.2 };
  const began = Date.now();
  const ended = await hearEnd({ recording: '/x/never.wav', text: 'ready', ...settings.ends }, { settings, spawnProgram: program(null, []) });
  assert.equal(ended.cut, false);
  assert.match(ended.why, /not heard within 0.2 s/);
  assert.ok(Date.now() - began < 2000);
});

test('a hearing the program refuses keeps the sound whole with its words', async () => {
  const settings = { ...speakSettings() };
  settings.ends = { ...settings.ends, most_seconds: 5 };
  const ended = await hearEnd({ recording: '/x/bad.wav', text: 'ready', ...settings.ends }, { settings, spawnProgram: program(() => ({ ok: false, error: 'no such file' }), []) });
  assert.deepEqual(ended, { cut: false, why: 'no such file' });
});
