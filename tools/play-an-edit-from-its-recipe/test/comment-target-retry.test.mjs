import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const html = readFileSync(new URL('../do-work/player.html', import.meta.url), 'utf8');
const script = html.split('<script type="module">')[1].split('</script>')[0].replace(/^if \(named\.piece[^\n]*$/m, '');
const identity = letter => '1f:' + letter.repeat(64);

// Exercise the page's actual registered handlers and sent bytes. These small event targets supply only the DOM controls;
// none of the target, retry, acknowledgment or busy-state decisions is copied into the fixture.
class Control {
  handlers = new Map(); attributes = new Map(); dataset = {}; value = ''; disabled = false; hidden = true; open = false;
  addEventListener(name, handler) { this.handlers.set(name, [...(this.handlers.get(name) ?? []), handler]); }
  removeEventListener(name, handler) { this.handlers.set(name, (this.handlers.get(name) ?? []).filter(one => one !== handler)); }
  async fire(name) { for (const handler of this.handlers.get(name) ?? []) await handler({ preventDefault() {} }); }
  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name); }
  focus() {}
  showModal() { this.open = true; }
  close() { this.open = false; for (const handler of this.handlers.get('close') ?? []) handler({}); }
}
class Media extends Control {
  time = 12.5; duration = 60; paused = true; seeking = false; source = '';
  get currentTime() { return this.time; }
  set currentTime(value) { this.time = value; this.seeking = true; }
  get src() { return this.source; }
  set src(value) { this.source = value; this.time = 0; this.seeking = false; }
  pause() { this.paused = true; }
  play() { this.paused = false; return Promise.resolve(); }
  async fire(name) { if (name === 'seeked') this.seeking = false; return super.fire(name); }
}
async function page(post = null, on = true) {
  const controls = Object.fromEntries(['comment', 'say', 'words', 'form', 'send'].map(id => [id, new Control()]));
  controls.say.querySelector = () => controls.form;
  controls.form.querySelector = () => controls.send;
  const h = { ...controls, version: identity('a'), sent: [], uuid: 0, main: new Media() };
  const context = {
    document: { getElementById: id => controls[id] }, location: { search: '' }, URLSearchParams,
    crypto: { randomUUID: () => 'comment-id-' + (++h.uuid) }, window: {},
    fetch: async (url, options) => {
      if (url === 'feedback.json') return { json: async () => ({ on }) };
      const body = JSON.parse(options.body);
      h.sent.push(options.body);
      return post ? post(body, h.sent.length) : { ok: true, json: async () => ({ id: 'review:' + body.client_id, kept_at: '2026-12-12T09:00:00Z' }) };
    },
  };
  vm.runInNewContext(script, context, { filename: 'actual-player-module.js' });
  const comments = await context.enableComments({ main: h.main, piece: 'forehand', ref: 'main', version: () => h.versionRead ? h.versionRead() : h.version });
  h.beforeNavigate = comments?.beforeNavigate;
  h.follow = read => {
    h.commits = [];
    const following = context.followHeads({ main: h.main, head: h.version, read, play: async (plan, now, swapping) => { swapping(); h.main.src = 'preview:' + plan.head; },
      commit: plan => { h.commits.push(plan.head); h.version = plan.head; }, availability: () => comments?.refresh(), landed() {} });
    h.versionRead = following.version;
    return following;
  };
  return h;
}
const acknowledgment = body => ({ ok: true, json: async () => ({ id: 'review:' + body.client_id, kept_at: '2026-12-12T09:00:00Z' }) });

test('a head change while typing keeps the exact viewed version and moment', async () => {
  const h = await page();
  await h.comment.fire('click');
  h.words.value = '  the second swing is late  ';
  h.version = identity('b'); h.main.currentTime = 24;
  await h.form.fire('submit');
  assert.deepEqual(JSON.parse(h.sent[0]), { client_id: 'comment-id-1', piece: 'forehand', ref: 'main', version: identity('a'), seconds: 12.5, words: 'the second swing is late' });
  assert.equal(h.comment.dataset.state, 'kept');
  assert.equal(h.words.value, '');
});

test('a lost acknowledgment retries byte-identical words, target and id, then allows a new comment', async () => {
  const stored = new Map();
  const h = await page((body, count) => {
    stored.set(body.client_id, body);
    if (count === 1) throw new Error('reply lost after storage');
    return acknowledgment(body);
  });
  await h.comment.fire('click'); h.words.value = 'slow this swing';
  await h.form.fire('submit');
  assert.equal(h.comment.dataset.state, 'failed');
  assert.match(h.comment.getAttribute('aria-label'), /not been confirmed/);
  assert.equal(h.words.readOnly, true);
  h.version = identity('b'); h.main.currentTime = 25;
  await h.comment.fire('click'); await h.form.fire('submit');
  assert.equal(h.sent[0], h.sent[1]);
  assert.equal(stored.size, 1);
  assert.equal(h.comment.dataset.state, 'kept');
  await h.comment.fire('click'); h.words.value = 'this newer swing is clear';
  await h.form.fire('submit');
  assert.equal(JSON.parse(h.sent[2]).version, identity('b'));
  assert.equal(JSON.parse(h.sent[2]).seconds, 25);
  assert.equal(stored.size, 2);
});

test('a second submit during delivery does not start another request or change the target', async () => {
  let reply;
  const h = await page(body => new Promise(resolve => { reply = () => resolve(acknowledgment(body)); }));
  await h.comment.fire('click'); h.words.value = 'same comment';
  const first = h.form.fire('submit');
  assert.equal(h.comment.disabled, true);
  await h.comment.fire('click'); await h.form.fire('submit');
  assert.equal(h.sent.length, 1);
  reply(); await first;
  assert.equal(h.comment.disabled, false);
  assert.equal(h.comment.dataset.state, 'kept');
});

test('an acknowledgment for a different comment remains unconfirmed and retains the original retry', async () => {
  const h = await page((body, count) => count === 1
    ? { ok: true, json: async () => ({ id: 'review:someone-else', kept_at: 'now' }) } : acknowledgment(body));
  await h.comment.fire('click'); h.words.value = 'keep my target';
  await h.form.fire('submit');
  assert.equal(h.comment.dataset.state, 'failed');
  await h.comment.fire('click'); await h.form.fire('submit');
  assert.equal(h.sent[0], h.sent[1]);
  assert.equal(h.comment.dataset.state, 'kept');
});

test('changed words cannot be silently acknowledged as the earlier uncertain comment', async () => {
  const h = await page(() => { throw new Error('no reply'); });
  await h.comment.fire('click'); h.words.value = 'original words';
  await h.form.fire('submit');
  await h.comment.fire('click'); h.words.value = 'changed outside the read-only control';
  await h.form.fire('submit');
  assert.equal(h.sent.length, 1);
  assert.equal(h.words.value, 'original words');
  assert.equal(h.comment.dataset.state, 'failed');
});

test('closing an unsent draft preserves its target; closing an empty draft allows a new target', async () => {
  const h = await page();
  await h.comment.fire('click'); h.words.value = 'draft kept across close'; h.say.close();
  h.version = identity('b'); h.main.currentTime = 30;
  await h.comment.fire('click'); await h.form.fire('submit');
  assert.equal(JSON.parse(h.sent[0]).version, identity('a'));
  await h.comment.fire('click'); h.say.close();
  h.version = identity('c'); h.main.currentTime = 40;
  await h.comment.fire('click'); h.words.value = 'new draft'; await h.form.fire('submit');
  assert.equal(JSON.parse(h.sent[1]).version, identity('c'));
  assert.equal(JSON.parse(h.sent[1]).seconds, 40);
});

test('a disabled feedback owner exposes no comment operation', async () => {
  const h = await page(null, false);
  assert.equal(h.comment.hidden, true);
  await h.comment.fire('click'); await h.form.fire('submit');
  assert.equal(h.sent.length, 0);
});

test('choosing another version cannot discard a draft or an uncertain comment', async () => {
  const h = await page(() => { throw new Error('reply lost after storage'); });
  assert.equal(h.beforeNavigate(), true);
  await h.comment.fire('click'); h.words.value = 'keep these words'; h.say.close();
  assert.equal(h.beforeNavigate(), false);
  assert.equal(h.say.open, true);
  await h.form.fire('submit');
  assert.equal(h.beforeNavigate(), false);
  assert.equal(h.words.readOnly, true);
  assert.equal(h.words.value, 'keep these words');
  await h.form.fire('submit');
  assert.equal(h.sent[0], h.sent[1], 'navigation offered the same immutable retry');
});

test('a new comment waits for the actual metadata and restored seek before receiving the new head', { timeout: 3000 }, async () => {
  const h = await page();
  const following = h.follow(async () => ({ head: identity('b') }));
  const changing = following.change({ head: identity('b') });
  await new Promise(setImmediate);
  assert.equal(following.version(), null);
  assert.equal(h.comment.disabled, true);
  await h.comment.fire('click');
  assert.equal(h.say.open, false);
  await h.main.fire('loadedmetadata');
  assert.equal(h.main.seeking, true);
  assert.equal(following.version(), null);
  await h.comment.fire('click');
  assert.equal(h.say.open, false, 'metadata alone does not establish the viewed moment');
  await h.main.fire('seeked'); await changing;
  assert.equal(following.version(), identity('b'));
  assert.equal(h.comment.disabled, false);
  assert.equal(h.comment.getAttribute('aria-label'), 'Comment on this moment');
  await h.comment.fire('click'); h.words.value = 'after the actual handoff'; await h.form.fire('submit');
  assert.equal(JSON.parse(h.sent[0]).version, identity('b'));
  assert.equal(JSON.parse(h.sent[0]).seconds, 12.5);
});

test('an older head fetch resolving last cannot replace the newer displayed head', { timeout: 3000 }, async () => {
  const h = await page(), pending = [];
  const following = h.follow(() => new Promise(resolve => pending.push(resolve)));
  const old = following.change({ head: identity('b') });
  const newest = following.change({ head: identity('c') });
  pending[1]({ head: identity('c') }); await new Promise(setImmediate);
  await h.main.fire('loadedmetadata'); await h.main.fire('seeked'); await newest;
  pending[0]({ head: identity('b') }); await old;
  assert.deepEqual(h.commits, [identity('c')]);
  assert.equal(following.version(), identity('c'));
  assert.equal(h.main.src, 'preview:' + identity('c'));
});

test('overlapping media loads preserve the last displayed position, not the loading video reset', { timeout: 3000 }, async () => {
  const h = await page(); let read = 0;
  const following = h.follow(async () => ({ head: ++read === 1 ? identity('b') : identity('c') }));
  const first = following.change({ head: identity('b') }); await new Promise(setImmediate);
  assert.equal(h.main.currentTime, 0);
  const second = following.change({ head: identity('c') }); await new Promise(setImmediate);
  await h.main.fire('loadedmetadata'); await h.main.fire('seeked'); await Promise.all([first, second]);
  assert.deepEqual(h.commits, [identity('c')]);
  assert.equal(h.main.currentTime, 12.5);
  assert.equal(following.version(), identity('c'));
});

test('a failed fetch leaves the old picture valid, while a failed media load never certifies a new target', { timeout: 3000 }, async () => {
  const h = await page(); let reads = 0;
  const following = h.follow(async () => { if (++reads === 1) throw new Error('read failed'); return { head: identity('b') }; });
  await following.change({ head: identity('b') });
  assert.equal(following.version(), identity('a'));
  assert.equal(h.comment.disabled, false);
  const loading = following.change({ head: identity('b') }); await new Promise(setImmediate);
  await h.main.fire('error'); await loading;
  assert.equal(following.version(), null);
  assert.equal(h.comment.disabled, true);
  assert.deepEqual(h.commits, []);
});

