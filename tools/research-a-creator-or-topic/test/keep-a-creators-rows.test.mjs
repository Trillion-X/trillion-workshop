// The creator rows keeper sends transcripts to passages only and every other table to its schema only, cut as the Nov 21
// 2026 move cut them, so a transcript kept again lands on the same passage ids.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cut, keepInSchema, keepPassages, passagesOf, rowLines, rowsToKeep } from '../do-work/keep-a-creators-rows.mjs';

const sentence = n => `Sentence number ${n} says one plain thing about the swing. `;
const long = Array.from({ length: 120 }, (_, n) => sentence(n)).join('');

test('a long transcript is cut into pieces of at most about 2,000 characters that end at a sentence end, with nothing lost', () => {
  const pieces = cut(long);
  assert.ok(pieces.length > 1);
  for (const piece of pieces.slice(0, -1)) {
    assert.ok(piece.length >= 1500 && piece.length <= 2001, `length ${piece.length}`);
    assert.match(piece, /[.!?]$/);
  }
  assert.equal(pieces.join(' ').replace(/\s+/g, ' '), long.trim().replace(/\s+/g, ' '));
  assert.deepEqual(cut('short words'), ['short words']);
  assert.deepEqual(cut(''), []);
});

test('each passage names the transcript and its number, its kind, link, creator, date and title', () => {
  const [first, second] = passagesOf({ id: 'record:video-transcripts:yt-a', text: long, kind: 'short', source_url: 'https://y/a', creator: 'C', published: '2026-11-01', video: 'T' });
  assert.deepEqual({ ...first, words: undefined }, { came_from: 'record:video-transcripts:yt-a#1', words: undefined, source_kind: 'transcript-short', source_url: 'https://y/a', creator: 'C', published: '2026-11-01', title: 'T' });
  assert.equal(second.came_from, 'record:video-transcripts:yt-a#2');
});

test('caption passages preserve source cue starts without changing existing numbering', () => {
  const lines = Array.from({ length: 50 }, (_, n) => [n * 2, sentence(n)]);
  const text = lines.map(([, words]) => words.trim()).join(' ');
  const row = { id: 'vid', text, kind: 'video', source_url: 'https://y/a' };
  const untimed = passagesOf(row);
  const timed = passagesOf({ ...row, caption_lines: lines, study_only: true });
  assert.deepEqual(timed.map(p => p.came_from), untimed.map(p => p.came_from));
  assert.deepEqual(timed.map(p => p.words), untimed.map(p => p.words));
  assert.equal(timed[0].start_s, 0);
  assert.ok(timed[1].start_s > 0);
  assert.ok(timed.every(p => p.source_kind === 'transcript-video-study-only' && !('end_s' in p)));
  assert.throws(() => passagesOf({ ...row, text: 'only a prefix', caption_lines: lines }), /do not match/);
  assert.throws(() => passagesOf({ ...row, caption_lines: [[2, 'one'], [1, 'two']] }), /ordered/);
  assert.throws(() => passagesOf({ id: 'vid', text: 'one', caption_lines: [[0, 'one'], [2, 'two']] }), /do not match/);
});

test('transcripts go only to passages and the other tables only to their schema', () => {
  const lines = [
    JSON.stringify({ table: 'video_transcripts', row: { id: 't1', text: 'a' } }),
    JSON.stringify({ table: 'inspiration_videos', row: { id: 'v1' } }),
    JSON.stringify({ table: 'video_files', row: { id: 'f1' } }),
  ];
  assert.deepEqual(Object.keys(rowsToKeep(lines, true)), ['video_transcripts']);
  assert.deepEqual(Object.keys(rowsToKeep(lines, false)).sort(), ['inspiration_videos', 'video_files']);
  assert.throws(() => rowsToKeep([JSON.stringify({ table: 'x;drop', row: {} })], true), /not a table name/);
});

test('a transcript kept again with fewer passages writes its own and leaves the ones past its new last one in place', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  await db.exec(`create table passages (id text primary key, came_from text, words text, source_kind text, source_url text,
    creator text, published text, title text, start_s double precision, end_s double precision)`);
  // pg's client answers rowCount; PGlite answers affectedRows.
  const client = { query: async (sql, params) => { const r = await db.query(sql, params); return { rows: r.rows, rowCount: r.affectedRows }; } };
  const long = Array.from({ length: 30 }, (_, i) => `Sentence number ${i} says something about the swing. `.repeat(4)).join('');
  const first = await keepPassages(client, [{ id: 'video-1', kind: 'youtube', text: long }]);
  assert.ok(first.passages > 2);
  await db.query(`insert into passages (id, came_from, words) values ('someone-elses', 'video-2#1', 'not in this batch')`);
  const again = await keepPassages(client, [{ id: 'video-1', kind: 'youtube', text: 'Now it is short.' }]);
  assert.deepEqual(again, { passages: 1, past_last: first.passages - 1 });
  const { rows } = await db.query(`select came_from, words from passages order by came_from`);
  assert.equal(rows.length, first.passages + 1, 'no passage was deleted');
  assert.equal(rows.find(r => r.came_from === 'video-1#1').words, 'Now it is short.');
  assert.ok(rows.some(r => r.came_from === `video-1#${first.passages}`), 'a passage past the new last one stays');
  assert.ok(rows.some(r => r.came_from === 'video-2#1'), 'a row the batch did not name stays');

  const timing = { id: 'source', kind: 'video', source_url: 'https://y/a' };
  await keepPassages(client, [{ ...timing, study_only: true, caption_lines: [[2, 'Same words.']] }]);
  await keepPassages(client, [{ ...timing, text: 'Same words.' }]);
  const current = () => db.query(`select source_kind, start_s, end_s from passages where came_from='source#1'`);
  assert.deepEqual((await current()).rows, [{ source_kind: 'transcript-video-study-only', start_s: 2, end_s: null }]);
  await keepPassages(client, [{ ...timing, text: 'Changed words.' }]);
  assert.deepEqual((await current()).rows, [{ source_kind: 'transcript-video-study-only', start_s: null, end_s: null }]);
  await db.close();
});

test('a rows file is read from Files by identity or name, and a path on this computer is refused', async () => {
  const text = '{"table":"inspiration_videos","row":{"id":"a"}}\n{"table":"video_transcripts","row":{"id":"b"}}\n';
  const asked = [];
  const files = { async call(name, args) { asked.push([name, args.name_or_identity]); return name === 'show_file' ? { byte_length: Buffer.byteLength(text) } : { encoding: 'base64', content: Buffer.from(text).toString('base64'), bytes_returned: Buffer.byteLength(text) }; } };
  for (const argument of ['1f:' + 'a'.repeat(64), '/2026-12-13/rows-acme-001.jsonl']) {
    const lines = await rowLines(files, argument);
    assert.equal(lines.length, 2);
    assert.deepEqual(Object.keys(rowsToKeep(lines, false)), ['inspiration_videos']);
    assert.deepEqual(Object.keys(rowsToKeep(lines, true)), ['video_transcripts']);
  }
  assert.deepEqual(asked.map(a => a[1]), ['1f:' + 'a'.repeat(64), '1f:' + 'a'.repeat(64), '/2026-12-13/rows-acme-001.jsonl', '/2026-12-13/rows-acme-001.jsonl']);
  for (const path of ['/work/rows.jsonl', 'rows.jsonl', './rows.jsonl', '1f:abc']) await assert.rejects(rowLines(files, path), /not a Files identity or a Files name/);
});

async function library() {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  await db.exec(`create table video_channels (id text primary key, channel text, platform text, handle text, videos_known text, transcripts text, channel_id text, extra text);
    create table creator_templates (id text primary key, creator text, kept_at timestamptz not null, cites jsonb);`);
  return { db, client: { query: async (sql, params) => { const r = await db.query(sql, params); return { rows: r.rows, rowCount: r.affectedRows }; } } };
}

test('a template row that names no kept_at is given the time of the keeping, one that names it keeps its own', async () => {
  const { db, client } = await library();
  const now = () => new Date('2026-12-13T21:00:00Z');
  await keepInSchema(client, 'public', 'creator_templates', [{ id: 'a', creator: 'x', cites: [] }, { id: 'b', creator: 'x', kept_at: '2026-01-02T12:00:00Z', cites: [] }], {}, now);
  const { rows } = await db.query(`select id, kept_at::text from creator_templates order by id`);
  assert.deepEqual(rows.map(r => [r.id, r.kept_at.slice(0, 10)]), [['a', '2026-12-13'], ['b', '2026-01-02']]);
});

test('a channel the library already holds is kept on its own row, the one with a channel_id, and the other row for it says duplicate_of and keeps its counts', async () => {
  const { db, client } = await library();
  await db.exec(`insert into video_channels values ('record:video-channels:youtube-UC1', 'Carson Scott', 'youtube', '@NCarsonScott', null, null, 'UC1', null),
    ('record:video-channels:youtube-n-carson-scott', 'Carson Scott', 'youtube', 'ncarsonscott', '12', null, null, '{"note":"kept"}')`);
  const kept = await keepInSchema(client, 'public', 'video_channels', [{ id: 'record:video-channels:youtube-carson-scott-ncarsonscott', channel: 'Carson Scott', platform: 'youtube', handle: '@NCarsonScott', videos_known: '60', transcripts: '2' }], {});
  assert.deepEqual(kept, { updated: 2, inserted: 0 });
  const { rows } = await db.query(`select id, videos_known, transcripts, extra from video_channels order by id`);
  assert.equal(rows.length, 2, 'no third row');
  const main = rows.find(r => r.id.endsWith('UC1'));
  assert.deepEqual([main.videos_known, main.transcripts], ['60', '2']);
  const other = rows.find(r => r.id.endsWith('n-carson-scott'));
  assert.equal(other.videos_known, '12');
  assert.deepEqual(JSON.parse(other.extra), { note: 'kept', duplicate_of: 'record:video-channels:youtube-UC1' });
});

test('a creator file that names a channel by its id is kept on the row that holds that channel id, never on a second row', async () => {
  const { db, client } = await library();
  await db.exec(`insert into video_channels values ('record:video-channels:youtube-UC4bcrYrEInyNcnyTvZLx0bA', 'tennis Brothers', 'youtube', '@tennisbrothers', null, null, 'UC4bcrYrEInyNcnyTvZLx0bA', null)`);
  const kept = await keepInSchema(client, 'public', 'video_channels', [{ id: 'record:video-channels:youtube-tennis-brothers-uc4bcryreinyncnytvzlx0ba', channel: 'tennis Brothers', platform: 'youtube', handle: 'UC4bcrYrEInyNcnyTvZLx0bA', videos_known: '1252' }], {});
  assert.deepEqual(kept, { updated: 1, inserted: 0 });
  const { rows } = await db.query('select id, handle, channel_id, videos_known from video_channels');
  assert.deepEqual(rows, [{ id: 'record:video-channels:youtube-UC4bcrYrEInyNcnyTvZLx0bA', handle: '@tennisbrothers', channel_id: 'UC4bcrYrEInyNcnyTvZLx0bA', videos_known: '1252' }]);
});

test('a channel kept twice by its id keeps the row with the real handle, and the pull-made row says duplicate_of it', async () => {
  const { db, client } = await library();
  await db.exec(`insert into video_channels values ('record:video-channels:youtube-UC4', 'tennis Brothers', 'youtube', '@tennisbrothers', null, null, 'UC4bcrYrEInyNcnyTvZLx0bA', null),
    ('record:video-channels:youtube-tennis-brothers-uc4', 'tennis Brothers', 'youtube', 'UC4bcrYrEInyNcnyTvZLx0bA', '1252', null, 'UC4bcrYrEInyNcnyTvZLx0bA', null)`);
  await keepInSchema(client, 'public', 'video_channels', [{ id: 'record:video-channels:youtube-tennis-brothers-uc4', channel: 'tennis Brothers', platform: 'youtube', handle: 'UC4bcrYrEInyNcnyTvZLx0bA', videos_known: '1252', extra: '{"outliers":3}' }], {});
  const real = (await db.query(`select handle, videos_known, extra from video_channels where id = 'record:video-channels:youtube-UC4'`)).rows[0];
  assert.deepEqual(real, { handle: '@tennisbrothers', videos_known: '1252', extra: '{"outliers":3}' });
  const made = (await db.query(`select extra from video_channels where id = 'record:video-channels:youtube-tennis-brothers-uc4'`)).rows[0];
  assert.deepEqual(JSON.parse(made.extra), { duplicate_of: 'record:video-channels:youtube-UC4' });
});

test('an older row that holds no handle and no channel id is merged by its channel name: it says duplicate_of and its counts move to the one row', async () => {
  const { db, client } = await library();
  await db.exec(`insert into video_channels values ('record:video-channels:youtube-UC9', 'The Futur', 'youtube', '@thefutur', null, null, 'UC9', null),
    ('record:video-channels:youtube-n-the-futur', 'the futur ', 'youtube', null, '88', '4', null, null),
    ('record:video-channels:youtube-n-someone-else', 'Someone Else', 'youtube', null, '5', null, null, null)`);
  const kept = await keepInSchema(client, 'public', 'video_channels', [{ id: 'record:video-channels:youtube-UC9', channel: 'The Futur', platform: 'youtube', handle: '@thefutur', channel_id: 'UC9' }], {});
  assert.deepEqual(kept, { updated: 2, inserted: 0 });
  const { rows } = await db.query('select id, videos_known, transcripts, extra from video_channels order by id');
  const main = rows.find(r => r.id.endsWith('UC9'));
  assert.deepEqual([main.videos_known, main.transcripts], ['88', '4']);
  assert.deepEqual(JSON.parse(rows.find(r => r.id.endsWith('n-the-futur')).extra), { duplicate_of: 'record:video-channels:youtube-UC9' });
  assert.equal(rows.find(r => r.id.endsWith('someone-else')).extra, null, 'a different channel is left alone');
});

test('a channel the library does not hold yet is inserted under the row id the pull gave it', async () => {
  const { db, client } = await library();
  const kept = await keepInSchema(client, 'public', 'video_channels', [{ id: 'record:video-channels:x-new', channel: 'New', platform: 'x', handle: '@new', videos_known: '3' }], {});
  assert.deepEqual(kept, { updated: 0, inserted: 1 });
  assert.equal((await db.query('select count(*)::int n from video_channels')).rows[0].n, 1);
});
