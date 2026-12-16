import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
// tools/read-a-page-in-arc/read-a-page-in-arc.mjs
//
// PURPOSE
//   Reads one public page in the person's Arc browser through its AppleScript interface, the route the browser work uses when
//   no browser extension is connected. It opens the URL in a tab of its own, waits for the page to finish loading, reads its
//   title, address and visible text, and closes that tab. Click nothing: the tab is only read.
//
//     node read-a-page-in-arc.mjs < input.json
//
//   input.json: { "url": "https://...", "video"?: { "looks"?: 2-5, "gap_seconds"?: 1-10 } }. Prints one JSON line:
//   { title, url, text } or { error }. With `video` it also answers { video: { looks: [{ at, found, currentTime, duration,
//   readyState, paused, ended }], advanced } }: the page's first video read in the same tab, nothing started or changed, and
//   `advanced` true only when every look's currentTime is later than the one before.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Only http and https addresses are opened; any other scheme is refused before Arc is touched.
//   2. The tab is addressed by its window and tab id (arc-tab.mjs), never as "the active tab": a read gets its own page.
//   3. The tab the run opened is closed in every case, including when the read fails.
//   4. A tab that lands on another host is refused, not read.
//   5. The visible text is capped at `most_text_chars`; the wait for the page is bounded by `most_wait_seconds`.
import { text } from 'node:stream/consumers';
import { arcSaid, arcTab } from './arc-tab.mjs';
import { readyStateScript, stashPageScript, textPieceScript, videoStateScript } from './page-scripts.mjs';

const most_text_chars = 20000;
const most_wait_seconds = 30;
const hostOf = (address) => new URL(address).hostname.toLowerCase().replace(/^www\./, '');
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

const most_video_wait_seconds = 12;
const video_looks = { fewest: 2, most: 5, usual: 2 };
const video_gap_seconds = { fewest: 1, most: 10, usual: 3 };
const within = (value, { fewest, most, usual }) => (Number.isInteger(value) ? Math.min(most, Math.max(fewest, value)) : usual);

/** Waits (bounded) until the page's first video has data to play; answers whether it did. Starts and changes nothing. */
async function waitForVideo(tab) {
  const deadline = Date.now() + most_video_wait_seconds * 1000;
  for (;;) {
    const state = await tab.evaluate(videoStateScript());
    if (state.found && state.readyState >= 2) return true;
    if (Date.now() >= deadline) return false;
    await pause(1000);
  }
}

/** The page's first video read `looks` times, `gap_seconds` apart, from the one tab: each look has the time it was read in UTC. */
async function watchVideo(tab, asked) {
  const looks = within(asked.looks, video_looks);
  const gap = within(asked.gap_seconds, video_gap_seconds);
  const read = [];
  for (let at = 0; at < looks; at++) {
    if (at > 0) await pause(gap * 1000);
    read.push({ at: new Date().toISOString(), ...(await tab.evaluate(videoStateScript())) });
  }
  const advanced = read.length > 1 && read.every((look, at) => look.found && (at === 0 || look.currentTime > read[at - 1].currentTime));
  return { looks: read, advanced };
}

/** Reads one page: { title, url, text } (and, when `video` is asked, { video: { looks, advanced } }) or { error }. */
export async function readPageInArc(input, { exec } = {}) {
  const url = typeof input?.url === 'string' ? input.url.trim() : '';
  if (!/^https?:\/\/\S+$/i.test(url)) return { error: 'The address must be an http or https address.' };
  const asked = input?.video === undefined ? null : input.video;
  if (input?.video !== undefined && (asked === null || typeof asked !== 'object' || Array.isArray(asked))) return { error: 'video must be an object: { looks?, gap_seconds? }.' };
  const tab = arcTab({ exec, timeout_ms: 25000 });
  try {
    await tab.open(url);
    const deadline = Date.now() + most_wait_seconds * 1000;
    await pause(1000);
    while ((await tab.evaluate(readyStateScript())) !== 'complete') {
      if (Date.now() >= deadline) return { error: `The page did not finish loading within ${most_wait_seconds} seconds.` };
      await pause(1000);
    }
    if (asked) await waitForVideo(tab);
    const page = await tab.evaluate(stashPageScript(most_text_chars));
    if (hostOf(page.url) !== hostOf(url)) {
      return { error: `Arc opened ${page.url}, not the address asked (${url}). Nothing was read.` };
    }
    const cap = Math.min(page.textChars, most_text_chars);
    const body = cap > 0 ? await tab.evaluate(textPieceScript(0, cap)) : '';
    return { title: page.title, url: page.url, text: body, ...(asked ? { video: await watchVideo(tab, asked) } : {}) };
  } catch (error) {
    return { error: `Arc did not answer: ${arcSaid(error)}` };
  } finally {
    await tab.close().catch(() => {});
  }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const input = JSON.parse((await text(process.stdin)) || '{}');
  console.log(JSON.stringify(await readPageInArc(input)));
}
