// The batch transcriber over fakes (made-up identities and tables): segments replace a recording's earlier ones in either
// keep shape (an entry with its segments in milliseconds, or rows in seconds with fixed columns), a recording with kept
// sound is read from it and not extracted, one known to have no sound is skipped, and a done recording is not done again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hearingWorkerRequests, compactArgs, dayOf, embedIndexIds, keepStatements, soundThingStatement, timedSegmentQuery, transcribeRecordings as transcribeWithDeps } from '../batch/transcribe-an-owners-recordings.mjs';
import { requestOneRecording, settledKeys, untimedFootageQuery } from '../batch/request-one-recording.mjs';

// This computer's own run-sql settings never reach these tests: each call is given a home of the test's own (deps.home), with
// no settings file (the engine road), unless a test names its own local_reader. HOME is never read for them.
const noSettings = mkdtempSync(join(tmpdir(), 'no-run-sql-settings-'));
const transcribeRecordings = (input, deps = {}) => transcribeWithDeps(input, { home: noSettings, ...deps });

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

test('a shape that names a words column keeps each segment\'s words with their own seconds; one that does not keeps none', async () => {
  const WORDS = { ...ENTRY, segment: { ...ENTRY.segment, words: 'words' } };
  const words = [{ text: 'hello', start: 1.25, end: 1.6, probability: 0.9 }, { text: 'there', start: 1.7, end: 2.5, probability: 0.8 }];
  const s = keepStatements(WORDS, { identity: ID(1), name: '/2026-01-01/A.MP4' }, [{ start: 1.25, end: 2.5, text: 'hello there', words }], 'src');
  assert.match(s[2].sql, /insert into talk_line \(id, text, start_ms, end_ms, talk_ref, words\)/);
  assert.deepEqual(JSON.parse(s[2].params[5][0]), words);
  assert.doesNotMatch(keepStatements(ENTRY, { identity: ID(1), name: 'A' }, [{ start: 1, end: 2, text: 'x', words }], 'src')[2].sql, /words/);
  const state = mkdtempSync(join(tmpdir(), 'transcribe-'));
  try {
    const written = [];
    const read = async () => ({ total: 0, bytes: Buffer.alloc(0) });
    read.call = async () => ({ results: [{ value: null }] });
    const sql = async (db, statements) => (/recording_sound/.test(statements[0].sql) ? { rows: [{ rows: [] }] } : (written.push(statements), { rows: [] }));
    await transcribeRecordings({ cli: 'x', state, keep: { a_db: WORDS }, jobs: [{ identity: ID(7), name: '/d/C1.MP4', owner_db: 'a_db' }] },
      { skipEmbed: true, read, sql, makeSound: async () => ({ read_bytes: 1 }),
        hear: async () => ({ duration: 2, seconds: 0.1, segments: [{ start: 1, end: 2, text: ' hi you ', words: [{ word: ' hi', start: 1, end: 1.4, probability: 0.7 }, { word: ' ', start: 1.4, end: 1.5 }, { word: ' you', start: 1.5, end: 2 }] }] }) });
    const insert = written[0].at(-1);
    assert.deepEqual(JSON.parse(insert.params[5][0]), [{ text: 'hi', start: 1, end: 1.4, probability: 0.7 }, { text: 'you', start: 1.5, end: 2, probability: null }]);
  } finally { rmSync(state, { recursive: true, force: true }); }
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
    { skipEmbed: true, read, sql, makeSound: async (identity) => { made.push(identity); return { read_bytes: 100 }; }, hear: async () => ({ duration: 2, segments: [{ start: 0, end: 1, text: 'hi' }], seconds: 0.1 }) });
    assert.deepEqual({ done: answer.done, skipped: answer.skipped, failed: answer.failed, before: answer.before }, { done: 2, skipped: 1, failed: 0, before: 1 });
    assert.deepEqual(made, [ID(6)], 'only the recording with no kept sound is extracted');
    assert.equal(written.length, 2);
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test('confirmed missing sound settles the requested recording for the automatic picker', async () => {
  const root = mkdtempSync(join(tmpdir(), 'transcribe-no-sound-'));
  try {
    const jobs = [1, 2, 3, 4].map(n => ({ identity: ID(n), name: 'C' + n + '.MP4', owner_db: 'a_db' }));
    const input = { cli: 'x', state_root: root, find_next: { owner_db: 'a_db' }, owner_keep_shape: ROWS };
    const select = () => requestOneRecording(input, { sql: async (_database, [statement]) => {
      const picked = statement.sql.startsWith('select t.identity')
        ? jobs.find(job => !statement.params.at(-2).includes(job.identity.slice(3, 19)))
        : null;
      return { rows: [{ rows: picked ? [picked] : [] }] };
    } });
    const recorded = [];
    const read = async () => assert.fail('no range read expected');
    read.call = async (op, args) => {
      if (op === 'read_file_results') return { results: args.identity === ID(1) ? [{ value: { present: false } }] : [] };
      assert.equal(op, 'record_file_results');
      if (args.results[0].identity === ID(3)) return { recorded: 0, unchanged: 0, refused: [{ reason: 'store_unavailable' }] };
      recorded.push(args.results[0]);
      return { recorded: 1, unchanged: 0, refused: [] };
    };
    const deps = { skipEmbed: true, read, sql: async () => ({ rows: [{ rows: [] }, { rows: [] }] }),
      makeSound: async () => { throw new Error('The video has no sound track.'); },
      hear: async () => assert.fail('missing audio cannot reach hearing') };

    for (const job of jobs.slice(0, 2)) {
      const { request } = await select();
      const batch = JSON.parse(readFileSync(request, 'utf8'));
      assert.deepEqual(batch.jobs, [job]);
      const { skipped, done } = await transcribeRecordings(batch, deps);
      assert.deepEqual({ skipped, done }, { skipped: 1, done: 0 });
      const receipt = JSON.parse(readFileSync(join(batch.state, 'done.jsonl'), 'utf8'));
      assert.deepEqual([receipt.identity, receipt.outcome], [job.identity, 'no_sound_track']);
      assert.equal((await transcribeRecordings(batch, deps)).before, 1);
    }
    assert.deepEqual(recorded.map(result => [result.identity, result.value.present]), [[ID(2), false]]);
    const failed = JSON.parse(readFileSync((await select()).request, 'utf8'));
    assert.deepEqual(failed.jobs, [jobs[2]]);
    assert.equal((await transcribeRecordings(failed, deps)).failed, 1);
    assert.throws(() => readFileSync(join(failed.state, 'done.jsonl')), { code: 'ENOENT' });
    assert.match(readFileSync(join(failed.state, 'failed.jsonl'), 'utf8'), /refused the sound-track result: store_unavailable/);
    assert.deepEqual(JSON.parse(readFileSync((await select()).request, 'utf8')).jobs, [jobs[3]]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a kept sound with an invalid length or mismatched range never reaches hearing or a writer', async () => {
  const cases = [
    { length: 0, total: 0, bytes: 0 },
    { length: 40, total: 20, bytes: 20 },
    { length: 40, total: 40, bytes: 20 },
    { length: 40, total: 41, bytes: 40 },
  ];
  for (const example of cases) {
    const state = mkdtempSync(join(tmpdir(), 'transcribe-incomplete-kept-sound-'));
    try {
      let heard = 0, compacted = 0, writes = 0;
      const read = async () => ({ total: example.total, bytes: Buffer.alloc(example.bytes) });
      read.call = async op => op === 'find_file' ? { byte_length: example.length } : { results: [] };
      const sql = async (db, statements, then) => {
        if (then === 'rollback') return { rows: [{ rows: [{ identity: ID(9), facts: { format: 'wav' } }] }, { rows: [] }] };
        writes++;
        return { rows: [] };
      };
      const answer = await transcribeRecordings({ cli: 'x', state, keep: { a_db: ROWS },
        keep_sound: { made_by: 'tester' }, jobs: [{ identity: ID(1), name: 'A.MP4', owner_db: 'a_db' }] },
      { skipEmbed: true, read, sql, makeSound: async () => { throw new Error('kept sound must not be replaced'); },
        compact: async () => { compacted++; return 1; },
        hear: async () => { heard++; return { duration: 2, segments: [{ start: 0, end: 1, text: 'hi' }] }; } });
      assert.deepEqual([answer.done, answer.failed, heard, compacted, writes], [0, 1, 0, 0, 0]);
      assert.match(readFileSync(join(state, 'failed.jsonl'), 'utf8'), /Invalid kept sound length|Kept sound range does not match/);
      assert.throws(() => readFileSync(join(state, 'done.jsonl'), 'utf8'), { code: 'ENOENT' });
    } finally { rmSync(state, { recursive: true, force: true }); }
  }
});

test('a run with nothing left to do opens no reader', async () => {
  const state = mkdtempSync(join(tmpdir(), 'transcribe-'));
  try {
    writeFileSync(join(state, 'done.jsonl'), JSON.stringify({ identity: ID(7) }) + '\n');
    const answer = await transcribeRecordings({ cli: 'x', state, keep: {}, jobs: [{ identity: ID(7), name: 'A', owner_db: 'a_db' }] }, { read: null });
    assert.deepEqual({ done: answer.done, before: answer.before, failed: answer.failed }, { done: 0, before: 1, failed: 0 });
  } finally { rmSync(state, { recursive: true, force: true }); }
});
test('a sound made here is kept once and compact, one keep at a time, as the owner\'s recording_sound thing; one not smaller is not kept', async () => {
  const state = mkdtempSync(join(tmpdir(), 'transcribe-'));
  try {
    const things = [], kept = [], rates = [];
    let keeping = 0, most = 0;
    const read = async () => { throw new Error('no read expected'); };
    read.call = async () => ({ results: [] });
    const sql = async (db, statements) => (/recording_sound' and/.test(statements[0].sql) ? { rows: [{ rows: [] }] }
      : (/insert into things/.test(statements[0].sql) && things.push({ db, ...statements[0] }), { rows: [] }));
    const keepFile = async (path, job, ending) => { keeping += 1; most = Math.max(most, keeping); await new Promise(r => setTimeout(r, 5)); keeping -= 1; kept.push([job.identity, ending]); return { identity: ID(8), name: `/2026-08-28/${job.identity.slice(3, 6)}.${ending}`, bytes: 64 }; };
    // The third recording's compact sound is as big as its read: re-reading is cheaper, so it is not kept.
    const compact = async (wav, out, rate) => { rates.push(rate); return wav.includes(ID(3).slice(3, 19)) ? 900 : 200; };
    const sound = { start_s: 0.02, seconds: 30, sample_rate: 48000, channels: 2, codec: 'twos', read_bytes: 900, file_bytes: 60000 };
    const answer = await transcribeRecordings({ cli: 'x', state, videos_at_once: 3, keep: { a_for_who_runs_it: ROWS }, keep_sound: { made_by: 'tester', run: 'r1' },
      jobs: [ID(1), ID(2), ID(3)].map(identity => ({ identity, name: `/2026-08-28/${identity.slice(3, 6)}.MP4`, owner_db: 'a_for_who_runs_it' })) },
    { skipEmbed: true, read, sql, keepFile, compact, makeSound: async () => sound, hear: async () => ({ duration: 2, segments: [{ start: 0, end: 1, text: 'hi' }], seconds: 0.1 }) });
    assert.deepEqual({ done: answer.done, kept: answer.sounds_kept, not_smaller: answer.sounds_not_smaller, not: answer.sounds_not_kept }, { done: 3, kept: 2, not_smaller: 1, not: 0 });
    assert.equal(most, 1, 'one keep at a time');
    assert.deepEqual(rates, [22050, 22050, 22050], '22,050 Hz unless keep_sound names a rate');
    assert.equal(things.length, 2);
    assert.ok(kept.every(([, ending]) => ending === 'flac'));
    assert.equal(things[0].params[0], `thing:a:recording_sound:${kept[0][0].slice(3, 19)}`);
    const facts = JSON.parse(things[0].params[4]);
    assert.deepEqual([facts.source_identity, facts.aligned, facts.format, facts.codec, facts.bits, facts.channels, facts.sample_rate, facts.source_codec, facts.source_channels, facts.media_type, facts.start_s, facts.run],
      [kept[0][0], true, 'flac', 'flac', 16, 1, 22050, 'twos', 2, 'audio/flac', 0.02, 'r1']);
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test('the compact sound is mono lossless FLAC at the source rate or the rate asked', () => {
  assert.deepEqual(compactArgs('a.wav', 'a.flac').slice(-9), ['-ac', '1', '-sample_fmt', 's16', '-c:a', 'flac', '-compression_level', '8', 'a.flac']);
  assert.deepEqual(compactArgs('a.wav', 'a.flac', 16000).slice(5, 9), ['-ac', '1', '-ar', '16000']);
});

test('the read budget starts no recording once it is reached and lets the ones reading finish, so nothing is read twice', async () => {
  const state = mkdtempSync(join(tmpdir(), 'transcribe-'));
  try {
    const read = async (identity, offset, length) => ({ total: 40, bytes: Buffer.alloc(length) });
    read.call = async (op) => op === 'read_file_results' ? { results: [] } : { byte_length: 40 };
    const sql = async (db, statements) => (/recording_sound/.test(statements[0].sql) ? { rows: [{ rows: [{ identity: ID(9), facts: {} }] }] } : { rows: [] });
    const answer = await transcribeRecordings({ cli: 'x', state, videos_at_once: 1, read_budget_bytes: 100, keep: { a_db: ROWS },
      jobs: [ID(1), ID(2), ID(3), ID(4)].map(identity => ({ identity, name: `/d/${identity.slice(3, 6)}.MP4`, owner_db: 'a_db' })) },
    { skipEmbed: true, read, sql, hear: async () => ({ duration: 2, segments: [{ start: 0, end: 1, text: 'hi' }], seconds: 0 }) });
    assert.deepEqual({ done: answer.done, failed: answer.failed, bytes: answer.files_bytes_read, reached: answer.budget_reached },
      { done: 3, failed: 0, bytes: 120, reached: true });
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test('hard budget uses one bounded reader, reserves retries before sending them, and covers concurrent files', async () => {
  const state = mkdtempSync(join(tmpdir(), 'transcribe-'));
  try {
    const sent = [];
    const files = { boundedSharedReader: reserve => {
      const read = async (identity, offset, length) => {
        reserve(length, { identity });
        sent.push(identity);
        await new Promise(resolve => setImmediate(resolve));
        // The first request never finished. Its retry must fit the same reservation, even while the other lane is reading.
        if (sent[0] === identity) { reserve(length - 10, { identity }); sent.push(identity); }
        return { total: length, bytes: Buffer.alloc(length) };
      };
      read.call = async op => op === 'read_file_results' ? { results: [] } : { byte_length: 30 };
      return read;
    } };
    const sql = async (db, statements) => /recording_sound/.test(statements[0].sql)
      ? { rows: [{ rows: [{ identity: statements[0].params[0], facts: {} }] }] } : { rows: [] };
    const input = { cli: 'x', state, videos_at_once: 2, read_budget_bytes: 65, hard_read_budget: true, keep: { a_db: ROWS },
      jobs: [ID(1), ID(2), ID(3)].map(identity => ({ identity, name: '/d/a.MP4', owner_db: 'a_db' })) };
    const answer = await transcribeRecordings(input,
      { files, skipEmbed: true, sql, makeSound: async () => { throw new Error('must use kept sound'); }, hear: async () => ({ duration: 2, segments: [{ start: 0, end: 1, text: 'hi' }], seconds: 0 }) });
    assert.deepEqual(sent, [ID(1), ID(2)]);
    assert.deepEqual({ done: answer.done, failed: answer.failed, bytes: answer.files_bytes_read,
      reserved: answer.files_bytes_reserved, reached: answer.budget_reached },
    { done: 1, failed: 1, bytes: 30, reserved: 60, reached: true });
    await assert.rejects(transcribeRecordings(input, { files: {} }), /cannot enforce a shared byte limit/);
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test('a sound decoder that returns a partial capture after the hard cap keeps no transcript', async () => {
  const state = mkdtempSync(join(tmpdir(), 'transcribe-'));
  try {
    let reserveSpan;
    const files = { boundedSharedReader: reserve => {
      reserveSpan = reserve;
      const read = async () => { throw new Error('the decoder opens the recording'); };
      read.call = async () => ({ results: [] });
      return read;
    } };
    const sql = async (db, statements) => {
      assert.match(statements[0].sql, /recording_sound/);
      return { rows: [{ rows: [] }] };
    };
    let heard = false;
    const answer = await transcribeRecordings({ cli: 'x', state, read_budget_bytes: 30, hard_read_budget: true,
      keep: { a_db: ROWS }, jobs: [{ identity: ID(1), name: '/d/a.MP4', owner_db: 'a_db' }] },
    { files, sql, skipEmbed: true, makeSound: async identity => {
      reserveSpan(25, { identity });
      assert.throws(() => reserveSpan(10, { identity }), /read_cap_reached/);
      return { read_bytes: 25 };
    }, hear: async () => { heard = true; } });
    assert.deepEqual([heard, answer.done, answer.failed, answer.files_bytes_reserved], [false, 0, 1, 25]);
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test('a configured native SQL reader takes both lookup and keep without calling the door', async () => {
  const state = mkdtempSync(join(tmpdir(), 'transcribe-'));
  try {
    const calls = join(state, 'sql.jsonl');
    const command = `const fs = require('node:fs');
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const input = JSON.parse(line);
        fs.appendFileSync(process.argv[1], JSON.stringify(input) + '\\n');
        const statements = input.then === 'rollback'
          ? [{rows: [{identity: ${JSON.stringify(ID(2))}, facts: {}}]}, {rows: []}]
          : [{rows: []}, {rows: []}];
        console.log(JSON.stringify({ result: { statements } }));
      });`;
    const read = async (identity, offset, length) => {
      assert.equal(identity, ID(2));
      assert.equal(offset, 0);
      return { total: length, bytes: Buffer.alloc(length) };
    };
    read.call = async op => op === 'find_file' ? { byte_length: 20 } : { results: [] };
    // This computer's run-sql settings name the local reader (the one place a computer names it), in a home of the test's own.
    mkdirSync(join(state, '.config', 'run-sql-in-my-database'), { recursive: true });
    writeFileSync(join(state, '.config', 'run-sql-in-my-database', 'settings.json'), JSON.stringify({ local_reader: [process.execPath, '-e', command, calls] }));
    const answer = await transcribeRecordings({ cli: '/missing-door', state, keep: { a_db: ROWS },
      jobs: [{ identity: ID(1), name: '/d/a.MP4', owner_db: 'a_db' }] },
    { read, home: state, skipEmbed: true, makeSound: async () => { throw new Error('kept sound was ignored'); }, hear: async () => ({ duration: 2, segments: [{ start: 0, end: 1, text: 'hi' }], seconds: 0 }) });
    await assert.rejects(transcribeRecordings({ cli: 'x', state, keep: {}, jobs: [], sql_reader: { argv: ['/bin/sh'] } }, { read }),
      /sql_reader is not an input/);
    const [lookup, keep] = readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(answer.done, 1);
    assert.deepEqual([lookup.database, lookup.then, keep.database, keep.then], ['a_db', 'rollback', 'a_db', 'commit']);
    assert.match(keep.statements[0].sql, /^delete from lines/);
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test('a sound kept before the compact form is read once and kept again compact under the same thing, naming the old file', async () => {
  const state = mkdtempSync(join(tmpdir(), 'transcribe-'));
  try {
    const things = [];
    const read = async (identity, offset, length) => ({ total: 40, bytes: Buffer.alloc(length) });
    read.call = async (op) => op === 'read_file_results' ? { results: [] } : { byte_length: 40 };
    const old = { format: 'wav', name: '/2026-09-23/X.wav', start_s: 0, seconds: 30, sample_rate: 48000, channels: 2, codec: 'twos', read_bytes: 900, file_bytes: 60000 };
    const sql = async (db, statements) => (/recording_sound' and/.test(statements[0].sql) ? { rows: [{ rows: [{ identity: ID(9), facts: old }] }] }
      : (/insert into things/.test(statements[0].sql) && things.push(statements[0]), { rows: [] }));
    await transcribeRecordings({ cli: 'x', state, videos_at_once: 1, keep: { a_for_who_runs_it: ROWS }, keep_sound: { made_by: 'tester' },
      jobs: [{ identity: ID(1), name: '/2026-09-23/X.MP4', owner_db: 'a_for_who_runs_it' }] },
    { skipEmbed: true, read, sql, compact: async () => 80, keepFile: async () => ({ identity: ID(7), name: '/2026-09-23/X.flac', bytes: 80 }),
      hear: async () => ({ duration: 2, segments: [{ start: 0, end: 1, text: 'hi' }], seconds: 0 }) });
    const line = JSON.parse(readFileSync(join(state, 'done.jsonl'), 'utf8').trim());
    assert.deepEqual(line.sound_kept.replaced, { identity: ID(9), name: '/2026-09-23/X.wav' });
    assert.equal(things.length, 1);
    assert.equal(things[0].params[3], ID(7));
    const facts = JSON.parse(things[0].params[4]);
    assert.deepEqual([facts.format, facts.sample_rate, facts.channels, facts.source_sample_rate, facts.source_channels, facts.source_codec, facts.read_bytes], ['flac', 22050, 1, 48000, 2, 'twos', 900]);
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test('a pause file starts no new recording and lets the one reading finish', async () => {
  const state = mkdtempSync(join(tmpdir(), 'transcribe-'));
  try {
    const read = async (identity, offset, length) => ({ total: 40, bytes: Buffer.alloc(length) });
    read.call = async (op) => op === 'read_file_results' ? { results: [] } : { byte_length: 40 };
    const sql = async (db, statements) => (/recording_sound/.test(statements[0].sql) ? { rows: [{ rows: [{ identity: ID(9), facts: { format: 'flac' } }] }] } : { rows: [] });
    // The first recording's hearing writes the pause: it finishes, the other three never start.
    const hear = async () => { writeFileSync(join(state, 'pause'), ''); return { duration: 2, segments: [{ start: 0, end: 1, text: 'hi' }], seconds: 0 }; };
    const answer = await transcribeRecordings({ cli: 'x', state, videos_at_once: 1, keep: { a_db: ROWS },
      jobs: [ID(1), ID(2), ID(3), ID(4)].map(identity => ({ identity, name: `/d/${identity.slice(3, 6)}.MP4`, owner_db: 'a_db' })) },
    { skipEmbed: true, read, sql, hear });
    assert.deepEqual({ done: answer.done, failed: answer.failed, paused: answer.paused, bytes: answer.files_bytes_read }, { done: 1, failed: 0, paused: true, bytes: 40 });
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test('a recording its owner marked damaged is skipped and never read', async () => {
  const state = mkdtempSync(join(tmpdir(), 'transcribe-'));
  try {
    const made = [];
    const read = async () => { throw new Error('no read expected'); };
    read.call = async () => ({ results: [] });
    const sql = async (db, statements) => (/recording_sound/.test(statements[0].sql)
      ? { rows: [{ rows: [] }, { rows: statements[1].params[0] === ID(1) ? [{ damaged: { reason: 'no moov box' } }] : [] }] } : { rows: [] });
    const answer = await transcribeRecordings({ cli: 'x', state, videos_at_once: 1, keep: { a_db: ROWS },
      jobs: [ID(1), ID(2)].map(identity => ({ identity, name: `/d/${identity.slice(3, 6)}.MP4`, owner_db: 'a_db' })) },
    { skipEmbed: true, read, sql, makeSound: async (identity) => { made.push(identity); return { read_bytes: 1 }; }, hear: async () => ({ duration: 2, segments: [{ start: 0, end: 1, text: 'hi' }], seconds: 0 }) });
    assert.deepEqual({ damaged: answer.damaged, done: answer.done, failed: answer.failed }, { damaged: 1, done: 1, failed: 0 });
    assert.deepEqual(made, [ID(2)]);
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test('a derived sound is named by its recording\'s own day', () => {
  assert.equal(dayOf('/2026-08-28/C8559.MP4'), '2026-08-28');
  assert.equal(dayOf('/Recordings/a/b.mp4'), null);
  assert.throws(() => soundThingStatement({ identity: ID(1), name: 'A' }, 'bad owner', {}, {}), /plain lower-case name/);
});

test('run through a linked folder (how a placed tool is named) it still answers as a program', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'transcribe-link-'));
  try {
    const tool = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    symlinkSync(tool, join(tmp, 'tools'));
    const r = spawnSync(process.execPath, [join(tmp, 'tools', 'audio-transcription', 'batch', 'transcribe-an-owners-recordings.mjs')],
      { input: JSON.stringify({ cli: 'x', state: join(tmp, 'state'), jobs: [], keep: {} }), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout.trim()).jobs, 0, 'one answer line, not silence');
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test('the workflow handback envelope reads the same batch request as bare stdin', () => {
  const directory = mkdtempSync(join(tmpdir(), 'transcribe-request-'));
  try {
    const program = fileURLToPath(new URL('../batch/transcribe-an-owners-recordings.mjs', import.meta.url));
    const request = join(directory, 'batch request.json');
    const input = JSON.stringify({ cli: 'unused', state: join(directory, 'state'), jobs: [], keep: {}, hard_read_budget: true, read_budget_bytes: 80_000_000 });
    writeFileSync(request, input);
    const call = input => {
      const result = spawnSync(process.execPath, [program], { input, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    assert.deepEqual(call(JSON.stringify({ request })), call(input));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('unproven hearing neither replaces existing transcript rows nor records completion', async () => {
  const WORDS = { ...ENTRY, segment: { ...ENTRY.segment, words: 'words' } };
  const valid = { start: 0, end: 1, text: 'hi', words: [{word:'hi',start:0,end:1}] };
  const invalid = [
    {duration:2,segments:[]}, {duration:2,segments:[{...valid,text:'  '}]}, {heard_whole:false,duration:2,segments:[valid]},
    {duration:2,segments:[{...valid,end:-1}]}, {duration:2,segments:[{...valid,words:[]}]},
    {duration:2,segments:[{...valid,words:[{word:'hi',start:1,end:0}]}]},
    {segments:[valid]}, {duration:2,segments:[{...valid,text:'hi again'}]},
    {duration:2,segments:[{...valid,text:'  '},{start:1,end:2,text:'kept',words:[{word:'kept',start:1,end:2}]}]},
  ];
  for (const heard of invalid) {
    const state = mkdtempSync(join(tmpdir(), 'transcribe-unproven-'));
    try {
      const writes = [];
      const read = async () => ({ total:0, bytes:Buffer.alloc(0) });
      read.call = async () => ({ results: [] });
      const sql = async (db, statements, then) => {
        if (then === 'rollback') return {rows:[{rows:[]},{rows:[]}]};
        writes.push(statements);
        return {rows:[]};
      };
      const answer = await transcribeRecordings({cli:'x',state,keep:{a_db:WORDS},jobs:[{identity:ID(1),name:'A.MP4',owner_db:'a_db'}]},
        {skipEmbed:true,read,sql,makeSound:async()=>({read_bytes:1}),hear:async()=>({...heard,seconds:0.1})});
      assert.deepEqual([answer.done,answer.failed,writes.length],[0,1,0]);
      const failures = readFileSync(join(state,'failed.jsonl'),'utf8');
      assert.match(failures,/existing transcript left unchanged/);
      assert.throws(()=>readFileSync(join(state,'done.jsonl'),'utf8'),{code:'ENOENT'});
    } finally {rmSync(state,{recursive:true,force:true});}
  }
});

const hearingFixture = script => spawn(process.execPath, ['-e', script], {stdio:['pipe','pipe','ignore']});
const hearingFixtureQueue = `require('node:readline').createInterface({input:process.stdin}).on('line', l=>{const j=JSON.parse(l);`;
test('a live but unresponsive hearing worker has a bounded active request and fails queued recordings', {timeout:3000}, async () => {
  const child=hearingFixture('process.stdin.resume(); setInterval(()=>{},1000);');
  const closed=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})));
  try {
    const hear=hearingWorkerRequests(child,{timeoutMs:100});
    const results=await Promise.allSettled([hear('a','a'),hear('b','b')]);
    assert.ok(results.every(r=>r.status==='rejected' && /deadline exceeded/.test(r.reason.message)));
    assert.deepEqual(await closed,{code:null,signal:'SIGKILL'});
    await assert.rejects(hear('c','c'),/deadline exceeded/);
  } finally {if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');}
});
test('a completed hearing request cancels its timer and the next request receives a fresh deadline', {timeout:5000}, async () => {
  const child=hearingFixture(hearingFixtureQueue+`console.log(JSON.stringify({out:j.out,seconds:1}));});`);
  try {
    const hear=hearingWorkerRequests(child,{timeoutMs:1000});
    assert.deepEqual(await hear('a','a'),{out:'a',seconds:1});
    await new Promise(resolve=>setTimeout(resolve,1100));
    assert.deepEqual(await hear('b','b'),{out:'b',seconds:1});
  } finally {child.stdin.end();}
});
test('a dead hearing worker rejects current and queued recordings instead of leaving them hanging', {timeout:3000}, async () => {
  const child=hearingFixture('process.exit(7)'); const hear=hearingWorkerRequests(child);
  const results=await Promise.allSettled([hear('a','a'),hear('b','b')]);
  assert.ok(results.every(r=>r.status==='rejected'));
});
test('a per-recording model error does not poison the next queued recording', {timeout:3000}, async () => {
  const child=hearingFixture(hearingFixtureQueue+`console.log(JSON.stringify(j.wav==='bad'?{out:j.out,error:'model error'}:{out:j.out,seconds:1}));});`);
  try {
    const hear=hearingWorkerRequests(child);
    const results=await Promise.allSettled([hear('bad','a'),hear('good','b')]);
    assert.equal(results[0].status,'rejected');
    assert.deepEqual(results[1],{status:'fulfilled',value:{out:'b',seconds:1}});
  } finally {child.stdin.end();}
});
test('malformed and foreign hearing output fail without accepting a different recording', {timeout:3000}, async () => {
  for(const line of ['not json','{"out":"foreign"}']) {
    const child=hearingFixture(hearingFixtureQueue+`console.log(${JSON.stringify(line)});});`);
    try {
      const hear=hearingWorkerRequests(child);
      await assert.rejects(hear('a','a'),/Invalid|Unexpected/);
      await assert.rejects(hear('b','b'),/Invalid|Unexpected/);
    } finally {child.stdin.end();}
  }
});

test('the timed-segment query finds a recording by its entry reference or by its media and replace_where, and counts only non-empty words when the shape keeps them', () => {
  const entry = timedSegmentQuery({ ...ENTRY, segment: { ...ENTRY.segment, words: 'words' } }, { identity: ID(1) });
  assert.equal(entry.sql, "select 1 as timed from talk_line where talk_ref = $1 and words is not null and words not in ('', '[]') limit 1");
  assert.deepEqual(entry.params, [`talk:${ID(1).slice(3, 19)}`]);
  const rows = timedSegmentQuery({ ...ROWS, segment: { ...ROWS.segment, words: 'word_timings' } }, { identity: ID(2) });
  assert.match(rows.sql, /^select 1 as timed from lines where media = \$1 and line_kind = \$2 and word_timings is not null and word_timings not in \('', '\[\]'\) limit 1$/);
  assert.deepEqual(rows.params, [ID(2), 'own recording']);
  assert.doesNotMatch(timedSegmentQuery(ROWS, { identity: ID(2) }).sql, /word/);
  assert.throws(() => timedSegmentQuery({ segment: { ...ROWS.segment, media: 'm; drop' } }, { identity: ID(2) }), /plain lower-case name/);
});

test('one footage row makes one request file, zero jobs when it is already timed, and a refusal when its owner names no shape', async () => {
  const root = mkdtempSync(join(tmpdir(), 'request-one-'));
  try {
    const footage = { row_id: 'thing:a', identity: ID(3), name: 'C0001.MP4', owner_db: 'a_db' };
    const asked = [];
    const sqlWith = timed => async (database, statements, then) => { asked.push({ database, statements, then }); return { rows: [{ rows: timed ? [{ timed: 1 }] : [] }] }; };
    const input = { footage, owner_keep_shape: ROWS, cli: 'x', computer: 'a-pin', state_root: root };
    const made = await requestOneRecording(input, { sql: sqlWith(false) });
    assert.equal(made.jobs, 1);
    assert.equal(made.request, join(root, ID(3).slice(3, 19), 'request.json'));
    assert.deepEqual(JSON.parse(readFileSync(made.request, 'utf8')), { cli: 'x', computer: 'a-pin', state: join(root, ID(3).slice(3, 19)),
      jobs: [{ identity: ID(3), name: 'C0001.MP4', owner_db: 'a_db' }], keep: { a_db: ROWS }, videos_at_once: 1,
      caller: `transcribe:${ID(3).slice(3)}` });
    const retry = await requestOneRecording(input, { sql: sqlWith(false) });
    const next = await requestOneRecording({ ...input, footage: { ...footage, identity: ID(4) } }, { sql: sqlWith(false) });
    const callerOf = ({ request }) => JSON.parse(readFileSync(request, 'utf8')).caller;
    assert.equal(callerOf(retry), callerOf(made), 'retrying the same recording keeps its Files accounting');
    assert.notEqual(callerOf(next), callerOf(made), 'another recording has its own Files accounting');
    assert.deepEqual([asked[0].database, asked[0].then], ['a_db', 'rollback'], 'the lookup writes nothing');
    assert.deepEqual(await requestOneRecording(input, { sql: sqlWith(true) }), { request: '', jobs: 0 });
    await assert.rejects(requestOneRecording({ ...input, owner_keep_shape: null }, { sql: sqlWith(false) }), /names no segment shape for a_db/);
    await assert.rejects(requestOneRecording({ ...input, footage: { ...footage, identity: 'nope' } }, { sql: sqlWith(false) }), /footage needs identity/);
    await assert.rejects(requestOneRecording({ ...input, footage: { ...footage, owner_db: 'a; drop' } }, { sql: sqlWith(false) }), /footage needs identity/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('run as a program the request builder answers one error line with exit 2 when the shape is missing', () => {
  const program = fileURLToPath(new URL('../batch/request-one-recording.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [program], { input: JSON.stringify({ footage: { identity: ID(3), name: 'C.MP4', owner_db: 'a_db' }, cli: 'x' }), encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(JSON.parse(r.stdout.trim()).error, /names no segment shape/);
});

test('find_next chooses the owner\'s next footage with no timed segments, leaving out what this computer already settled', async () => {
  const root = mkdtempSync(join(tmpdir(), 'find-next-'));
  try {
    const heard = ID(5).slice(3, 19), failedNow = ID(6).slice(3, 19), failedLongAgo = ID(7).slice(3, 19);
    for (const [key, file, age] of [[heard, 'done.jsonl', 0], [failedNow, 'failed.jsonl', 0], [failedLongAgo, 'failed.jsonl', 3 * 86_400_000]]) {
      mkdirSync(join(root, key));
      writeFileSync(join(root, key, file), '{}\n');
      if (age) { const old = new Date(Date.now() - age); utimesSync(join(root, key, file), old, old); }
    }
    mkdirSync(join(root, 'not-a-key'));
    assert.deepEqual(settledKeys(root, 86_400_000).sort(), [heard, failedNow].sort(), 'heard and lately failed are settled; an old failure is tried again');
    assert.deepEqual(settledKeys(join(root, 'missing'), 1), []);
    const query = untimedFootageQuery({ ...ROWS, segment: { ...ROWS.segment, words: 'word_timings' } }, 7, [heard]);
    assert.match(query.sql, /from public\.things t\s+where t\.kind = 'footage'/);
    assert.match(query.sql, /not exists \(\s+select 1 from public\.things damaged where damaged\.identity = t\.identity/);
    assert.match(query.sql, /substr\(t\.identity, 4, 16\) <> all\(\$3::text\[\]\)/);
    assert.match(query.sql, /t\.identity not in \(select media from lines where media is not null and line_kind = \$2 and word_timings is not null and word_timings not in \('', '\[\]'\)\)/);
    assert.deepEqual(query.params, [query.params[0], 'own recording', [heard], 7]);
    assert.match(untimedFootageQuery(ENTRY, undefined, []).sql, /'talk:' \|\| substr\(t\.identity, 4, 16\) not in \(select talk_ref from talk_line/);
    assert.throws(() => untimedFootageQuery({ segment: { table: 'lines; drop', media: 'media' } }, 1), /segment\.table must be a plain lower-case name/);

    const asked = [];
    const sqlGives = rows => async (database, statements, then) => { asked.push({ database, statements, then }); return { rows: [{ rows }] }; };
    const input = { find_next: { owner_db: 'a_db' }, owner_keep_shape: ROWS, cli: 'x', state_root: root };
    const made = await requestOneRecording(input, { sql: async (database, statements, then) => {
      asked.push({ database, statements, then });
      return { rows: [{ rows: statements[0].sql.startsWith('select t.identity') ? [{ identity: ID(8), name: 'C0008.MP4' }] : [] }] };
    } });
    assert.equal(made.jobs, 1);
    assert.deepEqual(JSON.parse(readFileSync(made.request, 'utf8')).jobs, [{ identity: ID(8), name: 'C0008.MP4', owner_db: 'a_db' }]);
    assert.deepEqual(asked[0].statements[0].params.at(-2), [heard, failedNow].sort(), 'the settled keys go to the query, so they never fill its window');
    assert.deepEqual(await requestOneRecording(input, { sql: sqlGives([]) }), { request: '', jobs: 0 }, 'nothing left to hear is zero jobs');
    await assert.rejects(requestOneRecording({ ...input, owner_keep_shape: null }, { sql: sqlGives([]) }), /names no segment shape for a_db/);
    await assert.rejects(requestOneRecording({ ...input, find_next: { owner_db: 'a; drop' } }, { sql: sqlGives([]) }), /find_next needs owner_db/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('only the vector indexes the keep shape names are made after a recording is kept; a shape that names none refreshes every index', async () => {
  assert.deepEqual(embedIndexIds({ a_db: { ...ROWS, embed_index_ids: ['idx:a'] } }, 'a_db'), ['idx:a']);
  assert.equal(embedIndexIds({ a_db: ROWS }, 'a_db'), null);
  assert.equal(embedIndexIds({ a_db: { ...ROWS, embed_index_ids: [] } }, 'a_db'), null);
  assert.equal(embedIndexIds({ a_db: ROWS }, 'other_db'), null);
  const asked = [];
  const run = async (keep) => {
    const state = mkdtempSync(join(tmpdir(), 'transcribe-'));
    try {
      const read = async () => ({ total: 0, bytes: Buffer.alloc(0) });
      read.call = async () => ({ results: [{ value: null }] });
      const sql = async (db, statements) => (/recording_sound/.test(statements[0].sql) ? { rows: [{ rows: [] }] } : { rows: [] });
      return await transcribeRecordings({ cli: 'x', computer: 'a-pin', state, keep, jobs: [{ identity: ID(7), name: '/d/C1.MP4', owner_db: 'a_db' }] },
        { read, sql, makeSound: async () => ({ read_bytes: 1 }), hear: async () => ({ duration: 2, seconds: 0.1, segments: [{ start: 1, end: 2, text: 'hi' }] }),
          keepVectors: async input => { asked.push(input); return { database: input.database, embedded: 1 }; } });
    } finally { rmSync(state, { recursive: true, force: true }); }
  };
  await run({ a_db: { ...ROWS, embed_index_ids: ['idx:a'] } });
  await run({ a_db: ROWS });
  assert.deepEqual(asked, [{ cli: 'x', database: 'a_db', computer: 'a-pin', index_ids: ['idx:a'] }, { cli: 'x', database: 'a_db', computer: 'a-pin' }]);
});

test('a decoder-reported corrupt PCM packet cannot become a successful aligned sound', async t => {
  for (const program of ['ffmpeg', 'ffprobe']) {
    if (spawnSync(program, ['-version'], { stdio: 'ignore' }).status !== 0) {
      t.skip(program + ' is not installed'); return;
    }
  }
  const { alignedSoundOfAVideo } = await import('../do-work/aligned-sound-of-a-video.mjs');
  const folder = mkdtempSync(join(tmpdir(), 'aligned-sound-corrupt-packet-'));
  try {
    // A two-second, mono, 16 kHz, signed 16-bit PCM WAV, with a truncated
    // variant whose declared payload ends mid-sample. No account media is read.
    const wav = Buffer.alloc(44 + 64000);
    wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write('data', 36); wav.writeUInt32LE(64000, 40);
    for (let at = 44; at < wav.length; at += 2) wav.writeInt16LE(1000, at);
    const valid = join(folder, 'valid.wav'), corrupt = join(folder, 'corrupt.wav');
    writeFileSync(valid, wav); writeFileSync(corrupt, wav.subarray(0, 20001));
    const result = await alignedSoundOfAVideo(valid, join(folder, 'valid-output.wav'));
    assert.equal(result.seconds, 2);
    await assert.rejects(alignedSoundOfAVideo(corrupt, join(folder, 'corrupt-output.wav')), /ffmpeg.*failed/i);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
