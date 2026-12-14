// tools/research-a-creator-or-topic/do-work/pull-in-a-creator.mjs
//
// Lists one creator's posts on YouTube, X and Instagram with their views and dates (no words), judges which are outliers of their
// own form, and pulls words and packaging only for the outliers, tiered by how far they stand above the form's median; the rows go
// in Files: the
// creator file is read from Files by its identity, and the item list and the rows are kept in Files through tool:your-files
// (live-namespace's Files reader, files-stream.mjs readerFor). Nothing is written to a folder on this computer and no video
// is downloaded. Words and timed captions come first: the site's captions (treg's catalog) and, for a post with a spoken
// video, treg's remote transcript. A video with no words is marked needs_hearing in its row; hearing it and cutting frames
// read the video only as Files byte ranges, in their own step. Nothing is written to a database here: the rows go to Files,
// one line {table, row}, for the person's AI to keep.
//
//   node pull-in-a-creator.mjs --creator 1f:IDENTITY [--only list|words] [--items 1f:IDENTITY] [--newest N]
//                              [--platforms youtube,x,instagram] [--tag NAME] [--words remote]
//
// The creator file is {slug, name, accounts: [{platform: youtube|x|instagram, handle}]}. --items reuses a kept item list.
// The answer is one JSON line: {result: {items, with_words, items_file, rows_files}}, each file as {name, identity, rows}.
// Rows carry fixed ids, so keeping them again changes nothing.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { watchRows } from './watch-rows.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const settings = JSON.parse(readFileSync(join(here, 'pull-in-a-creator-settings.json'), 'utf8'));
const FILES_IDENTITY = /^1f:[0-9a-f]{64}$/;
const BATCH = 50;
const READ_AT_MOST = 16 * 1024 * 1024;
// The door refuses one request body past its limit (a 50-video rows file of about 5 MB was refused: "length limit exceeded"), so a file
// is sent in pieces of this many bytes: write_file_start, write_file_piece, write_file_finish.
const PIECE_BYTES = 192 * 1024;

const at = (obj, path) => Array.isArray(path) ? path.map(p => at(obj, p)).find(v => v != null)
  : path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

/** One small kept file's text. A span must lie inside the file, so its length is asked first (show_file's byte_length). */
export async function readWholeText(files, identity) {
  const total = (await files.call('show_file', { name_or_identity: identity }))?.byte_length;
  if (!Number.isInteger(total) || total < 0 || total > READ_AT_MOST) throw new Error(`Files holds ${identity} at ${total} bytes; this tool reads a kept file of at most ${READ_AT_MOST}`);
  if (total === 0) return '';
  const got = await files.call('read_file_span', { name_or_identity: identity, offset: 0, length: total });
  if (got?.encoding !== 'base64' || typeof got.content !== 'string' || got.bytes_returned !== total) throw new Error(`Files read_file_span of ${identity} answered ${got?.bytes_returned} of ${total} bytes`);
  return Buffer.from(got.content, 'base64').toString('utf8');
}

/** One text kept in Files by name, whole when small and else in pieces. Answers { name, identity }. */
export async function writeWholeText(files, name, text, mediaType) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= PIECE_BYTES) {
    const got = await files.call('write_file', { name, text, media_type: mediaType, name_once: true });
    return { name: got.name ?? name, identity: got.identity };
  }
  const uploadId = randomBytes(16).toString('hex');
  await files.call('write_file_start', { upload_id: uploadId, name, byte_length: bytes.length, media_type: mediaType, name_once: true });
  for (let offset = 0; offset < bytes.length; offset += PIECE_BYTES) {
    await files.call('write_file_piece', { upload_id: uploadId, name, offset, content_base64: bytes.subarray(offset, offset + PIECE_BYTES).toString('base64') });
  }
  const got = await files.call('write_file_finish', { upload_id: uploadId, name });
  return { name: got.name ?? name, identity: got.identity };
}

/** The real outside world of one run: programs on this computer, Files through the Files reader, and the clock. A test hands in its own. */
export function realWorld() {
  // A program on this computer, asked without waiting for it: many are asked at once. It answers { stdout, stderr, status } and never throws.
  const run = (cmd, argv, timeout = 600_000) => new Promise(done => execFile(cmd, argv, { encoding: 'utf8', timeout, maxBuffer: 512 * 1024 * 1024 },
    (error, stdout, stderr) => done({ stdout: stdout ?? '', stderr: stderr ?? (error?.message ?? ''), status: error ? (error.code ?? 1) : 0 })));
  let reader = null;
  const door = async () => reader ??= await (await import('../../live-namespace/do-work/files-stream.mjs')).readerFor();
  return {
    run,
    sleep: s => new Promise(r => setTimeout(r, s * 1000)),
    say: (...words) => console.error(new Date().toISOString(), ...words),
    today: () => new Date().toLocaleDateString('en-CA'),
    now: () => Date.now(),
    files: {
      read: async identity => readWholeText(await door(), identity),
      // The file's name and identity, or null when Files holds no such name.
      async find(nameOrIdentity) {
        try {
          const got = await (await door()).call('show_file', { name_or_identity: nameOrIdentity });
          return { name: got.name, identity: got.identity };
        } catch (error) { if (error.code === 'namespace_not_found') return null; throw error; }
      },
      write: async (name, text, mediaType = 'application/x-ndjson') => writeWholeText(await door(), name, text, mediaType),
    },
  };
}

// ---------- items of one platform ----------
const xItem = (account, p) => ({
  platform: 'x', account: account.handle, id: String(p.id), url: p.url ?? `https://x.com/${account.handle}/status/${p.id}`,
  title: null, text: p.text ?? '', published: p.createdUtc ? new Date(p.createdUtc * 1000).toISOString() : (p.createdAt ?? null),
  views: p.views ?? null, likes: p.likes ?? null, replies: p.replies ?? null, reposts: p.retweets ?? null, bookmarks: p.bookmarks ?? null,
  is_reply: Boolean(p.isReply), conversation: p.conversationId ?? null,
  media: (p.media ?? []).map(m => ({ kind: m.type ?? m.kind ?? (m.videoUrl || m.video_url ? 'video' : 'photo'), url: m.url ?? m.mediaUrl ?? m.media_url_https ?? null, video: m.videoUrl ?? m.video_url ?? null })),
  is_video: (p.media ?? []).some(m => /video|gif/i.test(m.type ?? m.kind ?? '') || m.videoUrl || m.video_url),
});

const igItem = (account, p) => ({
  platform: 'instagram', account: account.handle, id: p.code, url: p.url ?? `https://www.instagram.com/p/${p.code}/`,
  title: null, text: p.caption?.text ?? p.caption ?? '', published: p.taken_at ? new Date(p.taken_at * 1000).toISOString() : null,
  views: p.play_count ?? p.ig_play_count ?? null, likes: p.like_count ?? null, replies: p.comment_count ?? null,
  duration: p.video_duration ?? null, kind: p.product_type ?? String(p.media_type ?? ''),
  media: [
    ...(p.carousel_media ?? []).map(m => ({ kind: m.video_versions ? 'video' : 'photo', url: m.image_versions2?.candidates?.[0]?.url ?? null, video: m.video_versions?.[0]?.url ?? null })),
    ...(!p.carousel_media ? [{ kind: p.video_url ? 'video' : 'photo', url: p.image_versions2?.candidates?.[0]?.url ?? p.display_uri ?? null, video: p.video_url ?? p.video_versions?.[0]?.url ?? null }] : []),
  ],
  is_video: Boolean(p.video_url || p.video_versions),
});

// ---------- rows ----------
const textOf = words => words?.lines?.map(l => l[1]).join(' ').replace(/\s+/g, ' ').trim() ?? null;

/** The {table, row} lines of one item: its inspiration_videos row, and its video_transcripts row when it has words. */
export function rowsFor(creator, it, words, outlier = null) {
  const key = `${it.platform === 'youtube' ? 'yt' : it.platform === 'x' ? 'x' : 'ig'}-${it.id}`;
  const kind = it.platform === 'youtube' ? (it.tab === 'shorts' ? 'short' : 'video') : (it.is_video ? 'post video' : 'post');
  const rows = [{ table: 'inspiration_videos', row: { id: `record:inspiration-videos:${key}`, kind,
    title: it.title ?? (it.text ?? '').split('\n')[0].slice(0, 200), url: it.url, source: `${creator.name} (${it.platform} ${it.account})`,
    video_id: it.id, views: it.views == null ? null : String(it.views), length_seconds: it.duration == null ? null : String(it.duration),
    transcript_words: words ? String(textOf(words).split(' ').length) : null, transcript_from: words?.origin ?? null,
    published: it.published, description: it.text ?? null,
    extra: JSON.stringify({ creator: creator.slug, account: it.account, likes: it.likes, replies: it.replies, reposts: it.reposts, bookmarks: it.bookmarks, media: it.media, is_reply: it.is_reply, conversation: it.conversation, kind: it.kind,
      ...(it.is_video && !words ? { needs_hearing: true } : {}), ...(outlier ? { outlier } : {}) }) } }];
  if (words?.lines?.length) {
    rows.push({ table: 'video_transcripts', row: { id: `record:video-transcripts:${key}`, kind: it.platform === 'youtube' ? (it.tab === 'shorts' ? 'short' : 'video') : 'post video',
      language: 'en', platform: it.platform, transcript_origin: words.origin, video: it.title ?? (it.text ?? '').slice(0, 120), video_id: it.id,
      word_count: String(textOf(words).split(' ').length), segments: JSON.stringify(words.lines.map(l => [l[0], 0])), text: textOf(words),
      source_url: it.url, creator: creator.name, length_seconds: it.duration == null ? null : String(it.duration),
      published: it.published?.slice(0, 10) ?? null, views: it.views == null ? null : String(it.views), channel_id: it.account,
      extra: JSON.stringify({ lines: words.lines }) } });
  }
  return rows;
}

// ---------- which are outliers ----------
/** The form a post is judged in: a YouTube video by its tab (long-form and Shorts apart), an X post, an Instagram post by its kind. */
export const formOf = it => it.platform === 'youtube' ? `youtube:${it.tab === 'shorts' ? 'shorts' : 'long'}` : it.platform === 'x' ? 'x' : `instagram:${String(it.kind || 'post')}`;

const medianOf = numbers => { const v = [...numbers].sort((a, b) => a - b); const m = v.length >> 1; return v.length ? (v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2) : null; };

/** Which items are outliers. Per form: the median of the views of the newest `median_of_newest` uploads; candidates are the newest
 *  `candidates_within_newest`; one is an outlier when its views are at least `minimum_views`, the median is at least
 *  `minimum_median`, and views / median reach the first tier edge. Its tier is the highest edge its ratio reaches. All numbers
 *  are DATA (settings.outliers). Answers { forms: {form: {median, sampled, candidates, outliers}}, outliers: [{ id, platform, form,
 *  views, median, ratio, tier, published, age_days }] }, the outliers highest ratio first. */
export function judgeOutliers(items, rule, now = Date.now()) {
  const forms = {}, outliers = [];
  const byForm = {};
  for (const it of items) (byForm[formOf(it)] ??= []).push(it);
  for (const [form, list] of Object.entries(byForm)) {
    const newestFirst = list.filter(it => !it.is_reply).sort((a, b) => (Date.parse(b.published) || 0) - (Date.parse(a.published) || 0));
    const sample = newestFirst.slice(0, rule.median_of_newest).map(it => Number(it.views)).filter(Number.isFinite);
    const median = medianOf(sample);
    const candidates = newestFirst.slice(0, rule.candidates_within_newest);
    forms[form] = { median, sampled: sample.length, candidates: candidates.length, outliers: 0 };
    if (median == null || median < rule.minimum_median) continue;
    for (const it of candidates) {
      const views = Number(it.views);
      if (!Number.isFinite(views) || views < rule.minimum_views) continue;
      const ratio = views / median;
      const edge = [...rule.tiers].reverse().find(e => ratio >= e);
      if (edge === undefined) continue;
      const published = Date.parse(it.published);
      outliers.push({ id: it.id, platform: it.platform, form, views, median, ratio: Math.round(ratio * 100) / 100, tier: `${edge}x`, published: it.published ?? null,
        age_days: Number.isFinite(published) ? Math.floor((now - published) / 86_400_000) : null });
      forms[form].outliers++;
    }
  }
  outliers.sort((a, b) => b.ratio - a.ratio);
  return { forms, outliers };
}

// ---------- how many at once ----------
/** How many items are asked of the sites at once: no number is picked. It starts at `start`, doubles (`growth`) each time that many
 *  in a row were answered, and halves when a site refuses (too many requests, or asking whether the caller is a robot), then waits
 *  the refusal's own time. So it settles at what the sources allow, and moves with them. */
export function adaptiveLimit({ start, growth, wait_seconds: waitSeconds }, sleep, say = () => {}) {
  let limit = start, active = 0, goodInARow = 0, pausedUntil = 0;
  const queue = [];
  const open = () => { while (queue.length && active < limit) { active++; queue.shift()(); } };
  const state = () => ({ limit, active });
  async function use(task) {
    await new Promise(go => { queue.push(go); open(); });
    try { return await task(); } finally { active--; open(); }
  }
  const answered = () => { if (++goodInARow >= limit) { limit = Math.ceil(limit * growth); goodInARow = 0; open(); } };
  async function refused(retryAfterSeconds) {
    limit = Math.max(1, Math.floor(limit / 2)); goodInARow = 0;
    const seconds = retryAfterSeconds ?? waitSeconds;
    say('refused: now', limit, 'at once, waiting', seconds, 's');
    pausedUntil = Math.max(pausedUntil, Date.now() + seconds * 1000);
    await sleep(Math.max(0, (pausedUntil - Date.now()) / 1000));
  }
  return { use, answered, refused, state };
}

export class Refused extends Error {
  constructor(words, retryAfterSeconds = null) { super(words); this.retryAfterSeconds = retryAfterSeconds; }
}

// ---------- the channel rows ----------
const handleKey = handle => String(handle).replace(/^@/, '').replace(/^.*\/(?=[^/]+$)/, '');

/** One video_channels row for each account of the creator, with what this pull found: how many posts were listed, how many have
 *  their words kept, the median views of each form and the outliers counted by tier (zero is a count). The keeper maps the row onto the
 *  channel row the library already holds for the same platform and handle, so a creator never gets a second row. */
export function channelRows(creator, items, transcriptsByAccount, judged, byTier, date) {
  return creator.accounts.map(account => {
    const mine = items.filter(it => it.platform === account.platform && it.account === account.handle);
    const forms = Object.fromEntries(Object.entries(judged.forms).filter(([form]) => mine.some(it => formOf(it) === form)));
    const own = judged.outliers.filter(o => mine.some(it => it.id === o.id && it.platform === o.platform));
    const tiers = Object.fromEntries(Object.keys(byTier).map(tier => [tier, own.filter(o => o.tier === tier).length]));
    return { table: 'video_channels', row: { id: `record:video-channels:${account.platform}-${creator.slug}-${handleKey(account.handle).toLowerCase()}`.replace(/[^a-z0-9:_-]/g, '-'),
      channel: creator.name, platform: account.platform, handle: account.handle, videos_known: String(mine.length),
      transcripts: String(transcriptsByAccount[account.handle] ?? 0), analysed_items: '0',
      extra: JSON.stringify({ creator: creator.slug, judged_on: date, forms, outliers: own.length, by_tier: tiers }) } };
  });
}

// ---------- one pull ----------
export async function pullInACreator(args, world = realWorld()) {
  const { run, sleep, say, files, today } = world;
  const now = world.now ?? (() => Date.now());
  const creator = JSON.parse(await files.read(args.creator));
  if (!creator?.slug || !Array.isArray(creator.accounts)) throw new Error('the creator file holds no slug and accounts');
  const newest = args.newest ? Number(args.newest) : Infinity;
  const only = args.only ?? 'all';
  const platforms = args.platforms ? args.platforms.split(',') : null;
  const tag = args.tag ? `-${args.tag}` : '';
  const polite = () => sleep(settings.seconds_between_requests[0] + Math.random() * (settings.seconds_between_requests[1] - settings.seconds_between_requests[0]));
  const limiter = adaptiveLimit(settings.at_once, sleep, say);

  const treg = async (endpoint, method, fields) => {
    const argv = ['call', endpoint, '--method', method];
    if (method === 'GET') for (const [k, v] of Object.entries(fields)) argv.push('--query', `${k}=${v}`);
    else argv.push('--data', JSON.stringify(fields));
    const done = await run('treg', argv, 180_000);
    const said = `${done.stdout.slice(0, 600)} ${done.stderr.slice(-300)}`;
    if (new RegExp(settings.refusal.pattern, 'i').test(said)) throw new Refused(`treg ${endpoint} was refused: ${said.slice(0, 200)}`, Number(/retry[- ]after\D{0,5}(\d+)/i.exec(said)?.[1]) || null);
    try { return JSON.parse(done.stdout); } catch { throw new Error(`treg ${endpoint} answered no JSON: ${(done.stderr || '').slice(-300)}`); }
  };

  async function listYoutube(account) {
    const items = [];
    for (const tab of settings.lists.youtube.tabs) {
      const url = `https://www.youtube.com/${account.handle.startsWith('UC') ? 'channel/' + account.handle : account.handle}/${tab}`;
      const done = await run('yt-dlp', ['--flat-playlist', '--dump-json', '--extractor-retries', '3', url], 300_000);
      for (const line of done.stdout.split('\n').filter(Boolean)) {
        const v = JSON.parse(line);
        items.push({ platform: 'youtube', account: account.handle, tab, id: v.id, url: `https://www.youtube.com/watch?v=${v.id}`,
          title: v.title, text: v.description ?? null, duration: v.duration ?? null, views: v.view_count ?? null,
          published: v.timestamp ? new Date(v.timestamp * 1000).toISOString() : null, is_video: true, media: [] });
      }
      await polite();
    }
    return items;
  }

  async function listPaged(platform, account) {
    const s = settings.lists[platform];
    const items = [];
    let cursor = null;
    for (let page = 0; page < settings.pages_at_most; page++) {
      const fields = { [s.handle_field]: account.handle, ...(s.page_size ? { limit: s.page_size } : {}), ...(cursor ? { [s.cursor_field]: cursor } : {}) };
      const answer = await settleWithRefusals(() => treg(s.endpoint, s.method, fields));
      const got = at(answer, s.items) ?? [];
      items.push(...got.map(p => platform === 'x' ? xItem(account, p) : igItem(account, p)));
      const next = s.next.map(p => at(answer, p)).find(Boolean);
      const more = s.more ? at(answer, s.more) : true;
      say(platform, account.handle, 'page', page + 1, 'got', got.length, 'total', items.length);
      if (!got.length || !next || !more || next === cursor || items.length >= newest) break;
      cursor = next;
      await polite();
    }
    return items;
  }

  // One request, asked again after the refusal's own wait while a site refuses it (the number at once falls meanwhile).
  async function settleWithRefusals(ask) {
    for (;;) {
      try { const got = await limiter.use(ask); limiter.answered(); return got; }
      catch (error) { if (!(error instanceof Refused)) throw error; await limiter.refused(error.retryAfterSeconds); }
    }
  }

  // A video's timed captions from the site, through treg's catalog.
  async function captions(it) {
    const s = settings.words.youtube_transcript;
    let answer = null;
    try { answer = await settleWithRefusals(() => treg(s.endpoint, 'GET', { url: it.url, language: s.language })); } catch (error) { say('transcript failed', it.id, error.message); }
    const lines = (at(answer ?? {}, s.lines) ?? []).map(l => [Number(l.startMs) / 1000, String(l.text ?? '').replace(/\s+/g, ' ').trim()]).filter(l => l[1]);
    return lines.length ? { origin: `site captions via treg ${s.endpoint}`, lines } : null;
  }

  // A post's spoken words from a remote transcript (treg). These answers carry no times, so the one line is at second 0 and
  // the origin says "untimed": a template cites such a video by its key only.
  async function remoteWords(it) {
    const s = settings.words.remote_transcript?.[it.platform];
    if (!s) return null;
    let answer = null;
    try { answer = await settleWithRefusals(() => treg(s.endpoint, 'GET', { url: it.url })); } catch (error) { say('remote words failed', it.id, error.message); return null; }
    const found = at(answer ?? {}, s.text);
    const text = (Array.isArray(found) ? found.map(t => at(t, 'text')).filter(Boolean).join(' ') : found ?? '').replace(/\s+/g, ' ').trim();
    return text ? { origin: `remote transcript via treg ${s.endpoint} (untimed)`, lines: [[0, text]] } : null;
  }

  // A channel's flat list gives no views for Shorts. Each of the newest `candidates_within_newest` of a form with no views is asked
  // its views of its own page (the only ones the bar can use), as many at once as the site allows.
  async function readMissingViews(all) {
    const counted = {};
    const wanted = all.filter(it => {
      if (it.platform !== 'youtube' || it.views != null) return false;
      const form = formOf(it);
      counted[form] = (counted[form] ?? 0) + 1;
      return counted[form] <= settings.outliers.candidates_within_newest;
    });
    await Promise.all(wanted.map(it => settleWithRefusals(async () => {
      const done = await run('yt-dlp', ['--skip-download', '--print', '%(view_count)s', it.url], 120_000);
      if (new RegExp(settings.refusal.pattern, 'i').test(`${done.stderr}`)) throw new Refused(`yt-dlp was refused for ${it.id}: ${done.stderr.slice(-200)}`, Number(/retry[- ]after\D{0,5}(\d+)/i.exec(done.stderr)?.[1]) || null);
      const views = Number(done.stdout.trim());
      if (done.stdout.trim() !== '' && Number.isFinite(views)) it.views = views;
    })));
    say('views read from the pages of', wanted.length, 'items the list gave none for');
  }

  let items = [], listed = null, date = today();
  const keepFile = async (name, lines) => {
    const kept = await files.write(`/${date}/${name}`, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
    return { name: kept.name, identity: kept.identity, rows: lines.length };
  };
  if (args.items) {
    if (!FILES_IDENTITY.test(args.items)) throw new Error('--items is a Files identity (1f: and 64 hex)');
    items = (await files.read(args.items)).split('\n').filter(Boolean).map(l => JSON.parse(l));
    // The rows files go beside the item list they settle: a run cut off resumes into the same names.
    const where = await files.find(args.items);
    date = /^\/(\d{4}-\d{2}-\d{2})\//.exec(where?.name ?? '')?.[1] ?? date;
  } else {
    for (const account of creator.accounts.filter(a => !platforms || platforms.includes(a.platform))) {
      say('listing', account.platform, account.handle);
      const got = account.platform === 'youtube' ? await listYoutube(account) : await listPaged(account.platform, account);
      items.push(...got.slice(0, newest));
    }
    const seen = new Set();
    items = items.filter(it => !seen.has(`${it.platform}:${it.id}`) && seen.add(`${it.platform}:${it.id}`));
    await readMissingViews(items);
    listed = await keepFile(`items-${creator.slug}${tag}.jsonl`, items);
    say('listed', items.length);
  }
  // The outliers are judged from the views and dates alone, before any words are asked for.
  const judged = judgeOutliers(items, settings.outliers, now());
  const ranked = new Map(judged.outliers.map(o => [`${o.platform}:${o.id}`, o]));
  const outlierItems = items.filter(it => ranked.has(`${it.platform}:${it.id}`));
  // A channel's flat list carries views but no dates. An outlier's own page gives its upload day, so its age can be recorded.
  await Promise.all(outlierItems.filter(it => !it.published && it.platform === 'youtube').map(it => limiter.use(async () => {
    const done = await run('yt-dlp', ['--skip-download', '--print', '%(upload_date)s', it.url], 120_000);
    const day = /^(\d{4})(\d{2})(\d{2})$/.exec(done.stdout.trim());
    if (!day) return;
    it.published = `${day[1]}-${day[2]}-${day[3]}T00:00:00.000Z`;
    const o = ranked.get(`${it.platform}:${it.id}`);
    o.published = it.published; o.age_days = Math.floor((now() - Date.parse(it.published)) / 86_400_000);
  })));
  const byTier = Object.fromEntries(settings.outliers.tiers.map(edge => [`${edge}x`, judged.outliers.filter(o => o.tier === `${edge}x`).length]));
  let outliersFile = null;
  if (!args.items) {
    const kept = await files.write(`/${date}/outliers-${creator.slug}${tag}.json`, JSON.stringify({ judged_on: date, rule: settings.outliers, ...judged }, null, 1) + '\n', 'application/json');
    outliersFile = { name: kept.name, identity: kept.identity, outliers: judged.outliers.length };
  }
  const summary = { items: items.length, outliers: judged.outliers.length, by_tier: byTier, forms: judged.forms, items_file: listed, outliers_file: outliersFile };
  // The channel rows are kept last, when the words are counted, and always (a creator with no outlier still has its counts).
  const keepChannels = async transcripts => {
    try { return await keepFile(`channels-${creator.slug}${tag}.jsonl`, channelRows(creator, items, transcripts, judged, byTier, date)); }
    catch (error) { say('could not keep the channel rows', error.message); return null; }
  };
  // X and Instagram have no feed_url for the public-feed workflow: each such account with an outlier gets a watched_lists row.
  const keepWatchRows = async () => {
    const lines = watchRows(creator, items, judged, settings.watch);
    if (!lines.length) return null;
    try { return await keepFile(`watch-${creator.slug}${tag}.jsonl`, lines); }
    catch (error) { say('could not keep the watch rows', error.message); return null; }
  };
  if (only === 'list') return { result: { ...summary, channels_file: await keepChannels({}), watch_file: await keepWatchRows(), rows_files: [] } };

  // Each batch of items is asked at once (as many as the sources allow) and kept in Files when it lands. A batch whose rows
  // file Files already holds is not asked again, so a run cut off resumes from the item list it kept.
  const rowsFiles = [];
  let withWords = 0, settled = 0, skipped = 0;
  const byAccount = {};
  const startedAt = Date.now();
  const failedBatches = [];
  for (let from = 0; from < outlierItems.length; from += BATCH) {
    const number = String(from / BATCH + 1).padStart(3, '0');
    const name = `rows-${creator.slug}${tag}-${number}.jsonl`;
    const held = await files.find(`/${date}/${name}`);
    if (held) {
      rowsFiles.push({ name: held.name, identity: held.identity, rows: null, kept_before: true }); skipped += Math.min(BATCH, outlierItems.length - from);
      for (const line of (await files.read(held.identity)).split('\n').filter(Boolean)) { const l = JSON.parse(line); if (l.table === 'video_transcripts') { withWords++; byAccount[l.row.channel_id] = (byAccount[l.row.channel_id] ?? 0) + 1; } }
      continue;
    }
    const done = await Promise.all(outlierItems.slice(from, from + BATCH).map(async it => {
      try {
        let words = null;
        if (it.platform === 'youtube') words = await captions(it);
        else if (it.is_video && args.words === 'remote') words = await remoteWords(it);
        const o = ranked.get(`${it.platform}:${it.id}`);
        return rowsFor(creator, it, words, { form: o.form, tier: o.tier, ratio: o.ratio, median: o.median, views: o.views, age_days: o.age_days, published: o.published, judged_on: date });
      } catch (error) { say('failed', it.platform, it.id, error.message); return []; }
    }));
    const lines = done.flat();
    for (const l of lines.filter(l => l.table === 'video_transcripts')) { withWords++; byAccount[l.row.channel_id] = (byAccount[l.row.channel_id] ?? 0) + 1; }
    settled += done.filter(d => d.length).length;
    try { rowsFiles.push(await keepFile(name, lines)); }
    catch (error) { say('could not keep', name, error.message); failedBatches.push({ name, error: error.message.slice(0, 300) }); continue; }
    const minutes = (Date.now() - startedAt) / 60000;
    say(`${Math.min(from + BATCH, outlierItems.length)}/${outlierItems.length}`, 'at once', limiter.state().limit, `${(settled / Math.max(minutes, 1 / 60)).toFixed(1)} items a minute`);
  }
  return { result: { ...summary, with_words: withWords, channels_file: await keepChannels(byAccount), watch_file: await keepWatchRows(), rows_files: rowsFiles, failed_batches: failedBatches, resumed_items: skipped } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, word, i, all) =>
    word.startsWith('--') ? [...pairs, [word.slice(2), all[i + 1]?.startsWith('--') || all[i + 1] === undefined ? 'true' : all[i + 1]]] : pairs, []));
  if (!FILES_IDENTITY.test(args.creator ?? '')) { console.error('usage: --creator 1f:IDENTITY (the creator file kept in Files)'); process.exit(2); }
  // A Files answer that is not what the door should send is reported with its text, never a bare crash; what was kept stays kept,
  // and the same command with --items resumes from the kept item list.
  const report = error => { console.error(JSON.stringify({ error: String(error?.message ?? error).slice(0, 600), next_action: 'Run it again with --items and the kept item list: batches already kept are not asked again.' })); process.exit(1); };
  process.on('unhandledRejection', report);
  try { console.log(JSON.stringify(await pullInACreator(args))); } catch (error) { report(error); }
}
