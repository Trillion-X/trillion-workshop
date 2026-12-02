// The batch transcriber over fakes (made-up identities and tables): segments replace a recording's earlier ones in either
// keep shape (an entry with its segments in milliseconds, or rows in seconds with fixed columns), a recording with kept
// sound is read from it and not extracted, one known to have no sound is skipped, and a done recording is not done again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dayOf, keepStatements, soundThingStatement, transcribeRecordings } from '../batch/transcribe-an-owners-recordings.mjs';

const ID = n => `1f:${String(n).repeat(64).slice(0, 64)}`;
const ENTRY = { entry: { table: 'talk_entry', id: 'id', label: 'label', media: 'media_ref', extra: 'extra', id_prefix: 'talk:' }, segment: { table: 'talk_line', id: 'id', text: 'text', start: 'start_ms', end: 'end_ms', ref: 'talk_ref', unit: 'ms' } };
const ROWS = { segment: { table: 'lines', id: 'id', text: 'words', start: 'start_s', end: 'end_s', media: 'media', title: 'title', source: 'came_from', unit: 's', id_prefix: 'line:', fixed: { line_kind: 'own recording' } }, replace_where: { line_kind: 'own recording' } };

test('the entry shape keeps milliseconds under one entry and replaces its lines', () => {
  const s = keepStatements(ENTRY, { identity: ID(1), name: '/2026-01-01/A.MP4' }, [{ start: 1.25, end: 2.5, text: 'hello' }], 'src');
  assert.equal(s.length, 3);
  assert.match(s[0].sql, /^insert into talk_entry/);
  assert.equal(s[0].params[0], `talk:${ID(1).slice(3, 19)}`);
  assert.match(s[1].sql, /^delete from talk_line where talk_ref = \$1/);
  assert.deepEqual(s[2].params.slice(2, 4), [['1250'], ['2500']]);
});

test('the rows shape keeps seconds, the media and the fixed columns, and replaces only its own kind', () => {
  const s = keepStatements(ROWS, { identity: ID(2), name: '/2026-01-01/B.MP4' }, [{ start: 3, end: 4, text: 'x' }, { start: 5, end: 6, text: 'y' }], 'src');
  assert.match(s[0].sql, /delete from lines where media = \$1 and line_kind = \$2/);
  assert.match(s[1].sql, /insert into lines \(id, words, start_s, end_s, media, title, came_from, line_kind\)/);
  assert.deepEqual(s[1].params[2], [3, 5]);
  assert.equal(s[1].params.at(-1), 'own recording');
  assert.throws(() => keepStatements({ segment: { ...ROWS.segment, table: 'lines; drop' } }, { identity: ID(2), name: 'B' }, [], 'src'), /plain lower-case name/);
});

test('kept sound is read, no sound is skipped, done is not redone', async () => {
  const state = mkdtempSync(join(tmpdir(), 'transcribe-'));
  try {
    writeFileSync(join(state, 'done.jsonl'), JSON.stringify({ identity: ID(5) }) + '\n');
    const written = [], made = [];
    const read = async (identity, offset, length) => ({ total: 4, bytes: Buffer.from('RIFF').subarray(offset, offset + length) });
    read.call = async (op, args) => op === 'read_file_results' ? { results: [{ value: args.identity === ID(4) ? { present: false } : null }] } : { byte_length: 4 };
    const sql = async (db, statements) => (/recording_sound/.test(statements[0].sql)
      ? { rows: [{ rows: statements[0].params[0] === ID(3) ? [{ identity: ID(9), facts: {} }] : [] }] }
      : (written.push({ db, statements }), { rows: [] }));
    const answer = await transcribeRecordings({ cli: 'x', state, videos_at_once: 2, keep: { a_db: ROWS },
      jobs: [ID(3), ID(4), ID(5), ID(6)].map(identity => ({ identity, name: `/d/${identity.slice(3, 6)}.MP4`, owner_db: 'a_db' })) },
    { skipEmbed: true, read, sql, makeSound: async (identity) => { made.push(identity); return { read_bytes: 100 }; }, hear: async () => ({ segments: [{ start: 0, end: 1, text: 'hi' }], seconds: 0.1 }) });
    assert.deepEqual({ done: answer.done, skipped: answer.skipped, failed: answer.failed, before: answer.before }, { done: 2, skipped: 1, failed: 0, before: 1 });
    assert.deepEqual(made, [ID(6)], 'only the recording with no kept sound is extracted');
    assert.equal(written.length, 2);
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test('a run with nothing left to do opens no reader', async () => {
  const state = mkdtempSync(join(tmpdir(), 'transcribe-'));
  try {
    writeFileSync(join(state, 'done.jsonl'), JSON.stringify({ identity: ID(7) }) + '\n');
    const answer = await transcribeRecordings({ cli: 'x', state, keep: {}, jobs: [{ identity: ID(7), name: 'A', owner_db: 'a_db' }] }, { read: null });
    assert.deepEqual({ done: answer.done, before: answer.before, failed: answer.failed }, { done: 0, before: 1, failed: 0 });
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test('a sound made here is kept once, one keep at a time, as the owner\'s recording_sound thing', async () => {
  const state = mkdtempSync(join(tmpdir(), 'transcribe-'));
  try {
    const things = [], kept = [];
    let keeping = 0, most = 0;
    const read = async () => { throw new Error('no read expected'); };
    read.call = async () => ({ results: [] });
    const sql = async (db, statements) => (/recording_sound' and/.test(statements[0].sql) ? { rows: [{ rows: [] }] }
      : (/insert into things/.test(statements[0].sql) && things.push({ db, ...statements[0] }), { rows: [] }));
    const keepWav = async (wav, job) => { keeping += 1; most = Math.max(most, keeping); await new Promise(r => setTimeout(r, 5)); keeping -= 1; kept.push(job.identity); return { identity: ID(8), name: `/2026-08-28/${job.identity.slice(3, 6)}.wav`, bytes: 64 }; };
    const sound = { start_s: 0.02, seconds: 30, sample_rate: 16000, channels: 1, codec: 'aac', read_bytes: 900, file_bytes: 60000 };
    const answer = await transcribeRecordings({ cli: 'x', state, videos_at_once: 3, keep: { a_for_who_runs_it: ROWS }, keep_sound: { made_by: 'tester', run: 'r1' },
      jobs: [ID(1), ID(2), ID(3)].map(identity => ({ identity, name: `/2026-08-28/${identity.slice(3, 6)}.MP4`, owner_db: 'a_for_who_runs_it' })) },
    { skipEmbed: true, read, sql, keepWav, makeSound: async () => sound, hear: async () => ({ segments: [{ start: 0, end: 1, text: 'hi' }], seconds: 0.1 }) });
    assert.deepEqual({ done: answer.done, kept: answer.sounds_kept, not: answer.sounds_not_kept }, { done: 3, kept: 3, not: 0 });
    assert.equal(most, 1, 'one keep at a time');
    assert.equal(things.length, 3);
    assert.equal(things[0].params[0], `thing:a:recording_sound:${kept[0].slice(3, 19)}`);
    const facts = JSON.parse(things[0].params[4]);
    assert.deepEqual([facts.source_identity, facts.aligned, facts.format, facts.bits, facts.start_s, facts.sample_rate, facts.run], [kept[0], true, 'wav', 16, 0.02, 16000, 'r1']);
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test('the read budget refuses the span that would pass it, starts nothing more, and writes the stopped recording nowhere', async () => {
  const state = mkdtempSync(join(tmpdir(), 'transcribe-'));
  try {
    const read = async (identity, offset, length) => ({ total: 40, bytes: Buffer.alloc(length) });
    read.call = async (op) => op === 'read_file_results' ? { results: [] } : { byte_length: 40 };
    const sql = async (db, statements) => (/recording_sound/.test(statements[0].sql) ? { rows: [{ rows: [{ identity: ID(9), facts: {} }] }] } : { rows: [] });
    const answer = await transcribeRecordings({ cli: 'x', state, videos_at_once: 1, read_budget_bytes: 100, keep: { a_db: ROWS },
      jobs: [ID(1), ID(2), ID(3), ID(4)].map(identity => ({ identity, name: `/d/${identity.slice(3, 6)}.MP4`, owner_db: 'a_db' })) },
    { skipEmbed: true, read, sql, hear: async () => ({ segments: [], seconds: 0 }) });
    assert.deepEqual({ done: answer.done, stopped: answer.stopped_by_budget, failed: answer.failed, bytes: answer.files_bytes_read, over: answer.budget_spent },
      { done: 2, stopped: 1, failed: 0, bytes: 80, over: true });
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test('a derived sound is named by its recording\'s own day', () => {
  assert.equal(dayOf('/2026-08-28/C8559.MP4'), '2026-08-28');
  assert.equal(dayOf('/Recordings/a/b.mp4'), null);
  assert.throws(() => soundThingStatement({ identity: ID(1), name: 'A' }, 'bad owner', {}, {}), /plain lower-case name/);
});
