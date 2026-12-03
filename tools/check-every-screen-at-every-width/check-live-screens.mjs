// tools/check-every-screen-at-every-width/check-live-screens.mjs
//
// PURPOSE
//   The live check: opens each page at its real address the way a person's phone or computer opens it (a cold load in its
//   own browser context, the phone's processor and network slowed as live-screens.json says), and measures what the person
//   waits for: when the first paint and the first contentful paint come, when the screen first shows anything (blank_ms),
//   when it is usable (usable_ms: the ready selector is visible and the main thread has been idle for usable_idle_ms), the
//   longest task, the console errors and the failed requests. Then it taps the controls the input names and reports whether
//   each tap showed what its expect names, how long that took, and a picture of the screen. It judges nothing: it reports
//   the numbers and the pictures, and the workflow that calls it compares them with the bar kept as DATA.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Measures only. A page is never passed or failed here, and no threshold is named here.
//   2. Every view of a page is a cold load in a new browser context, so nothing of one view is cached into another.
//   3. The pictures are the person's own: each is kept in their Files as /{YYYY-MM-DD}/{its file name} (the day it was taken,
//      this computer's time zone; a name that day already holds for other bytes gets - and the first 8 hex of the identity
//      before .png; Files' name rule, Dec 1 2026) through the run's files right (read-data/whole-file.mjs writeWholeFile), and
//      returned by its 1f: identity and name. The run is never in the name: it is a fact. When the input gives keep_as
//      { owner, kind }, the answer's `things` lists one row a picture for workflow:keep-many-things (facts: group = the run,
//      check_run, page, view, side), which the calling workflow keeps. A picture the files right cannot keep is returned as
//      base64 only when it is at most inline_png_bytes, and the answer says why it was not kept.
//   4. A sign-in is the owner's handoff: its cookies are added to the page's context and never printed, returned, logged or
//      put in a failure. A URL in the report has its query and fragment removed, where a sign-in token would sit.
//   5. A view not begun by `until` is answered as skipped with its reason, never started late.
//   6. Pages are opened by a browser that goes where the page sends its requests, as a phone's does; nothing here names a page.
//
// SHAPE
//   checkLiveScreens({ pages, views?, until?, keep_as? }, host) -> { run, seconds, pages: [{ id, views: [{ view, new, old?, taps? }] }], things? }
//     pages   [{ id, url, old_url?, sign_in?, reach?, ready?, finds?, measures?, taps? }]: id is a name for the page; url is the address a person opens;
//             old_url is the address of the old way, measured the same way; sign_in is { kind: 'held-session' } (the cookies of
//             the page's origin, read from the proof session the signed-in row mounts on fd 4); ready is a CSS selector that must be visible before the page is usable;
//             finds is [{ name, text } or { name, appears: css }], read together on the new side before taps; each reports found and rendered.
//             measures is { boxes?: [{ name, css }], colours?: css }, read on the new side after its picture, before taps:
//             window_width and page_width (the page's scroll width), each named box's first visible elements (left, width,
//             content_left, content_width: the border box and the box inside its padding and borders, in CSS pixels), and every
//             distinct computed colour the visible elements under colours draw with (color where the element has its own text,
//             background-color when not fully transparent, each border side's colour where that side is drawn), each with its
//             count, the CSS value, the colour as sRGB [r, g, b, a] and where it was first seen. It measures; the caller judges.
//             taps is [{ name, selector, expect: { appears?: css, text?: string, url_changes?: true, changes?: true } }], each tap
//             made on the new side after its load, one after another, with every expect named there holding to count as worked.
//     views   the view ids of views.json (phone, tablet, desktop); all of them when left out. A view's throttle is in live-screens.json.
//     until   epoch milliseconds; a view not begun by then is answered as { view, skipped: 'until' }.
//   A side is { status, first_paint_ms, first_contentful_paint_ms, usable_ms, blank_ms, longest_task_ms, console_errors,
//   console_error_count, failed_requests, failed_request_count, picture, picture_kept, reason?, png_base64?, error?, signed_out?, finds?,
//   measures? }.
//   signed_out is true when a signed-in view ended on a sign-in path (live-screens.json sign_in_paths).
//   capture_changed is true when the document or DOM changed across the picture: usable_ms and the finds' found/rendered
//   are then null, with error capture_changed on each find. The witness measures DOM consistency, not pixel-only motion.
//   A tap is { name, worked, ms, detail, picture, picture_kept, reason?, png_base64? }.
//   Refuses (code refused, nothing is opened) a page without an id, url or unique id, an address that is not http or https, a
//   view views.json does not name, an expect with no known key, and a sign-in cookie without a name or value. The signed-in row's
//   entry (checkLiveScreensSignedIn) also refuses a page with no sign_in.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { launchChromium, onThisPath } from '../headless-browser/launch.mjs';
import { readViews } from './check-screens.mjs';
import { readHeldSessions, sessionFor } from './held-session.mjs';
import { makeHashCodeHexFromBytes } from '../content-identity/read-data/identity.mjs';
import { writeWholeFile } from '../workflows/read-data/whole-file.mjs';

export const LIVE = JSON.parse(readFileSync(new URL('./live-screens.json', import.meta.url), 'utf8'));

const EXPECT_KEYS = ['appears', 'text', 'url_changes', 'changes'];
const LIST_LIMIT = 20;
const TEXT_LIMIT = 300;
const POLL_MS = 50;

function refuse(message) {
  return Object.assign(new Error(message), { code: 'refused' });
}

// The short, safe words of a name in Files and of a row's id: lower case letters, digits and dashes.
export function slugOf(text, fallback) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || fallback;
}

// A URL with its query and fragment removed: a sign-in token or a page's state can sit there.
export function addressOf(url) {
  const { origin, pathname } = new URL(url);
  return `${origin}${pathname}`;
}

const clip = text => String(text).replace(/\s+/g, ' ').slice(0, TEXT_LIMIT);
const firstLine = error => clip(String(error?.message ?? error).split('\n')[0]);
const ms = value => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null);

function httpAddress(url, what) {
  let parsed;
  try { parsed = new URL(url); } catch { throw refuse(`${what} is a full address (http or https).`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw refuse(`${what} is a full address (http or https).`);
  return url;
}

// sign_in is { kind: 'held-session' }: the page signs in with its origin's cookies from the proof session the signed-in row mounts
// (held-session.mjs). No cookie is ever an input, so none can pass through a caller's step answer.
function signInOf(signIn, what) {
  if (signIn === undefined) return null;
  if (signIn?.kind !== 'held-session' || Object.keys(signIn).length !== 1) {
    throw refuse(`${what}: sign_in is { kind: 'held-session' }; the session is the proof account's, mounted by the signed-in row.`);
  }
  return { kind: 'held-session' };
}

// reach: the steps that take the page to the screen a person measures (sidebar taps, waits), run after load and sign-in.
function reachOf(reach, what) {
  if (reach === undefined) return [];
  if (!Array.isArray(reach)) throw refuse(`${what}: reach is a list of { tap: selector } or { wait: selector }.`);
  return reach.map((step, at) => {
    if (step && typeof step.tap === 'string' && step.tap && Object.keys(step).length === 1) return { tap: step.tap };
    if (step && typeof step.wait === 'string' && step.wait && Object.keys(step).length === 1) return { wait: step.wait };
    throw refuse(`${what}: reach[${at}] is { tap: selector } or { wait: selector }.`);
  });
}

// finds: [{ name, text? | appears? }] read after the screen is usable, without a tap: whether the text is on the page or the
// selector shows, and what it shows. A label a script renders is found only once the script has run.
function findsOf(finds, what) {
  if (finds === undefined) return [];
  if (!Array.isArray(finds)) throw refuse(`${what}: finds is a list of { name, text } or { name, appears }.`);
  return finds.map((find, at) => {
    if (!find || typeof find.name !== 'string' || !find.name) throw refuse(`${what}: finds[${at}] needs a name.`);
    const keys = Object.keys(find).filter(key => key !== 'name');
    if (keys.length !== 1 || !['text', 'appears'].includes(keys[0])) throw refuse(`${what}: finds[${at}] names text or appears, one of them.`);
    if (typeof find[keys[0]] !== 'string' || !find[keys[0]]) throw refuse(`${what}: finds[${at}].${keys[0]} is a non-empty string.`);
    return find;
  });
}

// measures: { boxes?: [{ name, css }], colours?: css }: what is read of the page's boxes and colours (see SHAPE).
function measuresOf(measures, what) {
  if (measures === undefined) return null;
  if (!measures || typeof measures !== 'object' || Array.isArray(measures)) throw refuse(`${what}: measures is { boxes?, colours? }.`);
  const extra = Object.keys(measures).filter(key => !['boxes', 'colours'].includes(key));
  if (extra.length > 0) throw refuse(`${what}: measures names boxes and colours only, not ${extra.join(', ')}.`);
  const boxes = measures.boxes ?? [];
  if (!Array.isArray(boxes)) throw refuse(`${what}: measures.boxes is a list of { name, css }.`);
  const names = new Set();
  boxes.forEach((box, at) => {
    if (!box || typeof box.name !== 'string' || !box.name || typeof box.css !== 'string' || !box.css || Object.keys(box).length !== 2) {
      throw refuse(`${what}: measures.boxes[${at}] is { name, css }, each a non-empty string.`);
    }
    if (names.has(box.name)) throw refuse(`${what}: measures.boxes names ${box.name} twice.`);
    names.add(box.name);
  });
  if (measures.colours !== undefined && (typeof measures.colours !== 'string' || !measures.colours)) throw refuse(`${what}: measures.colours is a CSS selector.`);
  return { boxes, colours: measures.colours ?? null };
}

function tapsOf(taps, what) {
  if (taps === undefined) return [];
  if (!Array.isArray(taps)) throw refuse(`${what}: taps is a list of { name, selector, expect }.`);
  return taps.map((tap, at) => {
    if (!tap || typeof tap.name !== 'string' || !tap.name || typeof tap.selector !== 'string' || !tap.selector) {
      throw refuse(`${what}: taps[${at}] needs a name and a selector.`);
    }
    const expect = tap.expect ?? {};
    const keys = Object.keys(expect);
    if (keys.length === 0 || keys.some(key => !EXPECT_KEYS.includes(key))) throw refuse(`${what}: taps[${at}].expect names ${EXPECT_KEYS.join(', ')}.`);
    if (expect.appears !== undefined && typeof expect.appears !== 'string') throw refuse(`${what}: taps[${at}].expect.appears is a CSS selector.`);
    if (expect.text !== undefined && typeof expect.text !== 'string') throw refuse(`${what}: taps[${at}].expect.text is a string.`);
    if (expect.url_changes !== undefined && expect.url_changes !== true) throw refuse(`${what}: taps[${at}].expect.url_changes is true.`);
    if (expect.changes !== undefined && expect.changes !== true) throw refuse(`${what}: taps[${at}].expect.changes is true.`);
    return { name: tap.name, selector: tap.selector, expect };
  });
}

// The plan the input asks for, checked before a browser is started.
export function planOf(input) {
  const { pages, views, until } = input ?? {};
  if (!Array.isArray(pages) || pages.length === 0) throw refuse('Give pages: [{ id, url, old_url?, sign_in?, ready?, taps? }].');
  const known = readViews().widths;
  const ids = views === undefined ? known.map(view => view.id) : views;
  if (!Array.isArray(ids) || ids.length === 0 || ids.some(id => !known.some(view => view.id === id))) {
    throw refuse(`views is a list of ${known.map(view => view.id).join(', ')}.`);
  }
  if (until !== undefined && !Number.isFinite(until)) throw refuse('until is epoch milliseconds.');
  const slugs = new Set();
  const planned = pages.map((page, at) => {
    if (!page || typeof page.id !== 'string' || !page.id) throw refuse(`pages[${at}] needs an id: a name for the page.`);
    const what = `pages[${at}] (${page.id})`;
    const slug = slugOf(page.id, `page-${at}`);
    if (slugs.has(slug)) throw refuse(`${what}: another page has the name ${slug}; give each its own id.`);
    slugs.add(slug);
    if (typeof page.url !== 'string') throw refuse(`${what} needs url: the address a person opens.`);
    if (page.ready !== undefined && (typeof page.ready !== 'string' || !page.ready)) throw refuse(`${what}: ready is a CSS selector.`);
    return {
      id: page.id,
      slug,
      url: httpAddress(page.url, `${what}: url`),
      oldUrl: page.old_url === undefined ? null : httpAddress(page.old_url, `${what}: old_url`),
      signIn: signInOf(page.sign_in, what),
      reach: reachOf(page.reach, what),
      ready: page.ready ?? null,
      taps: tapsOf(page.taps, what),
      finds: findsOf(page.finds, what),
      measures: measuresOf(page.measures, what),
    };
  });
  return {
    pages: planned,
    views: known.filter(view => ids.includes(view.id)).map(view => ({ ...view, throttle: LIVE.throttle[view.id] ?? null })),
    until: until ?? null,
  };
}

// Runs in the page before any of its own scripts: the paint and long-task observers, and a frame loop that records when the
// screen first shows anything, when the ready selector is visible, when the page has loaded, and when it is usable.
// Self-contained (addInitScript sends its source): it names nothing outside itself.
function measureInit({ idleMs, ready }) {
  // origin is this document's start on the wall clock: a page that goes through a redirect or a sign-in hop is a new document
  // with its own performance clock, so every time here is read as origin + time and set against the run's own start.
  const live = { origin: performance.timeOrigin, firstPaint: null, firstContentful: null, longest: 0, lastLongEnd: 0, blankAt: null, readyAt: null, loadAt: null, usableAt: null };
  window.__live = live;
  const watch = (type, take) => {
    try { new PerformanceObserver(list => list.getEntries().forEach(take)).observe({ type, buffered: true }); } catch { /* not in this browser */ }
  };
  watch('paint', entry => {
    if (entry.name === 'first-paint') live.firstPaint ??= entry.startTime;
    if (entry.name === 'first-contentful-paint') live.firstContentful ??= entry.startTime;
  });
  watch('longtask', entry => {
    live.longest = Math.max(live.longest, entry.duration);
    live.lastLongEnd = Math.max(live.lastLongEnd, entry.startTime + entry.duration);
  });
  const shown = element => {
    if (!element) return false;
    const box = element.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return false;
    for (let parent = element; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) return false;
    }
    return true;
  };
  const painted = element => {
    if (!shown(element)) return false;
    if (/^(IMG|SVG|CANVAS|VIDEO|PICTURE|IFRAME|INPUT|BUTTON|SELECT|TEXTAREA)$/i.test(element.tagName)) return true;
    return [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim() !== '');
  };
  // The same in-document check serves the first ready frame, reach steps and the final read. Keep it out of the timings.
  const drawn = element => shown(element) && (painted(element) || [...element.querySelectorAll('*')].some(painted));
  const hasDrawnReady = () => {
    if (!ready) return true;
    try { return [...document.querySelectorAll(ready)].some(drawn); } catch { return false; }
  };
  const visibleText = element => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const parts = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.textContent.trim() && shown(node.parentElement)) parts.push(node.textContent);
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  };
  const readFinds = finds => finds.map(find => {
    const key = 'text' in find ? 'text' : 'appears';
    try {
      if (key === 'text') {
        const text = find.text.replace(/\s+/g, ' ').trim();
        const found = document.body ? visibleText(document.body).includes(text) : false;
        return { ...find, found, rendered: found ? find.text : null };
      }
      const match = [...document.querySelectorAll(find.appears)].find(shown);
      return { ...find, found: Boolean(match), rendered: match ? visibleText(match).slice(0, 200) : null };
    } catch (error) {
      return { ...find, found: false, rendered: null, error: String(error.message).split('\n')[0].slice(0, 300) };
    }
  });
  // A capture is bracketed by one synchronous read on either side. The witness survives an empty-then-restored pane,
  // but ignores the caret-only style writes Playwright itself makes while taking a picture.
  let capture = null;
  const withoutCaret = css => {
    const style = document.createElement('span').style;
    style.cssText = css ?? '';
    style.removeProperty('caret-color');
    return style.cssText;
  };
  const changedBy = records => records.some(record => record.type !== 'attributes' || record.attributeName !== 'style'
    || withoutCaret(record.oldValue) !== withoutCaret(record.target.getAttribute('style')));
  const snapshot = finds => ({ ...live, readyNow: hasDrawnReady(), finds: readFinds(finds) });
  Object.defineProperties(live, {
    hasDrawnReady: { value: hasDrawnReady },
    beginCapture: { value: (finds, id) => {
      const witness = { id, finds, changed: false, observer: new MutationObserver(records => { witness.changed ||= changedBy(records); }) };
      witness.observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true, attributeOldValue: true });
      capture = witness;
      return { ...snapshot(finds), captureId: id };
    } },
    endCapture: { value: () => {
      if (!capture) return null;
      const witness = capture;
      capture = null;
      witness.changed ||= changedBy(witness.observer.takeRecords());
      witness.observer.disconnect();
      return { ...snapshot(witness.finds), captureId: witness.id, changed: witness.changed };
    } },
  });
  // A task that keeps the main thread busy shows as a gap between two frames; the observer may report it only later, so the
  // gap itself counts too (a frame that comes this long after the last one ran a task that long).
  let lastFrame = performance.now();
  const frame = () => {
    const now = performance.now();
    if (now - lastFrame > 50) {
      live.longest = Math.max(live.longest, now - lastFrame);
      live.lastLongEnd = Math.max(live.lastLongEnd, now);
    }
    lastFrame = now;
    if (live.blankAt === null && document.body && [...document.body.querySelectorAll('*')].some(painted)) live.blankAt = now;
    if (live.readyAt === null && ready && hasDrawnReady()) live.readyAt = now;
    if (live.loadAt === null && document.readyState === 'complete') live.loadAt = now;
    const settled = ready ? live.readyAt : live.loadAt;
    if (live.usableAt === null && settled !== null && now - live.lastLongEnd >= idleMs) live.usableAt = now;
    // Frames run until the screen is usable and something is shown, so both times are seen when they come.
    if (live.usableAt === null || live.blankAt === null) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

// Runs in the page once its picture is taken: the window and page widths, the named boxes, and the distinct computed colours
// of the visible elements under the colours selector. Self-contained (page.evaluate sends its source). A colour is also read
// back as sRGB [r, g, b, a] through a 1x1 canvas, so a value written as color(srgb ...), color-mix() or oklab() is comparable.
function readMeasures({ boxes, colours, most, textLimit, windowWidth }) {
  const shown = element => {
    const box = element.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return false;
    for (let parent = element; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) return false;
    }
    return true;
  };
  const px = value => Number.parseFloat(value) || 0;
  const round = value => Math.round(value * 10) / 10;
  const boxOf = element => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const leftEdge = px(style.borderLeftWidth) + px(style.paddingLeft);
    const rightEdge = px(style.borderRightWidth) + px(style.paddingRight);
    return { left: round(box.left), width: round(box.width), content_left: round(box.left + leftEdge), content_width: round(box.width - leftEdge - rightEdge) };
  };
  // The window is the width the view was opened at: a phone widens its layout viewport to fit a page wider than itself, so
  // window.innerWidth would hide exactly the sideways scroll being measured.
  const answer = { window_width: windowWidth, page_width: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0), boxes: {} };
  for (const { name, css } of boxes) {
    try {
      answer.boxes[name] = [...document.querySelectorAll(css)].filter(shown).slice(0, most).map(boxOf);
    } catch (error) {
      answer.boxes[name] = { error: String(error.message).split('\n')[0].slice(0, 300) };
    }
  }
  if (!colours) return answer;
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const pen = canvas.getContext('2d', { willReadFrequently: true });
  const srgbOf = value => {
    pen.clearRect(0, 0, 1, 1);
    pen.fillStyle = 'rgba(0, 0, 0, 0)';
    pen.fillStyle = value;
    pen.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = pen.getImageData(0, 0, 1, 1).data;
    return [r, g, b, Math.round((a / 255) * 1000) / 1000];
  };
  const whereOf = element => {
    const classes = typeof element.className === 'string' ? element.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
    return [element.tagName.toLowerCase(), ...classes].join('.');
  };
  const ownText = element => [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join(' ').replace(/\s+/g, ' ').trim();
  const seen = new Map();
  const note = (property, value, element, text) => {
    const key = `${property}|${value}`;
    const known = seen.get(key);
    if (known) { known.count += 1; return; }
    seen.set(key, { property, value, srgb: srgbOf(value), count: 1, where: whereOf(element), text: text.slice(0, textLimit) });
  };
  let roots;
  try { roots = [...document.querySelectorAll(colours)]; } catch (error) { return { ...answer, colours: { error: String(error.message).split('\n')[0].slice(0, 300) } }; }
  const elements = new Set();
  for (const root of roots) { elements.add(root); root.querySelectorAll('*').forEach(element => elements.add(element)); }
  for (const element of elements) {
    if (!shown(element)) continue;
    const style = getComputedStyle(element);
    const text = ownText(element);
    if (text) note('color', style.color, element, text);
    const ground = style.backgroundColor;
    if (srgbOf(ground)[3] > 0) note('background-color', ground, element, text);
    for (const side of ['top', 'right', 'bottom', 'left']) {
      const drawn = px(style.getPropertyValue(`border-${side}-width`)) > 0 && !['none', 'hidden'].includes(style.getPropertyValue(`border-${side}-style`));
      if (drawn) note('border-color', style.getPropertyValue(`border-${side}-color`), element, text);
    }
  }
  return { ...answer, colours: [...seen.values()].sort((a, b) => b.count - a.count) };
}

// The phone's processor and network, as the page's own session asks for them (the emulation is per page).
async function applyThrottle(cdp, throttle) {
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: throttle.latency_ms,
    downloadThroughput: (throttle.download_kbps * 1024) / 8,
    uploadThroughput: (throttle.upload_kbps * 1024) / 8,
  });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle.cpu_rate });
}

function listen(page, errors, failed) {
  page.on('console', message => { if (message.type() === 'error') errors.push(clip(message.text())); });
  page.on('pageerror', error => errors.push(clip(error.message)));
  page.on('requestfailed', request => failed.push(clip(`${request.method()} ${addressOf(request.url())} ${request.failure()?.errorText ?? 'failed'}`)));
  page.on('response', response => {
    const request = response.request();
    // A refusal that says when to ask again (429, 503) carries its Retry-After, so a limit's wait can be read from the answer.
    const after = response.headers()['retry-after'];
    if (response.status() >= 400 && !request.isNavigationRequest()) failed.push(clip(`${request.method()} ${addressOf(response.url())} ${response.status()}${after ? ` retry-after ${after}` : ''}`));
  });
}

const waitForUsable = page => page.waitForFunction(() => window.__live?.usableAt != null, null, { timeout: LIVE.usable_within_ms, polling: 'raf' }).then(() => true, () => false);

// The page a person ends on: a page may send its whole document through other addresses (a sign-in hop: /record, then
// /api/auth/oauth2/authorize, /workspace/callback, /record again), and each is a new document whose measures start over. The
// page is settled when its current document is usable and no new main document has come for settle_ms, or when
// usable_within_ms is spent. Answers the longest task seen in any of the documents.
async function settle(page, documents) {
  const deadline = Date.now() + LIVE.usable_within_ms;
  let longest = 0;
  for (;;) {
    const seen = documents.length;
    await waitForUsable(page);
    await new Promise(done => setTimeout(done, LIVE.settle_ms));
    longest = Math.max(longest, (await page.evaluate(() => window.__live?.longest ?? 0).catch(() => 0)) ?? 0);
    if (documents.length === seen || Date.now() >= deadline) return longest;
  }
}

// A time the page measured (milliseconds on its own document's clock) as milliseconds since the run asked for the page.
const sinceBegan = (live, value, began) => (live && typeof value === 'number' ? live.origin + value - began : null);

// A picture kept in the person's Files under its name, or else returned inline when it is small enough; the identity is the
// BLAKE3 of the exact bytes, the same whether or not the picture was kept.
// The day a picture is taken, on this computer's clock and in its time zone.
export const dayOf = (when = new Date()) => `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}`;

// The Files name a picture is kept under: /{day}/{file name}, or the file name with - and the identity's first 8 hex before its
// ending when that day's name already holds other bytes. A file name given with folders keeps only its last part.
export async function pictureName(host, fileName, picture, day = dayOf()) {
  const file = String(fileName).split('/').pop();
  const plain = `/${day}/${file}`;
  let held = null;
  try { held = await host.files('find_file', { name_or_identity: plain }); } catch { held = null; }
  if (!held) return { name: plain, held: false };
  if (JSON.stringify(held).includes(picture)) return { name: plain, held: true };
  const dot = file.lastIndexOf('.');
  const hex = picture.slice(3, 11);
  return { name: `/${day}/${dot > 0 ? `${file.slice(0, dot)}-${hex}${file.slice(dot)}` : `${file}-${hex}`}`, held: false };
}

export async function keepPicture(host, fileName, bytes, day = dayOf()) {
  const picture = makeHashCodeHexFromBytes(bytes);
  try {
    const { name, held } = await pictureName(host, fileName, picture, day);
    if (!held) await writeWholeFile(host, name, bytes, { mediaType: 'image/png' });
    return { picture, picture_kept: true, picture_name: name };
  } catch (error) {
    const reason = clip(error?.code ?? error?.message ?? 'keep_failed');
    if (bytes.length <= LIVE.inline_png_bytes) return { picture, picture_kept: false, reason, png_base64: bytes.toString('base64') };
    return { picture, picture_kept: false, reason };
  }
}

// The page's DOM as one number, so a change of the screen is seen without keeping the markup.
const digestOf = page => page.evaluate(() => {
  const markup = document.body ? document.body.innerHTML : '';
  let hash = 0;
  for (let at = 0; at < markup.length; at += 1) hash = (hash * 31 + markup.charCodeAt(at)) | 0;
  return `${hash}:${markup.length}`;
}).catch(() => '');

async function expectationsMissed(page, expect, before) {
  const missed = [];
  if (expect.appears !== undefined && !(await page.locator(expect.appears).first().isVisible().catch(() => false))) missed.push(`${expect.appears} is not visible`);
  if (expect.text !== undefined && !(await page.evaluate(text => (document.body?.innerText ?? '').includes(text), expect.text).catch(() => false))) missed.push(`the text "${clip(expect.text)}" is not shown`);
  if (expect.url_changes && page.url() === before.url) missed.push('the address did not change');
  if (expect.changes && (await digestOf(page)) === before.digest) missed.push('the screen did not change');
  return missed;
}

// One tap: click, then poll what it expects until it holds or tap_within_ms is spent. A tap that moved the address is
// undone by opening the page again, so the next tap starts from the page.
async function runTap({ page, startUrl, reach, tap, index, name, run, keep }) {
  const before = { url: page.url(), digest: await digestOf(page) };
  const began = Date.now();
  let missed = [];
  try {
    await page.locator(tap.selector).first().click({ timeout: LIVE.tap_within_ms });
    do {
      missed = await expectationsMissed(page, tap.expect, before);
      if (missed.length === 0) break;
      await new Promise(done => setTimeout(done, POLL_MS));
    } while (Date.now() - began < LIVE.tap_within_ms);
  } catch (error) {
    missed = [`the tap on ${clip(tap.selector)} did not happen: ${firstLine(error)}`];
  }
  const elapsed = Date.now() - began;
  const worked = missed.length === 0;
  const bytes = await page.screenshot({ type: 'png', caret: 'hide' }).catch(() => null);
  const shot = bytes ? await keep(`${name}-tap-${index + 1}-${slugOf(tap.name, 'tap')}.png`, bytes) : { picture: null, picture_kept: false, reason: 'no_picture' };
  if (page.url() !== before.url) {
    await page.goto(startUrl, { waitUntil: 'commit', timeout: LIVE.navigation_within_ms }).catch(() => {});
    await waitForUsable(page);
    await reachSteps(page, reach).catch(() => {});
  }
  return { name: tap.name, worked, ms: worked ? elapsed : null, detail: worked ? 'did what it expects' : missed.join('; '), ...shot };
}

// The reach steps in order. A tap clicks; a wait needs its selector visible. Answers the time from each tap to the step's end,
// and the time the last tap was made (the screen's own clock starts there).
async function reachSteps(page, reach) {
  const steps = [];
  let lastTapAt = null;
  for (const step of reach) {
    const began = Date.now();
    if (step.tap) {
      await page.locator(step.tap).first().click({ timeout: LIVE.tap_within_ms });
      lastTapAt = began;
      steps.push({ tap: clip(step.tap), ms: Date.now() - began });
    } else {
      await page.locator(step.wait).first().waitFor({ state: 'visible', timeout: LIVE.navigation_within_ms });
      steps.push({ wait: clip(step.wait), ms: Date.now() - began });
    }
  }
  return { steps, lastTapAt };
}

// The screen after its reach steps is usable when its ready selector is visible with something drawn in it and the main
// thread has been idle for usable_idle_ms; measured from the last reach tap (the screen's own time, not the page's load).
async function usableAfter(page, since) {
  const deadline = Date.now() + LIVE.usable_within_ms;
  while (Date.now() < deadline) {
    const usable = await page.evaluate(idle => {
      const live = window.__live;
      return live?.hasDrawnReady() && performance.now() - live.lastLongEnd >= idle;
    }, LIVE.usable_idle_ms).catch(() => false);
    if (usable) return Date.now() - since;
    await new Promise(done => setTimeout(done, POLL_MS));
  }
  return null;
}

// One side of a view: a cold load in its own context, its reach steps, measured, pictured and (on the new side) tapped.
async function measureSide({ browser, url, view, signIn, ready, reach = [], name, run, keep, capture, taps = [], finds = [], measures = null }) {
  const context = await browser.newContext({ viewport: view.viewport, isMobile: !!view.mobile, hasTouch: !!view.mobile, deviceScaleFactor: 1 });
  const errors = [];
  const failed = [];
  try {
    if (signIn?.cookies) await context.addCookies(signIn.cookies.map(cookie => ({ domain: new URL(url).hostname, path: '/', ...cookie })));
    const page = await context.newPage();
    if (view.throttle) await applyThrottle(await context.newCDPSession(page), view.throttle);
    await page.addInitScript(measureInit, { idleMs: LIVE.usable_idle_ms, ready });
    listen(page, errors, failed);
    const documents = [];
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) documents.push(addressOf(frame.url())); });
    const began = Date.now();
    let longest = 0;
    let status = null;
    let error = null;
    let reached = { steps: [], lastTapAt: null };
    let usable = null;
    try {
      status = (await page.goto(url, { waitUntil: 'commit', timeout: LIVE.navigation_within_ms }))?.status() ?? null;
      longest = await settle(page, documents);
      // A screen that shows its content after its page is usable is read until it shows (or the wait is spent).
      await page.waitForFunction(() => window.__live?.blankAt != null, null, { timeout: LIVE.usable_within_ms, polling: 'raf' }).catch(() => {});
    } catch (caught) {
      error = firstLine(caught);
    }
    const loaded = await page.evaluate(() => window.__live ?? null).catch(() => null);
    if (!error && reach.length > 0) {
      try {
        reached = await reachSteps(page, reach);
        usable = await usableAfter(page, reached.lastTapAt ?? Date.now());
      } catch (caught) {
        error = `reach failed: ${firstLine(caught)}`;
      }
    }
    const captureId = randomUUID();
    const documentsBefore = documents.length;
    const before = await page.evaluate(({ finds, id }) => window.__live?.beginCapture(finds, id) ?? null,
      { finds: error ? [] : finds, id: captureId }).catch(() => null);
    const bytes = await capture(page).catch(() => null);
    const after = await page.evaluate(() => window.__live?.endCapture() ?? null).catch(() => null);
    const captureChanged = !before || !after || before.captureId !== after.captureId || after.changed
      || documents.length !== documentsBefore || before.readyNow !== after.readyNow || JSON.stringify(before.finds) !== JSON.stringify(after.finds);
    const live = after ?? before;
    const found = finds.length > 0 && !error ? (captureChanged
      ? finds.map(find => ({ ...find, found: null, rendered: null, error: 'capture_changed' })) : after.finds) : null;
    const shot = bytes ? await keep(`${name}.png`, bytes) : { picture: null, picture_kept: false, reason: 'no_picture' };
    const measured = measures && !error
      ? await page.evaluate(readMeasures, { ...measures, most: LIST_LIMIT, textLimit: 80, windowWidth: view.viewport.width }).catch(caught => ({ error: firstLine(caught) }))
      : null;
    const side = {
      status,
      // Every time is from the moment the page was asked for, to the document the person ends on.
      first_paint_ms: ms(sinceBegan(loaded, loaded?.firstPaint, began)),
      first_contentful_paint_ms: ms(sinceBegan(loaded, loaded?.firstContentful, began)),
      load_usable_ms: ms(sinceBegan(loaded, loaded?.usableAt, began)),
      // With reach steps, time from the last tap; without, time from the load. An earlier ready frame does not count
      // if the marked content has since disappeared from the screen being pictured.
      usable_ms: captureChanged || (ready && live?.readyNow !== true) ? null : reach.length > 0 ? ms(usable) : ms(sinceBegan(live, live?.usableAt, began)),
      ...(captureChanged ? { capture_changed: true } : {}),
      ...(documents.length > 1 ? { documents: documents.slice(0, LIST_LIMIT) } : {}),
      // A signed-in view that ends on a sign-in path measured the sign-in page, not the screen asked for.
      ...(signIn && LIVE.sign_in_paths.includes(new URL(page.url()).pathname) ? { signed_out: true } : {}),
      ...(reach.length > 0 ? { reach: reached.steps } : {}),
      ...(found ? { finds: found } : {}),
      ...(measured ? { measures: measured } : {}),
      // A screen that never showed anything is blank for the whole wait.
      blank_ms: ms(sinceBegan(live, live?.blankAt, began) ?? Date.now() - began),
      longest_task_ms: ms(Math.max(longest, live?.longest ?? 0)),
      console_errors: errors.slice(0, LIST_LIMIT),
      console_error_count: errors.length,
      failed_requests: failed.slice(0, LIST_LIMIT),
      failed_request_count: failed.length,
      ...shot,
      ...(error ? { error } : {}),
    };
    const tapped = [];
    if (!error) {
      for (const [index, tap] of taps.entries()) tapped.push(await runTap({ page, startUrl: url, reach, tap, index, name, run, keep }));
    }
    return { side, taps: tapped };
  } finally {
    await context.close().catch(() => {});
  }
}

// keep_as: { owner, kind } of the things rows the pictures are kept as; both are lower-case words (a database owner and a kind).
function keepAsOf(keepAs) {
  if (keepAs === undefined) return null;
  const word = /^[a-z][a-z0-9_]*$/;
  if (!keepAs || !word.test(keepAs.owner ?? '') || !word.test(keepAs.kind ?? '')) throw refuse('keep_as is { owner, kind }, each lower-case words.');
  return { owner: keepAs.owner, kind: keepAs.kind };
}

// One row a kept picture for workflow:keep-many-things: the run is the group, never part of the name. The file name the run gave
// the picture (<page>-<view>-<side>[-tap-N-<tap>].png) is kept as a fact.
export function thingsOf(shots, run, { owner, kind }) {
  const seen = new Set();
  return shots.filter(shot => !seen.has(shot.picture) && seen.add(shot.picture)).map(shot => {
    const words = shot.file.replace(/\.png$/, '');
    return {
      owner, kind, id: `thing:${owner}:${kind}:${shot.picture.slice(3, 35)}`, title: shot.file, identity: shot.picture, name: shot.picture_name,
      facts: { group: run, check_run: run, file_name: shot.file, taken_on: shot.picture_name?.split('/')[1] ?? null, ...(words.includes('-tap-') ? { tap: words.split('-tap-')[1] } : {}) },
      state: 'working', made_by: 'tool:check-live-screens',
    };
  });
}

/** The signed-in row's entry: every page signs in, so a page left without sign_in is refused rather than measured signed out. */
export async function checkLiveScreensSignedIn(input = {}, host, deps) {
  const unsigned = (Array.isArray(input?.pages) ? input.pages : []).filter(page => page?.sign_in === undefined).map(page => page?.id);
  if (unsigned.length > 0) {
    throw refuse(`Every page of the signed-in check signs in: add "sign_in": { "kind": "held-session" } to ${unsigned.join(', ')}, or measure it signed out with tool:check-live-screens.`);
  }
  return checkLiveScreens(input, host, deps);
}

/** Every page at every view on a real browser, measured and pictured; see the header for the shapes. */
export async function checkLiveScreens(input = {}, host, { keep: keepOne = (name, bytes) => keepPicture(host, name, bytes), readHeld = readHeldSessions, capture = page => page.screenshot({ type: 'png', caret: 'hide' }) } = {}) {
  const plan = planOf(input);
  const keepAs = keepAsOf(input?.keep_as);
  const started = Date.now();
  const run = randomUUID().slice(0, 8);
  // Every kept picture, with the file name it was taken as, so the answer can list one things row each.
  const shots = [];
  const keep = async (fileName, bytes) => {
    const shot = await keepOne(fileName, bytes);
    if (shot?.picture_kept && shot.picture) shots.push({ file: fileName, ...shot });
    return shot;
  };
  // The held session is read once, before a browser starts, and each signed-in address takes its own origin's cookies; an origin
  // the session does not hold refuses the run here rather than measuring a signed-out screen as if it were signed in.
  const signing = plan.pages.filter(page => page.signIn);
  const held = signing.length > 0 ? await readHeld() : null;
  const signIns = new Map(signing.flatMap(page => [page.url, page.oldUrl].filter(Boolean)).map(url => [url, { cookies: sessionFor(held, url) }]));
  const browser = await launchChromium({ headless: true, executablePath: onThisPath('chrome-headless-shell') });
  try {
    const pages = [];
    // Signed-in loads start at least signed_in_gap_ms apart (see live-screens.json); keyless loads are not spaced.
    let lastSignedIn = 0;
    const spaced = async signIn => {
      if (!signIn) return;
      const wait = lastSignedIn + LIVE.signed_in_gap_ms - Date.now();
      if (wait > 0) await new Promise(done => setTimeout(done, wait));
      lastSignedIn = Date.now();
    };
    for (const page of plan.pages) {
      const views = [];
      for (const view of plan.views) {
        if (plan.until !== null && Date.now() >= plan.until) {
          views.push({ view: view.id, skipped: 'until' });
          continue;
        }
        const name = `${page.slug}-${view.id}`;
        const answer = { view: view.id };
        const shared = { browser, view, ready: page.ready, run, keep, capture };
        await spaced(page.signIn);
        const current = await measureSide({ ...shared, url: page.url, signIn: page.signIn && signIns.get(page.url), reach: page.reach, name: `${name}-new`, taps: page.taps, finds: page.finds, measures: page.measures });
        answer.new = current.side;
        if (page.taps.length > 0) answer.taps = current.taps;
        if (page.oldUrl) {
          await spaced(page.signIn);
          answer.old = (await measureSide({ ...shared, url: page.oldUrl, signIn: page.signIn && signIns.get(page.oldUrl), reach: page.reach, name: `${name}-old` })).side;
        }
        views.push(answer);
      }
      pages.push({ id: page.id, views });
    }
    const answer = { run, seconds: Math.round((Date.now() - started) / 100) / 10, pages };
    if (keepAs) answer.things = thingsOf(shots, run, keepAs);
    return answer;
  } finally {
    await browser.close().catch(() => {});
  }
}
