// Heard turns are kept as rows of the day's file in the listener's state folder (listen.mjs keepAsHeard), the rows the
// `listening` harness of session-message-sources.json reads into public.seeds; nothing is posted anywhere.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { heardRow, keepAsHeard, send } from '../listen.mjs';
import sources from '../../bring-in-new-items-from-this-computer/computer/computer-sources.json' with { type: 'json' };

const listen = sources.sources.find(row => row.id === 'listening').listen;
const start = Date.parse('2026-10-10T02:00:00Z');
const input = (count, who = { name: 'Fixture speaker', me: false }) => Array.from({ length: count }, (_, index) => ({ index, moment: { id: 'large-moment', computer: 'fixture-mac' },
  turn: { text: `Kept speech fixture ${index}`, start_ms: start + index * 1000, end_ms: start + index * 1000 + 500, who, score: 1 } }));
const rowsIn = file => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));

test('every kept turn of a large moment is one row of its day file, in order, and the waiting file empties', async () => {
  const dir = tempFolder(join(tmpdir(), 'listening-heard-'));
  try {
    const status = { sent: 0, left_out: 0, waiting: 0 };
    const waiting = join(dir, 'waiting.json');
    assert.equal(await send(input(235), { listen, log: () => {}, status, waiting }), 235);
    const rows = rowsIn(join(dir, listen.heard.folder, '2026-10-10.jsonl'));
    assert.deepEqual(rows.map(row => row.source_id), input(235).map(({ index }) => `large-moment#${index + 1}`));
    assert.ok(rows.every(row => row.session === 'listening:fixture-mac:large-moment' || row.session === rows[0].session));
    assert.ok(rows.every(row => row.speaker === 'someone' && row.how === 'heard'), 'a voice that is not the person\'s is never the person\'s');
    assert.equal(status.sent, 235);
    assert.deepEqual(JSON.parse(readFileSync(waiting)), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('turns left waiting by an older listener are written once by the next pass, never twice', async () => {
  const dir = tempFolder(join(tmpdir(), 'listening-heard-'));
  try {
    const waiting = join(dir, 'waiting.json');
    const old = { source_id: 'm1#1', conversation_id: 'listening:mac:m1', at: '2026-12-17T17:00:00.000Z', text: 'what I said this morning', voice: { me: true } };
    writeFileSync(waiting, JSON.stringify([old]));
    const status = { sent: 0, left_out: 0, waiting: 1 };
    assert.equal(await send([], { listen, log: () => {}, status, waiting }), 1);
    writeFileSync(waiting, JSON.stringify([old]));
    assert.equal(await send([], { listen, log: () => {}, status, waiting }), 0, 'a turn already in its day file is not written again');
    const rows = rowsIn(join(dir, listen.heard.folder, '2026-12-17.jsonl'));
    assert.equal(rows.length, 1);
    assert.deepEqual({ speaker: rows[0].speaker, text: rows[0].text, session: rows[0].session }, { speaker: 'person', text: 'what I said this morning', session: 'listening:mac:m1' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the row says who spoke: the person, this app\'s own voice, or someone', () => {
  assert.equal(heardRow({ voice: { me: true } }).speaker, 'person');
  assert.equal(heardRow({ voice: { me: false }, spoke: { notice_id: 'n1' } }).speaker, 'ai');
  assert.equal(heardRow({ voice: { me: false } }).speaker, 'someone');
  assert.equal(keepAsHeard([], join(tmpdir(), 'listening-heard-none')), 0);
});
