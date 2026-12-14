// A creator with X and Instagram accounts gets watched_lists rows in the service-lists shape the active rows use (BustaJack Golf,
// Dec 13 2026: the public-feed workflow failed on both with "no feed_url"). YouTube is left to the public-feed workflow.
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { watchRows } from '../do-work/watch-rows.mjs';

const { watch } = JSON.parse(readFileSync(new URL('../do-work/pull-in-a-creator-settings.json', import.meta.url), 'utf8'));
const creator = { slug: 'bustajack-golf', name: 'BustaJack Golf', accounts: [
  { platform: 'youtube', handle: '@BustaJackGolf' }, { platform: 'x', handle: 'BustaJackGolf' }, { platform: 'instagram', handle: '@bustajackgolf' }] };
const items = [
  { platform: 'youtube', account: '@BustaJackGolf', id: 'y1' }, { platform: 'x', account: 'BustaJackGolf', id: 't1' },
  { platform: 'x', account: 'BustaJackGolf', id: 't2' }, { platform: 'instagram', account: '@bustajackgolf', id: 'c1' }];
const outlier = (platform, id) => ({ platform, id, tier: '7.5x' });

test('X and Instagram accounts with outliers each get one active service-lists row', () => {
  const lines = watchRows(creator, items, { outliers: [outlier('x', 't1'), outlier('instagram', 'c1'), outlier('youtube', 'y1')] }, watch);
  assert.deepEqual(lines.map(l => [l.table, l.row.id, l.row.list_group, l.row.is_active]),
    [['watched_lists', 'x-bustajackgolf', 'treg', true], ['watched_lists', 'instagram-bustajackgolf', 'treg', true]]);
  const [x, ig] = lines.map(l => l.row.settings);
  assert.equal(x.request.url, 'https://treg.to/call/tikhub.x.user.posts?screen_name=BustaJackGolf');
  assert.equal(ig.request.url, 'https://treg.to/call/scrapecreators.instagram.user.posts?handle=bustajackgolf');
  for (const s of [x, ig]) {
    assert.deepEqual(s.request.headers, { 'X-Treg-Token': '{credential}' });
    assert.equal(s.look_again_seconds, 1800);
    assert.equal(s.list_is_whole, false);
    assert.deepEqual(s.shape.kinds, [{ kinds: ['seed'], change: 'added' }]);
  }
  assert.equal(x.shape.items, 'data.timeline');
  assert.equal(ig.shape.key, 'code');
});

test('the shape is the one the active rows hold (x-kanekallaway, instagram-kallaway)', () => {
  assert.deepEqual(watch.shape.x, { key: 'tweet_id', carry: { chat: 'author.screen_name', words: 'text' }, items: 'data.timeline', kinds: [{ kinds: ['seed'], change: 'added' }], place: { value: 'message' }, print: ['tweet_id', 'text'] });
  assert.deepEqual(watch.shape.instagram.carry, { chat: 'user.username', words: 'caption.text' });
});

test('an account with no outlier gets no row, and a YouTube account never gets one', () => {
  assert.deepEqual(watchRows(creator, items, { outliers: [outlier('youtube', 'y1')] }, watch), []);
  assert.equal(watchRows(creator, items, { outliers: [outlier('x', 't2')] }, watch).length, 1);
});

test('an outlier id that belongs to another account does not switch this account on', () => {
  const other = [...items, { platform: 'x', account: 'someoneelse', id: 'zz' }];
  assert.deepEqual(watchRows(creator, other, { outliers: [outlier('x', 'zz')] }, watch), []);
});

test('the same creator gives the same rows again', () => {
  const judged = { outliers: [outlier('x', 't1')] };
  assert.deepEqual(watchRows(creator, items, judged, watch), watchRows(creator, items, judged, watch));
});

test('the keeper writes the rows into a watched_lists table as jsonb settings, once however often it is kept', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { keepInSchema } = await import('../do-work/keep-a-creators-rows.mjs');
  const db = new PGlite();
  await db.exec('create table public.watched_lists (id text primary key, settings jsonb, is_active boolean, list_group text, seen jsonb)');
  const rows = watchRows(creator, items, { outliers: [outlier('x', 't1'), outlier('instagram', 'c1')] }, watch).map(l => l.row);
  for (let again = 0; again < 2; again++) await keepInSchema(db, 'public', 'watched_lists', rows, {});
  const { rows: held } = await db.query("select id, is_active, settings->'request'->>'url' as url, settings->>'look_again_seconds' as secs from public.watched_lists order by id");
  assert.deepEqual(held, [
    { id: 'instagram-bustajackgolf', is_active: true, url: 'https://treg.to/call/scrapecreators.instagram.user.posts?handle=bustajackgolf', secs: '1800' },
    { id: 'x-bustajackgolf', is_active: true, url: 'https://treg.to/call/tikhub.x.user.posts?screen_name=BustaJackGolf', secs: '1800' }]);
  await db.close();
});
