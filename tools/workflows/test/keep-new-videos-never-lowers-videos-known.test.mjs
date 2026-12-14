// tools/workflows/test/keep-new-videos-never-lowers-videos-known.test.mjs
// The known bad: a recount of 17 videos replaced a channel's 361 known videos. The corrected recount step's own SQL runs on a real
// in-memory Postgres: a lower or equal count leaves the row alone, a higher count raises it.
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { correctedDefinition, correction } from '../do-work/correct-checks-read-bindings.mjs';

// The step exactly as the stored recipe held it on Dec 13 2026, before the correction.
const before = JSON.parse(readFileSync(new URL('./fixtures/keep-new-videos-recount-before-never-lowers.json', import.meta.url), 'utf8'));
const oldSql = before.config.input.statements[0].sql;
const feed = () => ({ steps: [structuredClone(before)], edges: [] });
const record = () => correction('keep-new-videos-never-lowers-videos-known');
const correctedSql = () => correctedDefinition(feed(), record()).definition.steps[0].config.input.statements[0].sql;

async function channel(held, found) {
  const db = new PGlite();
  await db.exec(`create table public.video_channels (id text primary key, channel text, platform text, handle text, channel_id text, videos_known text);
    create table public.inspiration_videos (id text primary key, source text);
    insert into public.video_channels values ('c1','Chan','youtube','@chan','UC1',${held === null ? 'null' : `'${held}'`});
    insert into public.inspiration_videos select 'v'||g, 'Chan (youtube @chan)' from generate_series(1, ${found}) g;`);
  return db;
}
const known = async db => (await db.query(`select videos_known from public.video_channels where id='c1'`)).rows[0].videos_known;

async function recount(held, found) {
  const db = await channel(held, found);
  const { rows } = await db.query(correctedSql(), ['c1', 'UC1', true]);
  const result = { rows_changed: rows.length, videos_known: await known(db) };
  await db.close();
  return result;
}

test('the old SQL lowered 361 to 17 (the known bad), so the test measures the right thing', async () => {
  const db = await channel('361', 17);
  await db.query(oldSql, ['c1', 'UC1', true]);
  assert.equal(await known(db), '17');
  await db.close();
});

test('a recount that finds 17 leaves the 361 the row holds', async () => {
  assert.deepEqual(await recount('361', 17), { rows_changed: 0, videos_known: '361' });
});

test('an equal count changes nothing and a higher count raises the row', async () => {
  assert.deepEqual(await recount('17', 17), { rows_changed: 0, videos_known: '17' });
  assert.deepEqual(await recount('17', 40), { rows_changed: 1, videos_known: '40' });
});

test('a row with no count takes the first count, and a count written with words is read by its digits', async () => {
  assert.deepEqual(await recount(null, 5), { rows_changed: 1, videos_known: '5' });
  assert.deepEqual(await recount('361 videos', 17), { rows_changed: 0, videos_known: '361 videos' });
});

test('a second apply of the correction changes nothing', () => {
  const first = correctedDefinition(feed(), record());
  assert.equal(first.changed, true);
  assert.equal(correctedDefinition(first.definition, record()).changed, false);
});
