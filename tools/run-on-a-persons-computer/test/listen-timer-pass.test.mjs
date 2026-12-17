// Waiting turns are written on a timer with no new speech, at the pace in DATA (sending.pass); a pass that never finishes is
// ended and recorded, and the next one goes (6,323 turns waited, one queued turn unwritten, 2026-10-22).
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { send, turnOutbox } from '../listen.mjs';

const rows = JSON.parse(readFileSync(new URL(import.meta.resolve('../../bring-in-new-items-from-this-computer/computer/computer-sources.json')), 'utf8'));
const listen = rows.sources.find(row => row.id === 'listening').listen;
const waitingTurn = n => ({ source_id: `m${n}#1`, conversation_id: `c${n}`, at: '2026-12-17T18:00:00.000Z', from: 'me', text: `turn ${n}`, voice: { me: true } });
const folder = () => tempFolder(path.join(os.tmpdir(), 'listen-pass-'));
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const kept = state => {
  const file = path.join(state, listen.heard.folder, '2026-12-17.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).source_id) : [];
};
const until = async (done, ms = 3000) => { const stop = Date.now() + ms; while (!done() && Date.now() < stop) await new Promise(r => setTimeout(r, 10)); };

test('the keeper has a pace in DATA', () => {
  const pass = listen.sending.pass;
  assert.ok(pass.gap_seconds > 0 && pass.deadline_seconds > pass.gap_seconds);
  assert.equal(typeof listen.heard.folder, 'string');
});

test('turns already waiting are written on the timer, with no new speech', async () => {
  const state = folder();
  try {
    const waiting = path.join(state, 'waiting.json');
    writeFileSync(waiting, JSON.stringify([1, 2, 3, 4, 5].map(waitingTurn)));
    const status = { sent: 0, left_out: 0, waiting: 0 };
    const outbox = turnOutbox({ file: path.join(state, 'turns-to-send.json'), waiting, retryMs: 20,
      deliver: (turns, onPersisted) => send(turns, { listen, log: () => {}, status, waiting, onPersisted }) });
    outbox.drain();
    await until(() => kept(state).length === 5);
    outbox.close();
    assert.deepEqual(kept(state), [1, 2, 3, 4, 5].map(n => `m${n}#1`));
    assert.deepEqual(read(waiting), []);
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test('a pass that never finishes is ended and recorded, and the next pass goes', async () => {
  const state = folder();
  try {
    const waiting = path.join(state, 'waiting.json');
    writeFileSync(waiting, JSON.stringify([waitingTurn(1)]));
    const notes = [];
    let passes = 0;
    const outbox = turnOutbox({ file: path.join(state, 'turns-to-send.json'), waiting, retryMs: 20, deadlineMs: 80, settled: reason => notes.push(reason), log: () => {},
      deliver: async (turns, onPersisted) => {
        passes += 1;
        if (passes === 1) await new Promise(() => {});
        return send(turns, { listen, log: () => {}, status: { sent: 0, left_out: 0, waiting: 0 }, waiting, onPersisted });
      } });
    outbox.drain();
    await until(() => kept(state).length === 1);
    outbox.close();
    assert.deepEqual(kept(state), ['m1#1']);
    assert.ok(notes.some(note => /did not finish in 0 seconds and was ended/.test(note ?? '')), `recorded: ${JSON.stringify(notes)}`);
    assert.ok(passes >= 2);
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test('two passes never run at once', async () => {
  const state = folder();
  try {
    const waiting = path.join(state, 'waiting.json');
    writeFileSync(waiting, JSON.stringify([waitingTurn(1)]));
    let running = 0;
    let most = 0;
    let passes = 0;
    const outbox = turnOutbox({ file: path.join(state, 'turns-to-send.json'), waiting, retryMs: 5, deadlineMs: 1000, log: () => {},
      deliver: async () => { passes += 1; running += 1; most = Math.max(most, running); await new Promise(r => setTimeout(r, 30)); running -= 1; } });
    outbox.drain(); outbox.drain(); outbox.drain();
    await until(() => passes >= 4, 2000);
    outbox.close();
    assert.equal(most, 1);
  } finally { rmSync(state, { recursive: true, force: true }); }
});
