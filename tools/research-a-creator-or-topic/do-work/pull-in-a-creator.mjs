// tools/research-a-creator-or-topic/do-work/pull-in-a-creator.mjs
//
// Pulls one creator's public words on YouTube, X and Instagram and writes the rows that describe them, all in Files: the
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
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const settings = JSON.parse(readFileSync(join(here, 'pull-in-a-creator-settings.json'), 'utf8'));
const FILES_IDENTITY = /^1f:[0-9a-f]{64}$/;
const BATCH = 50;
const READ_AT_MOST = 16 * 1024 * 1024;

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

/** The real outside world of one run: programs on this computer, Files through the Files reader, and the clock. A test hands in its own. */
export function realWorld() {
  const run = (cmd, argv, timeout = 600_000) => spawnSync(cmd, argv, { encoding: 'utf8', timeout, maxBuffer: 512 * 1024 * 1024 });
  let reader = null;
  const door = async () => reader ??= await (await import('../../live-namespace/do-work/files-stream.mjs')).readerFor();
  return {
    run,
    sleep: s => new Promise(r => setTimeout(r, s * 1000)),
    say: (...words) => console.error(new Date().toISOString(), ...words),
    today: () => new Date().toLocaleDateString('en-CA'),
    files: {
      read: async identity => readWholeText(await door(), identity),
      async write(name, text) {
        const got = await (await door()).call('write_file', { name, text, media_type: 'application/x-ndjson', name_once: true });
        return { name: got.name ?? name, identity: got.identity };
      },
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
export function rowsFor(creator, it, words) {
  const key = `${it.platform === 'youtube' ? 'yt' : it.platform === 'x' ? 'x' : 'ig'}-${it.id}`;
  const kind = it.platform === 'youtube' ? (it.tab === 'shorts' ? 'short' : 'video') : (it.is_video ? 'post video' : 'post');
  const rows = [{ table: 'inspiration_videos', row: { id: `record:inspiration-videos:${key}`, kind,
    title: it.title ?? (it.text ?? '').split('\n')[0].slice(0, 200), url: it.url, source: `${creator.name} (${it.platform} ${it.account})`,
    video_id: it.id, views: it.views == null ? null : String(it.views), length_seconds: it.duration == null ? null : String(it.duration),
    transcript_words: words ? String(textOf(words).split(' ').length) : null, transcript_from: words?.origin ?? null,
    published: it.published, description: it.text ?? null,
    extra: JSON.stringify({ creator: creator.slug, account: it.account, likes: it.likes, replies: it.replies, reposts: it.reposts, bookmarks: it.bookmarks, media: it.media, is_reply: it.is_reply, conversation: it.conversation, kind: it.kind,
      ...(it.is_video && !words ? { needs_hearing: true } : {}) }) } }];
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

// ---------- one pull ----------
export async function pullInACreator(args, world = realWorld()) {
  const { run, sleep, say, files, today } = world;
  const creator = JSON.parse(await files.read(args.creator));
  if (!creator?.slug || !Array.isArray(creator.accounts)) throw new Error('the creator file holds no slug and accounts');
  const newest = args.newest ? Number(args.newest) : Infinity;
  const only = args.only ?? 'all';
  const platforms = args.platforms ? args.platforms.split(',') : null;
  const tag = args.tag ? `-${args.tag}` : '';
  const polite = () => sleep(settings.seconds_between_requests[0] + Math.random() * (settings.seconds_between_requests[1] - settings.seconds_between_requests[0]));

  const treg = (endpoint, method, fields) => {
    const argv = ['call', endpoint, '--method', method];
    if (method === 'GET') for (const [k, v] of Object.entries(fields)) argv.push('--query', `${k}=${v}`);
    else argv.push('--data', JSON.stringify(fields));
    const done = run('treg', argv, 180_000);
    try { return JSON.parse(done.stdout); } catch { throw new Error(`treg ${endpoint} answered no JSON: ${(done.stderr || '').slice(-300)}`); }
  };

  async function listYoutube(account) {
    const items = [];
    for (const tab of settings.lists.youtube.tabs) {
      const url = `https://www.youtube.com/${account.handle.startsWith('UC') ? 'channel/' + account.handle : account.handle}/${tab}`;
      const done = run('yt-dlp', ['--flat-playlist', '--dump-json', '--extractor-retries', '3', url], 300_000);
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
      const answer = treg(s.endpoint, s.method, fields);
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

  // A video's timed captions from the site, through treg's catalog.
  function captions(it) {
    const s = settings.words.youtube_transcript;
    let answer = null;
    try { answer = treg(s.endpoint, 'GET', { url: it.url, language: s.language }); } catch (error) { say('transcript failed', it.id, error.message); }
    const lines = (at(answer ?? {}, s.lines) ?? []).map(l => [Number(l.startMs) / 1000, String(l.text ?? '').replace(/\s+/g, ' ').trim()]).filter(l => l[1]);
    return lines.length ? { origin: `site captions via treg ${s.endpoint}`, lines } : null;
  }

  // A post's spoken words from a remote transcript (treg). These answers carry no times, so the one line is at second 0 and
  // the origin says "untimed": a template cites such a video by its key only.
  function remoteWords(it) {
    const s = settings.words.remote_transcript?.[it.platform];
    if (!s) return null;
    let answer = null;
    try { answer = treg(s.endpoint, 'GET', { url: it.url }); } catch (error) { say('remote words failed', it.id, error.message); return null; }
    const found = at(answer ?? {}, s.text);
    const text = (Array.isArray(found) ? found.map(t => at(t, 'text')).filter(Boolean).join(' ') : found ?? '').replace(/\s+/g, ' ').trim();
    return text ? { origin: `remote transcript via treg ${s.endpoint} (untimed)`, lines: [[0, text]] } : null;
  }

  const date = today();
  const keepFile = async (name, lines) => {
    const kept = await files.write(`/${date}/${name}`, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
    return { name: kept.name, identity: kept.identity, rows: lines.length };
  };

  let items = [], listed = null;
  if (args.items) {
    if (!FILES_IDENTITY.test(args.items)) throw new Error('--items is a Files identity (1f: and 64 hex)');
    items = (await files.read(args.items)).split('\n').filter(Boolean).map(l => JSON.parse(l));
  } else {
    for (const account of creator.accounts.filter(a => !platforms || platforms.includes(a.platform))) {
      say('listing', account.platform, account.handle);
      const got = account.platform === 'youtube' ? await listYoutube(account) : await listPaged(account.platform, account);
      items.push(...got.slice(0, newest));
    }
    const seen = new Set();
    items = items.filter(it => !seen.has(`${it.platform}:${it.id}`) && seen.add(`${it.platform}:${it.id}`));
    listed = await keepFile(`items-${creator.slug}${tag}.jsonl`, items);
    say('listed', items.length);
  }
  if (only === 'list') return { result: { items: items.length, items_file: listed, rows_files: [] } };

  const rowsFiles = [];
  let batch = [];
  const flush = async () => {
    if (batch.length) rowsFiles.push(await keepFile(`rows-${creator.slug}${tag}-${String(rowsFiles.length + 1).padStart(3, '0')}.jsonl`, batch));
    batch = [];
  };
  let n = 0, withWords = 0;
  for (const it of items) {
    n++;
    try {
      let words = null;
      if (it.platform === 'youtube') { words = captions(it); await polite(); }
      else if (it.is_video && args.words === 'remote') words = remoteWords(it);
      if (words) withWords++;
      batch.push(...rowsFor(creator, it, words));
      say(`${n}/${items.length}`, it.platform, it.id, words ? `${words.lines.length} lines` : 'no words');
    } catch (error) { say('failed', it.platform, it.id, error.message); }
    if (n % BATCH === 0) await flush();
  }
  await flush();
  return { result: { items: items.length, with_words: withWords, items_file: listed, rows_files: rowsFiles } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, word, i, all) =>
    word.startsWith('--') ? [...pairs, [word.slice(2), all[i + 1]?.startsWith('--') || all[i + 1] === undefined ? 'true' : all[i + 1]]] : pairs, []));
  if (!FILES_IDENTITY.test(args.creator ?? '')) { console.error('usage: --creator 1f:IDENTITY (the creator file kept in Files)'); process.exit(2); }
  console.log(JSON.stringify(await pullInACreator(args)));
}
