// pull-in-a-creator.mjs: lists posts with views and dates first, judges outliers of each form, pulls words only for outliers (tiered),
// and keeps everything in Files: it reads the creator file by identity, keeps the item list, the outliers and the rows through Files,
// writes no file on this computer and downloads no video. Every fixture is made up; programs and Files are stood in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { adaptiveLimit, judgeOutliers, pullInACreator, readWholeText, Refused, rowsFor, writeWholeText } from '../do-work/pull-in-a-creator.mjs';

const source = readFileSync(new URL('../do-work/pull-in-a-creator.mjs', import.meta.url), 'utf8');
const settings = JSON.parse(readFileSync(new URL('../do-work/pull-in-a-creator-settings.json', import.meta.url), 'utf8'));
const CREATOR = '1f:' + 'a'.repeat(64);
const DAY = 86_400;
const NOW = (1_700_000_000 + 200 * DAY) * 1000;

// Videos v1 (newest) to vN, one a day older each. `views(n)` gives the views of vN.
function world({ dated = true, videos = 40, views = n => (n === 5 ? 30_000 : n === 9 ? 120_000 : n === 12 ? 24_000 : 3000), captioned = id => id !== 'v9', delayMs = 0, refuse = () => false, failWrite = () => false, shorts = 0, shortViews = n => (n === 3 ? 90_000 : 2000) } = {}) {
  const kept = new Map();
  const calls = [];
  const flight = { now: 0, most: 0, refused: 0 };
  const lines = Array.from({ length: videos }, (_, i) => JSON.stringify({ id: `v${i + 1}`, title: `Video ${i + 1}`, description: 'd', duration: 60, view_count: views(i + 1), ...(dated ? { timestamp: 1_700_000_000 - i * DAY } : {}) }));
  // A flat Shorts list carries no view count, as YouTube's own channel list gives none.
  const shortLines = Array.from({ length: shorts }, (_, i) => JSON.stringify({ id: `s${i + 1}`, title: `Short ${i + 1}`, duration: 30, view_count: null, timestamp: 1_700_000_000 - i * DAY }));
  const run = async (cmd, argv) => {
    calls.push([cmd, ...argv]);
    if (cmd === 'yt-dlp' && argv.includes('%(view_count)s')) return { stdout: `${shortViews(Number(/v=s(\d+)/.exec(argv.at(-1))?.[1]))}\n`, stderr: '', status: 0 };
    if (cmd === 'yt-dlp' && argv.includes('--print')) { const n = Number(/v=v(\d+)/.exec(argv.at(-1))?.[1]); return { stdout: new Date((1_700_000_000 - (n - 1) * DAY) * 1000).toISOString().slice(0, 10).replaceAll('-', '') + '\n', stderr: '', status: 0 }; }
    if (cmd === 'yt-dlp') return { stdout: argv.at(-1).endsWith('/shorts') ? shortLines.join('\n') : lines.join('\n'), stderr: '', status: 0 };
    if (cmd === 'treg') {
      const id = /v=(v\d+)/.exec(argv.join(' '))?.[1];
      flight.now++; flight.most = Math.max(flight.most, flight.now);
      if (delayMs) await new Promise(done => setTimeout(done, delayMs));
      flight.now--;
      if (refuse(id, flight)) { flight.refused++; return { stdout: '', stderr: 'HTTP 429 Too Many Requests, retry-after: 2', status: 1 }; }
      const answer = captioned(id) ? { transcript: [{ startMs: 0, text: `hello ${id}` }, { startMs: 2000, text: 'second line' }] } : { transcript: [] };
      return { stdout: JSON.stringify(answer), stderr: '', status: 0 };
    }
    throw new Error(`a program nobody expected: ${cmd}`);
  };
  const trailed = () => calls.filter(([cmd]) => cmd === 'treg').map(c => /v=(v\d+)/.exec(c.join(' '))?.[1]);
  return {
    calls, kept, flight, trailed,
    run, sleep: async () => {}, say: () => {}, today: () => '2026-12-13', now: () => NOW,
    files: {
      async read(identity) { if (identity === CREATOR) return JSON.stringify({ slug: 'acme-tennis', name: 'Acme Tennis', accounts: [{ platform: 'youtube', handle: '@acme' }] }); if (kept.has(identity)) return kept.get(identity).text; throw new Error(`no file ${identity}`); },
      async write(name, text) { if (failWrite(name)) throw new Error('Failed to buffer the request body: length limit exceeded'); const identity = '1f:' + String(kept.size + 1).padStart(64, '0'); kept.set(identity, { name, text }); return { name, identity }; },
      async find(nameOrIdentity) { for (const [identity, file] of kept) if (identity === nameOrIdentity || file.name === nameOrIdentity) return { name: file.name, identity }; return null; },
    },
  };
}
const rowsOf = (w, answer) => answer.result.rows_files.flatMap(f => w.kept.get(f.identity).text.split('\n').filter(Boolean).map(l => JSON.parse(l)));

test('the tool holds no way to write a folder or download a video on this computer', () => {
  for (const word of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'existsSync', 'readdirSync', 'statSync', '--out', 'mlx_whisper', 'ffmpeg', 'FFMPEG', 'video.mp4', 'curl']) assert.ok(!source.includes(word), word);
  for (const key of ['media', 'frames']) assert.equal(settings[key], undefined);
  assert.equal(settings.words.whisper_model, undefined);
});

test('the bar is data: the agreed numbers, tiers from 7.5x to 100x', () => {
  assert.deepEqual(settings.outliers, { minimum_views: 25000, minimum_median: 1000, median_of_newest: 30, candidates_within_newest: 100, tiers: [7.5, 15, 30, 50, 100] });
});

test('an outlier is at least 7.5 times the median of the newest 30 of its own form, with at least 25,000 views, and gets the highest tier its ratio reaches', () => {
  const post = (id, tab, views, daysAgo) => ({ platform: 'youtube', tab, id, views, published: new Date(NOW - daysAgo * DAY * 1000).toISOString() });
  const longForm = Array.from({ length: 40 }, (_, i) => post(`l${i}`, 'videos', 4000, i + 1));
  const edges = [['e75', 30_000, '7.5x'], ['e74', 29_999, null], ['e15', 60_000, '15x'], ['e30', 120_000, '30x'], ['e50', 200_000, '50x'], ['e100', 400_000, '100x'], ['low', 25_000, null], ['small', 24_999, null]];
  edges.forEach(([id, views], i) => longForm.push(post(id, 'videos', views, 50 + i)));
  const shorts = Array.from({ length: 35 }, (_, i) => post(`s${i}`, 'shorts', 100_000, i + 1)).concat([post('sbig', 'shorts', 900_000, 40)]);
  const { forms, outliers } = judgeOutliers([...longForm, ...shorts], settings.outliers, NOW);
  assert.equal(forms['youtube:long'].median, 4000); assert.equal(forms['youtube:shorts'].median, 100_000);
  const tierOf = id => outliers.find(o => o.id === id)?.tier ?? null;
  for (const [id, , tier] of edges) assert.equal(tierOf(id), tier, id);
  assert.equal(tierOf('sbig'), '7.5x', 'Shorts are judged against Shorts, not against long-form');
  assert.equal(outliers.find(o => o.id === 'e100').age_days, 55);
  assert.equal(outliers.find(o => o.id === 'e100').ratio, 100);
  assert.deepEqual(outliers.map(o => o.ratio), [...outliers.map(o => o.ratio)].sort((a, b) => b - a));
  const noisy = judgeOutliers(longForm.map(p => ({ ...p, views: p.id.startsWith('l') ? 900 : p.views })), settings.outliers, NOW);
  assert.equal(noisy.outliers.length, 0, 'a channel median under 1,000 judges nothing');
});

test('only the newest 100 are candidates, and a reply is never counted', () => {
  const post = (id, views, daysAgo, extra = {}) => ({ platform: 'x', id, views, is_reply: false, published: new Date(NOW - daysAgo * DAY * 1000).toISOString(), ...extra });
  const list = Array.from({ length: 120 }, (_, i) => post(`p${i}`, 3000, i + 1));
  list.push(post('old', 900_000, 110), post('new', 900_000, 2, { id: 'newbig' }), post('rep', 900_000, 1, { is_reply: true }));
  const { outliers } = judgeOutliers(list, settings.outliers, NOW);
  assert.deepEqual(outliers.map(o => o.id), ['newbig']);
});

test('the list comes first with views and dates and no words; only outliers get words, tiers and age in their rows', async () => {
  const w = world();
  const answer = await pullInACreator({ creator: CREATOR }, w);
  const r = answer.result;
  assert.equal(r.items, 40); assert.equal(r.outliers, 2);
  assert.deepEqual(r.by_tier, { '7.5x': 1, '15x': 0, '30x': 0, '50x': 0, '100x': 0, ...{ '30x': 1 } });
  assert.deepEqual(w.trailed().sort(), ['v5', 'v9'], 'words were asked for the two outliers only');
  const listed = w.kept.get(r.items_file.identity).text.split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.equal(listed.length, 40); assert.ok(listed.every(it => it.views != null && it.published));
  const judged = JSON.parse(w.kept.get(r.outliers_file.identity).text);
  assert.deepEqual(judged.outliers.map(o => o.id), ['v9', 'v5']);
  const rows = rowsOf(w, answer);
  assert.equal(rows.filter(x => x.table === 'inspiration_videos').length, 2);
  const five = rows.find(x => x.row.id === 'record:inspiration-videos:yt-v5').row;
  const outlier = JSON.parse(five.extra).outlier;
  assert.deepEqual([outlier.tier, outlier.ratio, outlier.median, outlier.views, outlier.age_days, outlier.form, outlier.judged_on], ['7.5x', 10, 3000, 30_000, 204, 'youtube:long', '2026-12-13']);
  assert.equal(five.transcript_words, '4');
  const nine = rows.find(x => x.row.id === 'record:inspiration-videos:yt-v9').row;
  assert.equal(JSON.parse(nine.extra).needs_hearing, true, 'an outlier with no captions is marked, not dropped');
  assert.equal(rows.filter(x => x.table === 'video_transcripts').length, 1);
  assert.ok(w.calls.every(([cmd]) => cmd === 'yt-dlp' || cmd === 'treg'), 'only the listing and caption programs run, no download');
});

test('a channel with no outliers asks for no words and keeps no rows file', async () => {
  const w = world({ views: () => 3000 });
  const answer = await pullInACreator({ creator: CREATOR }, w);
  assert.equal(answer.result.outliers, 0); assert.deepEqual(answer.result.rows_files, []); assert.equal(w.trailed().length, 0);
});

test('--only list keeps the list and the outliers without asking for any words', async () => {
  const w = world();
  const answer = await pullInACreator({ creator: CREATOR, only: 'list' }, w);
  assert.equal(answer.result.outliers, 2); assert.equal(w.trailed().length, 0); assert.deepEqual(answer.result.rows_files, []);
});

test('--items reuses a kept item list, lists nothing again, and judges the same outliers', async () => {
  const w = world();
  const first = await pullInACreator({ creator: CREATOR, only: 'list' }, w);
  const before = w.calls.filter(([cmd]) => cmd === 'yt-dlp').length;
  const second = await pullInACreator({ creator: CREATOR, items: first.result.items_file.identity }, w);
  assert.equal(w.calls.filter(([cmd]) => cmd === 'yt-dlp').length, before);
  assert.equal(second.result.outliers, 2); assert.equal(second.result.items_file, null);
  await assert.rejects(pullInACreator({ creator: CREATOR, items: '/some/folder/items.jsonl' }, w), /Files identity/);
});

test('rows go to Files in files of 50 outliers, asked at once, and a run cut off resumes: a batch Files holds is not asked again', async () => {
  const many = n => (n > 30 && n <= 100 ? 120_000 : 3000);
  const w = world({ videos: 120, views: many, delayMs: 3 });
  const first = await pullInACreator({ creator: CREATOR }, w);
  assert.equal(first.result.outliers, 70);
  assert.deepEqual(first.result.rows_files.map(f => f.name), ['001', '002'].map(n => `/2026-12-13/rows-acme-tennis-${n}.jsonl`));
  assert.ok(w.flight.most > 4, `asked at once: ${w.flight.most}`);
  const asked = w.trailed().length;
  for (const [identity, file] of [...w.kept]) if (file.name.endsWith('-002.jsonl')) w.kept.delete(identity);
  const second = await pullInACreator({ creator: CREATOR, items: first.result.items_file.identity }, w);
  assert.equal(second.result.resumed_items, 50);
  assert.equal(w.trailed().length - asked, 20, 'only the lost batch of 20 outliers was asked again');
  assert.ok(second.result.rows_files[0].kept_before);
});

test('a refusal halves the number at once, waits the refusal\'s own time, and asks the same item again until it is answered', async () => {
  const waits = [];
  const w = world({ views: n => (n > 20 && n <= 32 ? 120_000 : 3000), refuse: (id, flight) => id === 'v25' && flight.refused < 2, delayMs: 2 });
  w.sleep = async seconds => { waits.push(seconds); };
  const answer = await pullInACreator({ creator: CREATOR }, w);
  assert.equal(w.flight.refused, 2);
  assert.ok(waits.includes(2), 'it waited the retry-after the site named');
  assert.equal(answer.result.with_words, 12, 'the refused item was asked again and answered (all 12 outliers have captions)');
});

test('a Files write that fails is reported with its text, the other batches are kept, and the run does not die', async () => {
  const w = world({ videos: 120, views: n => (n > 30 && n <= 100 ? 120_000 : 3000), failWrite: name => name.endsWith('-001.jsonl') });
  const answer = await pullInACreator({ creator: CREATOR }, w);
  assert.equal(answer.result.failed_batches.length, 1);
  assert.match(answer.result.failed_batches[0].error, /length limit exceeded/);
  assert.equal(answer.result.rows_files.length, 1);
});

test('the number at once starts at one, doubles when that many in a row were answered, and halves on a refusal', async () => {
  const limit = adaptiveLimit({ start: 1, growth: 2, wait_seconds: 30 }, async () => {});
  const seen = [];
  for (let i = 0; i < 7; i++) { await limit.use(async () => {}); limit.answered(); seen.push(limit.state().limit); }
  assert.deepEqual(seen, [2, 2, 4, 4, 4, 4, 8]);
  await limit.refused(null);
  assert.equal(limit.state().limit, 4);
  await limit.refused(7);
  assert.equal(limit.state().limit, 2);
  assert.ok(new Refused('x', 5).retryAfterSeconds === 5);
});

test('a creator file with no slug is refused before anything is asked or kept', async () => {
  const w = world();
  w.files.read = async () => JSON.stringify({ name: 'No slug' });
  await assert.rejects(pullInACreator({ creator: CREATOR }, w), /no slug and accounts/);
  assert.equal(w.calls.length, 0); assert.equal(w.kept.size, 0);
});

test('a post video without captions is marked needs_hearing and its text-only post is not', () => {
  const creator = { slug: 's', name: 'S' };
  const video = rowsFor(creator, { platform: 'x', id: '1', url: 'u', account: '@s', text: 'hi', is_video: true, media: [] }, null);
  assert.equal(JSON.parse(video[0].row.extra).needs_hearing, true);
  const post = rowsFor(creator, { platform: 'x', id: '2', url: 'u', account: '@s', text: 'hi', is_video: false, media: [] }, null);
  assert.equal(JSON.parse(post[0].row.extra).needs_hearing, undefined);
  assert.equal(post[0].row.kind, 'post');
});

test('a kept file is read by asking its size first and then exactly that many bytes', async () => {
  const text = '{"slug":"s"}\n';
  const calls = [];
  const files = { async call(name, args) { calls.push([name, args]); return name === 'show_file' ? { byte_length: Buffer.byteLength(text) } : { encoding: 'base64', content: Buffer.from(text).toString('base64'), bytes_returned: Buffer.byteLength(text) }; } };
  assert.equal(await readWholeText(files, CREATOR), text);
  assert.deepEqual(calls, [['show_file', { name_or_identity: CREATOR }], ['read_file_span', { name_or_identity: CREATOR, offset: 0, length: Buffer.byteLength(text) }]]);
  await assert.rejects(readWholeText({ call: async () => ({ byte_length: 17 * 1024 * 1024 }) }, CREATOR), /at most/);
  assert.equal(await readWholeText({ call: async () => ({ byte_length: 0 }) }, CREATOR), '');
});

test('a small text is kept whole and a large one in contiguous pieces that add up to its bytes', async () => {
  const calls = [];
  const files = { async call(name, args) { calls.push([name, args]); return name === 'write_file_finish' || name === 'write_file' ? { name: args.name, identity: '1f:' + 'c'.repeat(64) } : {}; } };
  const small = await writeWholeText(files, '/d/a.jsonl', 'one\n', 'application/x-ndjson');
  assert.deepEqual(calls.map(c => c[0]), ['write_file']); assert.equal(small.identity, '1f:' + 'c'.repeat(64));
  calls.length = 0;
  const text = 'é'.repeat(300_000) + '\n';
  const big = await writeWholeText(files, '/d/b.jsonl', text, 'application/x-ndjson');
  assert.equal(big.name, '/d/b.jsonl');
  assert.deepEqual([calls[0][0], calls.at(-1)[0]], ['write_file_start', 'write_file_finish']);
  const pieces = calls.filter(c => c[0] === 'write_file_piece').map(c => c[1]);
  assert.ok(pieces.length >= 3 && pieces.every(p => p.upload_id === calls[0][1].upload_id && /^[0-9a-f]{32}$/.test(p.upload_id)));
  let at = 0;
  for (const p of pieces) { assert.equal(p.offset, at); at += Buffer.from(p.content_base64, 'base64').length; }
  assert.equal(at, calls[0][1].byte_length); assert.equal(at, Buffer.byteLength(text));
  assert.equal(Buffer.concat(pieces.map(p => Buffer.from(p.content_base64, 'base64'))).toString('utf8'), text);
});

test('a flat list has views and no dates: each outlier\'s upload day is asked of its own page, so its age is recorded', async () => {
  const w = world({ dated: false });
  const answer = await pullInACreator({ creator: CREATOR }, w);
  const ages = Object.fromEntries(JSON.parse(w.kept.get(answer.result.outliers_file.identity).text).outliers.map(o => [o.id, o.age_days]));
  assert.deepEqual(ages, { v9: 208, v5: 204 });
  const dates = w.calls.filter(([cmd, ...argv]) => cmd === 'yt-dlp' && argv.includes('--print'));
  assert.equal(dates.length, 2, 'a date is asked for the outliers only');
  const five = rowsOf(w, answer).find(r => r.row.id === 'record:inspiration-videos:yt-v5').row;
  assert.equal(five.published.slice(0, 10), '2023-11-10');
  assert.equal(JSON.parse(five.extra).outlier.age_days, 204);
});

test('Shorts have no views in a flat list: each of the newest 100 Shorts is asked its views from its own page, so a Short outlier is found', async () => {
  const w = world({ videos: 40, views: () => 3000, shorts: 24 });
  const answer = await pullInACreator({ creator: CREATOR }, w);
  assert.equal(answer.result.forms['youtube:shorts'].median, 2000, 'the Shorts median is read, not 0');
  const outliers = JSON.parse(w.kept.get(answer.result.outliers_file.identity).text).outliers.filter(o => o.form === 'youtube:shorts');
  assert.deepEqual(outliers.map(o => [o.id, o.tier]), [['s3', '30x']]);
  assert.equal(outliers[0].id, 's3');
  assert.equal(outliers[0].views, 90_000);
  const asked = w.calls.filter(([cmd, ...argv]) => cmd === 'yt-dlp' && argv.includes('%(view_count)s'));
  assert.equal(asked.length, 24, 'one page read per Short');
});

test('only the newest 100 Shorts are asked their views, and a long-form video that already has views is never asked', async () => {
  const w = world({ videos: 40, views: () => 3000, shorts: 130 });
  await pullInACreator({ creator: CREATOR, only: 'list' }, w);
  assert.equal(w.calls.filter(([cmd, ...argv]) => cmd === 'yt-dlp' && argv.includes('%(view_count)s')).length, 100);
});

test('the pull keeps one video_channels row per account with the posts listed, the words kept, each form\'s median and the outliers by tier', async () => {
  const w = world();
  const answer = await pullInACreator({ creator: CREATOR }, w);
  const lines = w.kept.get(answer.result.channels_file.identity).text.split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].table, 'video_channels');
  const row = lines[0].row;
  assert.equal(row.channel, 'Acme Tennis');
  assert.equal(row.platform, 'youtube');
  assert.equal(row.handle, '@acme');
  assert.equal(row.videos_known, '40');
  assert.equal(row.transcripts, '1', 'only v5 has words kept: v9 has no captions');
  const extra = JSON.parse(row.extra);
  assert.equal(extra.outliers, 2);
  assert.deepEqual([extra.by_tier['7.5x'], extra.by_tier['30x']], [1, 1], 'v5 is 10x and v9 is 40x of the median 3000');
  assert.equal(extra.forms['youtube:long'].median, 3000);
});

test('a creator with no outlier still keeps its channel row with the counts and zero outliers', async () => {
  const w = world({ views: () => 3000 });
  const answer = await pullInACreator({ creator: CREATOR }, w);
  assert.deepEqual(answer.result.rows_files, []);
  const row = JSON.parse(w.kept.get(answer.result.channels_file.identity).text.split('\n')[0]).row;
  assert.equal(row.videos_known, '40');
  assert.equal(row.transcripts, '0');
  assert.equal(JSON.parse(row.extra).outliers, 0);
});
