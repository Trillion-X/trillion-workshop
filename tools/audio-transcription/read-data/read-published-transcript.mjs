// Published transcripts are read before native programs are discovered. Provider addresses and JSON paths are data.
// The public-address owner judges DNS and redirects; this reader additionally keeps every hop at the same publisher.
// A transcript is accepted only as a complete ordered sequence of timed cues in the requested language.
// No media, temporary folder, subprocess or account capability is used by this branch.
import settings from './published-transcripts.json' with { type: 'json' };
import { nodePublicFetch } from '../../http-client/do-work/node-public-fetch.mjs';
import { readResponseBytes } from '../../refuse-requests-to-private-addresses/public-address.mjs';

const at = (value, keys) => keys.reduce((found, key) => found?.[key], value);
const clean = text => String(text ?? '').replace(/\s+/g, ' ').trim();
const fail = (message, extra = {}) => Object.assign(new Error(message), { code: 'published_transcript_refused', ...extra });

function languageOf(input, url, provider, pathLanguage) {
  const asked = input.languages ?? input.language ?? url.searchParams.get(provider.language_parameter) ?? pathLanguage ?? provider.default_language;
  // The link reader's default en.*,en means English. An explicit list is tried in its stated order by that reader
  // if the publisher has no first-choice transcript; regexes are never inserted in a provider URL.
  const language = String(asked).split(',')[0].trim().replace(/\.\*$/, '');
  if ((provider.native_only_language_expressions ?? []).includes(language.toLowerCase())) return null;
  return /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(language) ? language : null;
}

/** The exact published-transcript address for a supported page, or null without a request for any other host. */
export function publishedTranscriptRoute(input, config = settings) {
  let url;
  try { url = new URL(String(input?.url ?? '')); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
  for (const provider of config.providers) {
    if (!provider.hosts.includes(url.hostname.toLowerCase().replace(/\.$/, ''))) continue;
    const match = new RegExp(provider.path_pattern).exec(url.pathname);
    if (!match) return null;
    const id = match.groups?.id ?? match[1];
    const language = languageOf(input, url, provider, match.groups?.language);
    // The native caption reader owns richer language expressions. Never substitute English for an explicit request.
    if (!language) return null;
    const address = new URL(provider.transcript_path.replace('{id}', encodeURIComponent(id)), provider.origin);
    address.searchParams.set(provider.language_parameter, language);
    return { provider, id, language, address: address.href };
  }
  return null;
}

const attribute = (tag, name) => tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i'))?.slice(1).find(value => value !== undefined);

/** Read the publisher's timed cues, without evaluating scripts or treating a page summary as a transcript. */
export function publishedTranscriptFromHtml(html, route, url) {
  const { provider, language } = route;
  if (provider.format !== 'next-data-cues') throw fail('The published transcript format has no reader.');
  let data;
  for (const [, attributes, content] of String(html).matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (attribute(attributes, 'id') !== provider.script_id) continue;
    try { data = JSON.parse(content); } catch { throw fail('The published transcript page contains invalid JSON.'); }
    break;
  }
  if (!data) return null;
  const page = at(data, provider.page_path);
  const video = at(page, provider.video_path);
  const translation = at(page, provider.translation_path);
  if (translation === null || translation === undefined) return null;
  const actualLanguage = at(translation, provider.language_path);
  if (typeof actualLanguage !== 'string' || actualLanguage.toLowerCase() !== language.toLowerCase()) return null;
  const transcriptVideo = at(page, provider.transcript_video_path);
  if (!video || !video.id || !transcriptVideo?.id || String(video.id) !== String(transcriptVideo.id)) {
    throw fail('The published transcript does not identify the same recording as its page.');
  }
  if (!Array.isArray(translation.paragraphs) || translation.paragraphs.some(paragraph => !Array.isArray(paragraph?.cues))) {
    throw fail('The published transcript does not contain complete paragraphs of timed cues.');
  }
  const cues = translation.paragraphs.flatMap(paragraph => paragraph.cues);
  if (!cues.length) return null;
  let previous = -1;
  const starts = cues.map(cue => {
    if (typeof cue?.text !== 'string' || !clean(cue.text) || !Number.isFinite(cue.time) || cue.time < 0 || cue.time < previous) {
      throw fail('The published transcript contains an empty cue or invalid cue timing.');
    }
    previous = cue.time;
    return { start: cue.time / provider.time_divisor, text: clean(cue.text) };
  });
  const duration = Number.isFinite(video.duration) && video.duration >= starts.at(-1).start ? video.duration : null;
  const segments = starts.map((cue, index) => ({ ...cue, end: starts[index + 1]?.start ?? duration ?? cue.start }));
  return {
    url, title: typeof video.title === 'string' ? video.title : null, duration_seconds: duration,
    text: segments.map(cue => cue.text).join(' '), segments, language: actualLanguage,
    heard_whole: true, source: 'captions', produced_by: provider.produced_by,
    transcript_url: route.address, timing: 'publisher cue starts; ends use the next cue start',
  };
}

/** null means the publisher offers no matching transcript. A denial, throttle or unsafe redirect remains a failure. */
export async function readPublishedTranscript(input, { config = settings, fetchPage } = {}) {
  const route = publishedTranscriptRoute(input, config);
  if (!route) return null;
  const fetcher = fetchPage ?? nodePublicFetch({ maxBytes: config.max_bytes, timeoutMs: config.timeout_ms });
  let address = route.address;
  for (let redirects = 0; redirects <= config.max_redirects; redirects++) {
    const response = await fetcher(address, {
      redirect: 'manual', signal: AbortSignal.timeout(config.timeout_ms),
      headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'PublicTranscriptReader/1.0' },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel?.();
      const location = response.headers.get('location');
      if (!location || redirects === config.max_redirects) throw fail('The transcript page redirected without a usable destination.');
      const next = new URL(location, address);
      const nextTalk = new RegExp(route.provider.path_pattern).exec(next.pathname);
      if (next.origin !== new URL(route.provider.origin).origin || (nextTalk?.groups?.id ?? nextTalk?.[1]) !== route.id || next.username || next.password) {
        throw fail('The transcript page redirected outside its original public recording.');
      }
      address = next.href;
      continue;
    }
    if ([404, 410].includes(response.status)) { await response.body?.cancel?.(); return null; }
    if (!response.ok) {
      await response.body?.cancel?.();
      throw fail(`The transcript publisher returned HTTP ${response.status}.`, { status: response.status });
    }
    const media = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!['text/html', 'application/xhtml+xml'].includes(media)) {
      await response.body?.cancel?.();
      throw fail('The transcript publisher did not return an HTML transcript page.');
    }
    if (Number(response.headers.get('content-length')) > config.max_bytes) {
      await response.body?.cancel?.();
      throw fail('The transcript page is larger than the read limit.');
    }
    const bytes = await readResponseBytes(response, { maxBytes: config.max_bytes });
    return publishedTranscriptFromHtml(new TextDecoder().decode(bytes), { ...route, address }, input.url);
  }
  throw fail('The transcript page redirected too many times.');
}

