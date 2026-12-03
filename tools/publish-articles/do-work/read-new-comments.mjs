// tools/publish-articles/do-work/read-new-comments.mjs
//
// PURPOSE
//   Read what real people newly wrote where an owner's audience talks: each source row names a catalog endpoint of the
//   owner's tool caller (by default tool:call-a-treg-endpoint, whose key stays in the vault) and its query, and this
//   program asks each one, at once, and answers every post or comment in one shape, newest first:
//     { source, platform, id, url, words, likes, at, author_is_creator }
//   words is the person's own text exactly as the service gave it (a post's title, then its body); nothing is reworded.
//
// USE
//   node read-new-comments.mjs SOURCES_JSON CLI COMPUTER [SINCE_ISO]
//   SOURCES_JSON: [{ id, platform: "Reddit" | "YouTube", endpoint, query, max_cost_usd? }]. A YouTube source names a
//   video (query.url) or a channel's newest videos (endpoint of a channel-videos list, with comments_per_video): for a
//   channel the program reads its newest videos, then each video's newest comments. A source with `composio`
//   ({account_id, user_id, channel_id, pages?}) reads a channel's public comment threads through tool:run-a-composio-action
//   (do-work/composio-youtube-comments.mjs), for a channel the treg catalog does not list. CLI: the command the person
//   installed (it runs run-a-tool). COMPUTER: the computer whose vault holds the endpoint's key. SINCE_ISO: drop
//   anything older (default: 30 days ago).
//   Prints {"items": [...], "read": [{source, count, error?}], "seconds"}.
//
// NON-NEGOTIABLE INVARIANTS
//   1. No key is read, printed or passed here; the caller tool reads it from the vault on its own computer.
//   2. A source that fails is reported in read with its reason and never stops the others.
//   3. Words are kept exactly as given; a comment written by the channel itself (author_is_creator) is marked, not kept
//      out, so the caller decides.
import { execFile } from 'node:child_process';
import { readComposioChannelComments } from './composio-youtube-comments.mjs';
import { limiter } from './run-with-a-limit.mjs';

// One ask gets 45 s and at most 8 are in flight, so one slow source or a busy door never holds the rest: a source that
// runs out its time box is reported in `read` with that reason and every other source is still answered.
const LIMIT_MS = 45_000;
const inFlight = limiter(8);
const [, , sourcesText, cli, computer, sinceText] = process.argv;
const since = Date.parse(sinceText || '') || Date.now() - 30 * 86400_000;
const started = Date.now();

function call(endpoint, query, maxCost = 0.05) {
  const input = JSON.stringify({ endpoint, method: 'GET', query, max_cost_usd: maxCost });
  return inFlight(() => new Promise(resolve => {
    execFile(cli, ['run-a-tool', 'tool:call-a-treg-endpoint', input, '--pin', computer], { timeout: LIMIT_MS, maxBuffer: 64 << 20 }, (error, stdout) => {
      const at = String(stdout || '').indexOf('{');
      let answer = null;
      try { answer = JSON.parse(String(stdout).slice(at)); } catch { /* no JSON */ }
      if (!answer) return resolve({ error: error ? String(error.message).slice(0, 200) : 'no JSON answer' });
      if (answer.error) return resolve({ error: String(answer.error).slice(0, 300) });
      resolve({ result: answer.result ?? {} });
    });
  }), LIMIT_MS + 5_000, endpoint);
}

const iso = value => {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  const ms = Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : Date.parse(String(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

const fromReddit = (source, result) => (result.posts ?? []).map(p => ({
  source: source.id, platform: 'Reddit', id: String(p.id), url: `https://www.reddit.com/comments/${p.id}`,
  words: [p.title, p.selftext].filter(Boolean).join('. '), likes: Number(p.score ?? 0), at: iso(p.created_utc),
  author_is_creator: false, adult: Boolean(p.over_18), place: p.subreddit ? `r/${p.subreddit}` : null,
}));

const fromYouTube = (source, result, videoUrl) => (result.comments ?? []).map(c => ({
  source: source.id, platform: 'YouTube', id: String(c.id), url: `${videoUrl}${videoUrl.includes('?') ? '&' : '?'}lc=${c.id}`,
  words: String(c.content ?? ''), likes: Number(c.engagement?.likes ?? 0), at: iso(c.publishedTime),
  author_is_creator: Boolean(c.author?.isCreator), adult: false, place: videoUrl,
}));

function askComposio(input) {
  return inFlight(() => new Promise((resolve, reject) => {
    execFile(cli, ['run-a-tool', 'tool:run-a-composio-action', JSON.stringify(input), '--pin', computer], { timeout: LIMIT_MS, maxBuffer: 64 << 20 }, (error, stdout) => {
      const at = String(stdout || '').indexOf('{');
      let answer = null;
      try { answer = JSON.parse(String(stdout).slice(at)); } catch { /* no JSON */ }
      if (!answer) return reject(new Error(error ? String(error.message).slice(0, 200) : 'no JSON answer'));
      if (answer.error) return reject(new Error(String(answer.error).slice(0, 300)));
      resolve(answer.result ?? {});
    });
  }), LIMIT_MS + 5_000, 'the Composio read').then(answer => {
    if (answer && answer.error && Object.keys(answer).length === 1) throw new Error(answer.error);
    return answer;
  });
}

async function readSource(source) {
  if (source.composio) return readComposioChannelComments(source, askComposio);
  if (source.platform === 'Reddit') {
    const answer = await call(source.endpoint, source.query, source.max_cost_usd);
    return answer.error ? { error: answer.error } : { items: fromReddit(source, answer.result) };
  }
  if (source.platform === 'YouTube' && source.query?.url) {
    const answer = await call(source.endpoint, source.query, source.max_cost_usd);
    return answer.error ? { error: answer.error } : { items: fromYouTube(source, answer.result, source.query.url) };
  }
  if (source.platform === 'YouTube' && source.videos_endpoint) {
    const list = await call(source.videos_endpoint, source.videos_query, source.max_cost_usd);
    if (list.error) return { error: list.error };
    const videos = (list.result.videos ?? list.result.items ?? []).slice(0, Number(source.videos ?? 3));
    const urls = videos.map(v => v.url ?? (v.id ? `https://www.youtube.com/watch?v=${v.id}` : null)).filter(Boolean);
    const answers = await Promise.all(urls.map(url => call(source.endpoint, { ...(source.query ?? {}), url }, source.max_cost_usd)));
    const items = answers.flatMap((a, i) => (a.error ? [] : fromYouTube(source, a.result, urls[i])));
    const failed = answers.filter(a => a.error).length;
    return { items, ...(failed ? { error: `${failed} of ${urls.length} videos could not be read` } : {}) };
  }
  return { error: 'a source names neither a Reddit endpoint, a YouTube video nor a channel list' };
}

const sources = JSON.parse(sourcesText);
const answers = await Promise.all(sources.map(readSource));
const seen = new Set();
const items = answers.flatMap(a => a.items ?? [])
  .filter(item => item.words.trim() && (!item.at || Date.parse(item.at) >= since))
  .filter(item => (seen.has(`${item.platform}:${item.id}`) ? false : seen.add(`${item.platform}:${item.id}`)))
  .sort((a, b) => String(b.at).localeCompare(String(a.at)));
const read = sources.map((s, i) => ({ source: s.id, count: (answers[i].items ?? []).length, ...(answers[i].error ? { error: answers[i].error } : {}) }));
console.log(JSON.stringify({ items, read, seconds: Math.round((Date.now() - started) / 100) / 10 }));
