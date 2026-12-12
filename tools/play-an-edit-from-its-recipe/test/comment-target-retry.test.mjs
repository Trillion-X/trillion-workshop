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
  async fire(name) { for (const handler of this.handlers.get(name) ?? []) await handler({ preventDefault() {} }); }
  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name); }
  focus() {}
  showModal() { this.open = true; }
  close() { this.open = false; for (const handler of this.handlers.get('close') ?? []) handler({}); }
}
async function page(post = null, on = true) {
  const controls = Object.fromEntries(['comment', 'say', 'words', 'form', 'send'].map(id => [id, new Control()]));
  controls.say.querySelector = () => controls.form;
  controls.form.querySelector = () => controls.send;
  const h = { ...controls, version: identity('a'), sent: [], uuid: 0, main: { currentTime: 12.5, pause() {} } };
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
  await context.enableComments({ main: h.main, piece: 'forehand', ref: 'main', version: () => h.version });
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

