import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import vm from 'node:vm';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { PIECES_SQL, VERSION_CHOICES_SQL, VERSION_SQL, startPlayer } from '../do-work/play-an-edit.mjs';
import { prepared } from './prepared.mjs';

const html = readFileSync(new URL('../do-work/player.html', import.meta.url), 'utf8');
const script = html.split('<script type="module">')[1].split('</script>')[0]
  .replace(/^if \(named\.piece[^\n]*$/m, '');
const identity = letter => '1f:' + letter.repeat(64);
const settle = () => new Promise(setImmediate);
const acknowledgment = body => ({ ok: true, json: async () => ({ id: 'review:' + body.client_id, kept_at: '2026-12-12T22:00:00Z' }) });

// Mount full() itself. The fixture supplies DOM/media events and network replies, not the page's exit, load, comment,
// or retry decisions. Timers are advanced explicitly so a stalled video is tested without a real thirty-second wait.
class Control {
  handlers = new Map(); attributes = new Map(); dataset = {}; style = {}; children = []; value = '';
  hidden = true; disabled = false; open = false; tagName = 'DIV'; clientWidth = 900; offsetHeight = 44;
  classList = { toggle() {} };
  addEventListener(name, handler, options = {}) {
    this.handlers.set(name, [...(this.handlers.get(name) ?? []), { handler, once: options.once }]);
  }
  removeEventListener(name, handler) {
    this.handlers.set(name, (this.handlers.get(name) ?? []).filter(one => one.handler !== handler));
  }
  async fire(name, fields = {}) {
    const event = { type: name, target: this, button: 0, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; }, ...fields };
    for (const one of [...(this.handlers.get(name) ?? [])]) {
      if (one.once) this.removeEventListener(name, one.handler);
      await one.handler(event);
    }
    return event;
  }
  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name); }
  append(...children) { this.children.push(...children); }
  prepend(...children) { this.children.unshift(...children); }
  replaceChildren(...children) {
    this.children = children;
    if (this.tagName === 'SELECT') this.value = children.find(item => item.selected)?.value ?? children[0]?.value ?? '';
  }
  querySelector(selector) { return this.parts?.[selector]; }
  cloneNode() { return this; }
  focus() { this.focused = true; }
  showModal() { this.open = true; }
  close() { this.open = false; void this.fire('close'); }
}
class Media extends Control {
  currentTime = 0; duration = 60; paused = true; readyState = 0; videoWidth = 1920; videoHeight = 1080;
  error = null; loads = 0; source = ''; sources = [];
  constructor(readyState) { super(); this.initialReadyState = readyState; }
  get src() { return this.source; }
  set src(value) { this.source = value; this.sources.push(value); this.readyState = this.initialReadyState; }
  load() { this.loads++; this.readyState = 0; this.error = null; }
  pause() { this.paused = true; }
  play() { this.paused = false; return Promise.resolve(); }
  async metadata() { this.readyState = 1; this.error = null; await this.fire('loadedmetadata'); }
}

// A preview plays through a MediaSource. The page's own versionPlayer runs; the browser's source, its buffers and the fragment
// bytes (an avcC box naming H.264 High at level 3.0) are the synthetic parts. Events come on the microtask queue, because the
// page's timers are the fixture's explicit ones.
class SourceBuffer extends Control {
  mode = 'sequence'; timestampOffset = 0;
  appendBuffer() { queueMicrotask(() => this.fire('updateend')); }
}
class Source extends Control {
  readyState = 'open';
  constructor() { super(); queueMicrotask(() => this.fire('sourceopen')); }
  addSourceBuffer() { return new SourceBuffer(); }
  endOfStream() { this.readyState = 'ended'; }
}
const fragment = { ok: true, headers: new Headers({ 'x-piece-frame': '0' }),
  arrayBuffer: async () => new Uint8Array([0, 0, 0, 0, 0x61, 0x76, 0x63, 0x43, 1, 0x64, 0x00, 0x1e, 0, 0, 0, 0]).buffer };

async function page({ final = false, readyState = 1, feedback = true, post = acknowledgment,
  screen = 'full', search = '?piece=forehand', homeRead = null, planRead = null, versionsRead = null, origin = null } = {}) {
  const controls = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, new Control()]));
  controls.refs.tagName = controls.versions.tagName = 'SELECT';
  const form = new Control(), send = new Control(), top = new Control(), bar = new Control();
  controls.say.parts = { form }; form.parts = { 'button[type="submit"]': send };
  controls.full.parts = { '.top': top, '.bar': bar };
  const exportAction = new Control(); exportAction.parts = { button: new Control(), a: new Control() };
  controls.export.content = { firstElementChild: exportAction };
  controls.tile.content = { firstElementChild: { cloneNode() {
    const tile = new Control(); tile.parts = { '.tile': new Control(), video: new Media(1) }; return tile;
  } } };
  // The old page lacks this id. Keep the actual header anchor available to exercise its missing listener in the baseline.
  const homeId = /<a\b[^>]*\bid="([^"]+)"[^>]*aria-label="All videos"/.exec(html)?.[1];
  const home = homeId ? controls[homeId] : new Control(); home.tagName = 'A';
  const root = new Control(), timers = new Map(), media = [], reads = [], posts = [], events = [];
  let timerId = 0, uuid = 0, homeCount = 0, planCount = 0;
  const h = { ...controls, homeScreen: controls.home, home, root, form, send, media, reads, posts, timers, events };
  const pieces = [{ piece: 'forehand', name: 'Forehand', head: identity('a'), stage: final ? 'done' : 'working',
    ...(final ? { final: identity('f') } : {}) }];
  const plan = { piece: 'project_folder:forehand', head: identity('a'), width: 1920, height: 1080, overlays: [], images: [],
    sound: true, pieces: [{ id: 'one', key: 'one-key', start: 0, seconds: 60 }] };
  const context = {
    document: { getElementById: id => controls[id], createElement: tag => {
      const element = tag === 'video' ? new Media(readyState) : new Control();
      element.tagName = tag.toUpperCase(); if (tag === 'video') media.push(element); return element;
    } },
    location: { search: screen === 'home' ? '' : search, href: screen === 'home' ? './' : search }, URLSearchParams,
    window: { MediaSource: Source }, URL: { createObjectURL: () => 'blob:version' }, AbortController,
    innerHeight: 900, crypto: { randomUUID: () => 'comment-' + (++uuid) },
    addEventListener: root.addEventListener.bind(root),
    EventSource: class extends Control { constructor() { super(); events.push(this); } },
    IntersectionObserver: class { observe() {} unobserve() {} },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    setTimeout: (callback, delay) => { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
    clearTimeout: id => timers.delete(id),
    fetch: async (url, options) => {
      reads.push(url);
      if (/^(piece|sound)\.mp4\?/.test(url)) return fragment;
      if (origin) return fetch(new URL(url, origin), options);
      if (url === 'home.json') return homeRead ? homeRead(++homeCount, pieces) : { ok: true, json: async () => ({ pieces }) };
      if (url.startsWith('plan.json?')) return planRead ? planRead(++planCount, plan) : { ok: true, json: async () => plan };
      if (url.startsWith('versions.json?')) return versionsRead ? versionsRead() : { ok: true, json: async () => ({ refs: [], versions: [] }) };
      if (url === 'feedback.json') return { ok: true, json: async () => ({ on: feedback }) };
      if (url === 'feedback') { const body = JSON.parse(options.body); posts.push(options.body); return post(body, posts.length); }
      if (url.startsWith('progress.json?')) return { ok: true, json: async () => ({ feedback: [] }) };
      throw new Error('Unexpected read: ' + url);
    },
  };
  vm.runInNewContext(script, context, { filename: 'actual-full-player-module.js' });
  h.context = context; h.ready = screen === 'home' ? context.home() : context.full();
  h.ready.catch(error => { h.failure = error; });
  await settle();
  h.key = (key, target = new Control()) => root.fire('keydown', { key, target });
  h.tick = async () => {
    const entry = timers.entries().next().value;
    assert.ok(entry, 'a metadata deadline is armed');
    const [id, timer] = entry; timers.delete(id); timer.callback(); await settle(); return timer.delay;
  };
  return h;
}

// The whole page uses the real HTTP ref resolver. Only the database, Files and render adapters are synthetic;
// no function is copied out of the server and no media program or production connection is opened.
async function withVersionServer({ ref = 'main', final = false }, work) {
  const folder = mkdtempSync(join(tmpdir(), 'player-page-ref-'));
  const edit = JSON.stringify({ encode: { width: 1080, height: 1920, fps: '30/1' },
    spine: { segments: [{ id: 'one', kind: 'clip', source: 'fixture.mp4', in: 0, out: 1, frames: 30 }] } });
  const refs = [{ ref: 'main', head: identity('a') }, { ref: 'try/one', head: identity('b') }];
  const asked = [];
  let player;
  try {
    player = await startPlayer({ database: 'fixture', piece: 'forehand', ref,
      cache: join(folder, 'forehand', 'preview-cache') }, {
      readHead: ({ piece, ref: selected }) => {
        const head = refs.find(row => row.ref === selected)?.head ?? selected;
        assert.ok([identity('a'), identity('b'), identity('c')].includes(head));
        asked.push(selected);
        return { thing: 'project_folder:' + piece, ref: selected, head, generation: 1,
          parent: null, parentEditIdentity: null, files: {}, editIdentity: makeHashCodeHexFromBytes(Buffer.from(edit)) };
      },
      readSmall: () => Buffer.from(edit),
      startStream: async () => ({ address: id => id, stop() {} }),
      preparePreview: async args => ({ ...await prepared(async ({ cache }) => {
        const out = join(cache, 'fixture.mp4');
        writeFileSync(out, 'fixture');
        return { out, segments: 1, segments_reused: 1, rendered: [], flat_reused: true, bytes: 7, mbps: 0.1 };
      })(args), seconds: 1, pieces: [{ id: 'one', key: 'one-key', start: 0, seconds: 1 }] }),
      ask: async (database, sql, params) => {
        assert.equal(database, 'fixture');
        if (sql === PIECES_SQL) return [{ piece: 'forehand', title: 'Forehand', head: identity('a'),
          generation: 1, made_at: '2026-12-12T12:00:00Z', final: final ? identity('f') : null }];
        if (sql.startsWith('select h.ref, h.head')) { assert.deepEqual(params, ['project_folder:forehand']); return refs; }
        if (sql === VERSION_CHOICES_SQL || sql === VERSION_SQL) {
          assert.equal(params[0], 'project_folder:forehand');
          return [{ id: params[1], generation: 1, note: {}, made_at: '2026-12-12T12:00:00Z',
            final: final && params[1] === identity('a') ? identity('f') : null }];
        }
        return [];
      },
      listen: () => ({ stop() {} }),
    });
    await work(player, asked);
  } finally {
    if (player) { player.server.closeAllConnections(); await new Promise(resolve => player.server.close(resolve)); }
    rmSync(folder, { recursive: true, force: true });
  }
}

for (const { name, ref, selected, head, line } of [
  { name: 'server default try/one when the URL has no ref', ref: 'try/one', head: identity('b'), line: 'try/one' },
  { name: 'server default main when the URL has no ref', ref: 'main', head: identity('a'), line: 'main' },
  { name: 'explicit main over a try/one server default', ref: 'try/one', selected: 'main', head: identity('a'), line: 'main' },
  { name: 'explicit try/one over a main server default', ref: 'main', selected: 'try/one', head: identity('b'), line: 'try/one' },
  { name: 'an explicit immutable version over a try/one server default', ref: 'try/one', selected: identity('c'), head: identity('c'), line: '' },
]) {
  test(`the full page selects ${name}`, async () => withVersionServer({ ref }, async player => {
    const search = '?piece=forehand' + (selected ? '&ref=' + encodeURIComponent(selected) : '');
    const h = await page({ search, origin: player.url }); await h.ready;
    assert.equal(h.context.window.__player.plan.ref, selected ?? ref);
    assert.equal(h.context.window.__player.plan.head, head);
    await h['choose-version'].fire('click');
    const deadline = Date.now() + 5000;
    while (h.refs.disabled && Date.now() < deadline) await delay(10);
    assert.equal(h.refs.disabled, false, 'the actual HTTP version choices finished loading');
    assert.equal(h.refs.value, line, 'the selected line matches the displayed plan');
    assert.equal(h.versions.value, head, 'the selected saved version matches the displayed picture');
    assert.equal(h.reads.find(url => url.startsWith('versions.json?')), 'versions.json' + search);
    if (!line) assert.equal(h.refs.children[0].textContent, 'One saved version');
  }));
}

test('the full page keeps the main fallback when a saved final has no plan ref', async () =>
  withVersionServer({ final: true }, async (player, asked) => {
    const initialReads = [...asked];
    const h = await page({ origin: player.url }); await h.ready;
    assert.equal(h.context.window.__player.plan.ref, undefined);
    assert.equal(h.context.window.__player.plan.head, identity('a'));
    assert.equal(h.media[0].src, `final.mp4?piece=forehand&final=${encodeURIComponent(identity('f'))}`);
    await h['choose-version'].fire('click');
    const deadline = Date.now() + 5000;
    while (h.refs.disabled && Date.now() < deadline) await delay(10);
    assert.equal(h.refs.disabled, false);
    assert.equal(h.refs.value, 'main'); assert.equal(h.versions.value, identity('a'));
    assert.equal(h.reads.some(url => /^(plan|preview)\./.test(url)), false);
    assert.deepEqual(asked, initialReads, 'opening the saved final and its choices never loads another preview head');
  }));

for (const exit of ['home', 'escape']) {
  test(`${exit} keeps a closed unsent draft on its original target`, async () => {
    const h = await page(); await h.ready;
    await h.comment.fire('click'); h.words.value = 'keep this draft'; h.say.close();
    const event = exit === 'home' ? await h.home.fire('click') : await h.key('Escape');
    assert.equal(event.defaultPrevented, true, `${exit} must not discard the draft`);
    assert.equal(h.context.location.href, '?piece=forehand');
    assert.equal(h.say.open, true);
    assert.equal(h.words.value, 'keep this draft');
    h.media[0].currentTime = 20;
    await h.form.fire('submit');
    assert.equal(JSON.parse(h.posts[0]).seconds, 0, 'leaving cannot retarget the draft to a later moment');
    assert.equal(JSON.parse(h.posts[0]).version, identity('a'));
  });
}

test('a lost acknowledgment blocks both exits and the opened retry sends exactly the original bytes', async () => {
  const h = await page({ post: (body, count) => { if (count === 1) throw new Error('reply lost after storage'); return acknowledgment(body); } });
  await h.ready;
  await h.comment.fire('click'); h.words.value = 'same uncertain comment'; await h.form.fire('submit');
  assert.equal(h.comment.dataset.state, 'failed');
  for (const exit of ['home', 'escape']) {
    h.say.close();
    const event = exit === 'home' ? await h.home.fire('click') : await h.key('Escape');
    assert.equal(event.defaultPrevented, true);
    assert.equal(h.context.location.href, '?piece=forehand');
    assert.equal(h.say.open, true); assert.equal(h.words.readOnly, true);
  }
  await h.form.fire('submit');
  assert.equal(h.posts[0], h.posts[1]); assert.equal(h.comment.dataset.state, 'kept');
  assert.equal((await h.home.fire('click')).defaultPrevented, false, 'the confirmed comment no longer blocks the home link');
  await h.key('Escape'); assert.equal(h.context.location.href, './');
});

test('an in-flight comment blocks exits without starting a second send', async () => {
  let reply;
  const h = await page({ post: body => new Promise(resolve => { reply = () => resolve(acknowledgment(body)); }) });
  await h.ready;
  await h.comment.fire('click'); h.words.value = 'wait for this send';
  const sending = h.form.fire('submit'); await settle();
  assert.equal((await h.home.fire('click')).defaultPrevented, true);
  await h.key('Escape'); assert.equal(h.context.location.href, '?piece=forehand');
  assert.equal(h.posts.length, 1);
  reply(); await sending;
  await h.key('Escape'); assert.equal(h.context.location.href, './');
});

test('native dialog Escape, edited fields, modified links, and a page without feedback retain their behavior', async () => {
  const h = await page(); await h.ready;
  await h.comment.fire('click'); h.words.value = 'still here';
  assert.equal((await h.key('Escape')).defaultPrevented, false, 'the browser owns closing the open dialog');
  assert.equal(h.context.location.href, '?piece=forehand');
  h.say.close(); h.words.tagName = 'TEXTAREA';
  assert.equal((await h.key('Escape', h.words)).defaultPrevented, false);
  assert.equal((await h.home.fire('click', { ctrlKey: true })).defaultPrevented, false, 'opening another tab leaves this draft in place');
  assert.equal(h.say.open, false);
  h.words.value = ''; assert.equal((await h.home.fire('click')).defaultPrevented, false);
  const off = await page({ feedback: false }); await off.ready;
  assert.equal((await off.home.fire('click')).defaultPrevented, false);
  await off.key('Escape'); assert.equal(off.context.location.href, './');
});

test('a failed final metadata load exposes retry and keeps the exact final without requesting a preview', async () => {
  const h = await page({ final: true, readyState: 0 }), main = h.media[0];
  const source = `final.mp4?piece=forehand&final=${encodeURIComponent(identity('f'))}`;
  assert.equal(main.src, source);
  main.error = { message: 'media response interrupted' }; await main.fire('error'); await settle();
  assert.equal(h['retry-player'].hidden, false);
  assert.equal(h['retry-player'].focused, true);
  assert.equal(h.timers.size, 0, 'failure removes its deadline');
  assert.equal(main.loads, 0, 'a failure never retries on its own');
  await h['retry-player'].fire('click'); await settle();
  assert.equal(main.loads, 1); assert.equal(main.src, source);
  await main.metadata(); await h.ready;
  assert.equal(h.context.window.__player.plan.head, identity('a'));
  assert.equal(h['retry-player'].hidden, true);
  assert.equal(h.timers.size, 0);
  assert.deepEqual(main.sources, [source]);
  assert.equal(h.reads.some(url => /^(plan|preview)\./.test(url)), false);
});

test('a stalled final reaches a bounded retry, then a second error can be retried without accumulating listeners', async () => {
  const h = await page({ final: true, readyState: 0 }), main = h.media[0];
  assert.equal(await h.tick(), 30_000);
  assert.equal(h['retry-player'].hidden, false); assert.equal(main.loads, 0);
  await h['retry-player'].fire('click'); await settle();
  main.error = { message: 'still unavailable' }; await main.fire('error'); await settle();
  assert.equal(h['retry-player'].hidden, false);
  assert.equal((main.handlers.get('loadedmetadata') ?? []).length, 0);
  assert.equal((main.handlers.get('error') ?? []).length, 0);
  assert.equal(h.timers.size, 0);
  await h['retry-player'].fire('click'); await settle();
  assert.equal(main.loads, 2);
  await main.metadata(); await h.ready;
  assert.equal((main.handlers.get('loadedmetadata') ?? []).length, 0);
  assert.equal((main.handlers.get('error') ?? []).length, 0);
  assert.equal(h.timers.size, 0);
});

test('a final whose metadata is already available does not wait for a missed event or reload', async () => {
  const h = await page({ final: true });
  assert.ok(h.context.window.__player, 'already available metadata finishes mounting the real page');
  await h.ready;
  assert.equal(h.media[0].loads, 0); assert.equal(h.timers.size, 0);
});

test('metadata arriving after the deadline can finish on retry without another media request', async () => {
  const h = await page({ final: true, readyState: 0 }), main = h.media[0];
  await h.tick();
  await main.metadata(); await settle();
  assert.equal(h['retry-player'].hidden, false, 'the page keeps its explicit retry state until it is chosen');
  await h['retry-player'].fire('click'); await h.ready;
  assert.equal(main.loads, 0, 'metadata that arrived late does not cause a redundant load');
  assert.equal(h['retry-player'].hidden, true); assert.equal(h.timers.size, 0);
});

test('preview metadata uses the same explicit retry and never requests a newer head', async () => {
  const h = await page({ readyState: 0 }), main = h.media[0], source = main.src;
  assert.equal(source, 'blob:version');
  assert.deepEqual(h.reads.filter(url => /^(piece|sound)\.mp4\?/.test(url)).map(url => new URLSearchParams(url.split('?')[1]).get('head')),
    [identity('a'), identity('a')], 'the picture and the sound are of the head the plan named');
  main.error = { message: 'preview temporarily unavailable' }; await main.fire('error'); await settle();
  assert.equal(h['retry-player'].hidden, false);
  await h['retry-player'].fire('click'); await settle();
  assert.equal(main.src, source); assert.equal(main.loads, 1);
  await main.metadata(); await h.ready;
  assert.equal(h.reads.filter(url => url.startsWith('plan.json?')).length, 1);
  assert.equal(h.context.window.__player.plan.head, identity('a'));
});

for (const [name, failed] of [
  ['HTTP refusal', () => ({ ok: false, status: 503, json: async () => ({ error: 'temporarily unavailable' }) })],
  ['network rejection', () => { throw new Error('connection lost'); }],
  ['incomplete metadata', () => ({ ok: true, json: async () => ({ piece: 'project_folder:forehand', head: identity('a') }) })],
]) {
  test(`an initial plan ${name} can be retried on the exact piece and ref before any media request`, async () => {
    const search = `?piece=forehand&ref=${encodeURIComponent(identity('a'))}`;
    const h = await page({ search, planRead: (count, plan) => count === 1 ? failed() : { ok: true, json: async () => plan } });
    assert.equal(h['retry-player'].hidden, false);
    assert.equal(h['retry-player'].focused, true);
    assert.equal(h.media.length, 0, 'unknown plan metadata must not start a media request');
    assert.equal(h.failure, undefined, 'a read failure stays recoverable inside the mounted page');
    await h['retry-player'].fire('click'); await h.ready;
    assert.deepEqual(h.reads.filter(url => url.startsWith('plan.json?')), ['plan.json' + search, 'plan.json' + search]);
    assert.equal(h.context.window.__player.plan.head, identity('a'));
    assert.equal(h['retry-player'].hidden, true);
  });
}

// A refusal is final: the player's own words take the status line, no retry is offered and nothing more is read, whichever
// first read the player refuses (Dec 16 2026: a refused account saw "Video unavailable. Tap retry above." and a retry).
const NOT_SHARED_WORDS = 'This piece is not shared with you.';
const refusal = (body = { error: NOT_SHARED_WORDS }) => ({ ok: false, status: 403, json: async () => { if (!body) throw new SyntaxError('no body'); return body; } });
for (const [name, options, words] of [
  ['a refused plan', { planRead: () => refusal() }, NOT_SHARED_WORDS],
  ['a refused version list', { search: '?piece=forehand&ref=main', versionsRead: () => refusal() }, NOT_SHARED_WORDS],
  ['a refusal without words', { planRead: () => refusal(null) }, 'The video could not be read (403).'],
]) {
  test(`${name} shows the refusal words with no retry and reads nothing more`, async () => {
    const h = await page(options);
    assert.equal(h['media-status'].textContent, words);
    assert.equal(h['media-status'].hidden, false);
    assert.equal(h['retry-player'].hidden, true, 'retrying a refusal cannot change it');
    assert.equal(h.full.dataset.refused, '', 'the refused view hides its stages');
    assert.equal(h.failure, undefined);
    const after = h.reads.slice(h.reads.findIndex(url => /^(plan|versions)\.json\?/.test(url)) + 1);
    assert.deepEqual(after, [], 'nothing of the refused piece is read after the refusal');
    assert.equal(h.media.length, 0);
  });
}

test('an initial home-list failure exposes the existing retry control in the visible home view', async () => {
  const h = await page({ screen: 'home', homeRead: (count, pieces) => count === 1
    ? { ok: false, status: 503, json: async () => ({ error: 'unavailable' }) }
    : { ok: true, json: async () => ({ pieces }) } });
  assert.equal(h['retry-player'].hidden, false);
  assert.equal(h.homeScreen.children.includes(h['retry-player']), true, 'the retry control must be in the visible home view');
  assert.equal(h['retry-player'].focused, true);
  assert.equal(h.failure, undefined);
  assert.equal(h.stages.children.length, 0);
  await h['retry-player'].fire('click'); await h.ready;
  assert.equal(h.context.window.__home.tiles.length, 1);
  assert.equal(h.stages.children.length, 1);
  assert.equal(h['retry-player'].hidden, true);
  assert.equal(h.reads.filter(url => url === 'home.json').length, 2);
});

test('a failed home refresh keeps its visible tiles and overlapping events share one explicit retry', async () => {
  const h = await page({ screen: 'home', homeRead: (count, pieces) => {
    if (count === 2) throw new Error('refresh unavailable');
    return { ok: true, json: async () => ({ pieces: count === 1 ? pieces : [] }) };
  } });
  await h.ready;
  const shown = h.stages.children[0];
  const first = h.events[0].fire('pieces'); await settle();
  assert.equal(h['retry-player'].hidden, false);
  assert.equal(h.stages.children[0], shown, 'a failed read cannot replace the already shown tiles');
  const second = h.events[0].fire('pieces'); await settle();
  assert.equal(h.reads.filter(url => url === 'home.json').length, 2, 'overlapping events must not create another pending retry');
  await h['retry-player'].fire('click'); await Promise.all([first, second]);
  assert.equal(h.reads.filter(url => url === 'home.json').length, 3);
  assert.equal(h.stages.children.length, 0, 'the successful owner read is allowed to return an empty list');
  assert.equal(h['retry-player'].hidden, true);
});
