import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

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
  replaceChildren(...children) { this.children = children; }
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

async function page({ final = false, readyState = 1, feedback = true, post = acknowledgment,
  screen = 'full', search = '?piece=forehand', homeRead = null, planRead = null } = {}) {
  const controls = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, new Control()]));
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
  const plan = { piece: 'project_folder:forehand', head: identity('a'), width: 1920, height: 1080, overlays: [], images: [] };
  const context = {
    document: { getElementById: id => controls[id], createElement: tag => {
      const element = tag === 'video' ? new Media(readyState) : new Control();
      element.tagName = tag.toUpperCase(); if (tag === 'video') media.push(element); return element;
    } },
    location: { search: screen === 'home' ? '' : search, href: screen === 'home' ? './' : search }, URLSearchParams,
    window: {}, innerHeight: 900, crypto: { randomUUID: () => 'comment-' + (++uuid) },
    addEventListener: root.addEventListener.bind(root),
    EventSource: class extends Control { constructor() { super(); events.push(this); } },
    IntersectionObserver: class { observe() {} unobserve() {} },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    setTimeout: (callback, delay) => { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
    clearTimeout: id => timers.delete(id),
    fetch: async (url, options) => {
      reads.push(url);
      if (url === 'home.json') return homeRead ? homeRead(++homeCount, pieces) : { ok: true, json: async () => ({ pieces }) };
      if (url.startsWith('plan.json?')) return planRead ? planRead(++planCount, plan) : { ok: true, json: async () => plan };
      if (url.startsWith('versions.json?')) return { ok: true, json: async () => ({ refs: [], versions: [] }) };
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
  assert.match(source, new RegExp(encodeURIComponent(identity('a'))));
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
