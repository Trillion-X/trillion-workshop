import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const html = readFileSync(new URL('../do-work/player.html', import.meta.url), 'utf8');
const script = html.split('<script type="module">')[1].split('</script>')[0].replace(/^if \(named\.piece[^\n]*$/m, '');
const start = html.indexOf('  // The comments made on this version at a second');
const end = html.indexOf('\n  showMaking();', start);
const progress = html.slice(start, end);
const mount = /comments = await enableComments\(\{[^;]*\}\);/.exec(html)?.[0];
assert.ok(start >= 0 && end > start && mount, 'exercise the actual comment mount and progress handler');
const identity = letter => '1f:' + letter.repeat(64);
const settle = () => new Promise(setImmediate);
const ack = body => ({ ok: true, json: async () => ({ id: 'review:' + body.client_id, kept_at: '2026-12-12T20:30:00Z' }) });

class Control {
  handlers = new Map(); attributes = new Map(); dataset = {}; style = {}; children = []; value = ''; open = false;
  addEventListener(name, handler) { this.handlers.set(name, [...(this.handlers.get(name) ?? []), handler]); }
  async fire(name) { for (const handler of this.handlers.get(name) ?? []) await handler({ preventDefault() {} }); }
  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name); }
  replaceChildren(...children) { this.children = children; }
  focus() {}
  showModal() { this.open = true; }
  close() { this.open = false; for (const handler of this.handlers.get('close') ?? []) handler({}); }
}

async function page({ post, failProgress = false } = {}) {
  const controls = Object.fromEntries(['comment', 'say', 'words', 'form', 'send', 'moments', 'stages-view'].map(id => [id, new Control()]));
  controls.say.querySelector = () => controls.form;
  controls.form.querySelector = () => controls.send;
  const h = { ...controls, stored: new Map(), posts: [], reads: [], uuid: 0 };
  const context = {
    document: { getElementById: id => controls[id] }, location: { search: '' }, URLSearchParams,
    crypto: { randomUUID: () => 'comment-' + (++h.uuid) },
    window: { mountStages: () => () => {} },
    main: { currentTime: 12, pause() {} }, piece: 'forehand', plan: { head: identity('a') }, total: 60,
    comments: null, unmountStages: null, makingGeneration: 0,
    following: { version: () => context.plan.head },
    make: () => new Control(),
    at: (path, query) => path + '?piece=forehand&' + query,
    fetch: async (url, options) => {
      if (url === 'feedback.json') return { json: async () => ({ on: true }) };
      if (url === 'feedback') {
        const body = JSON.parse(options.body);
        h.posts.push(options.body); h.stored.set(body.client_id, body);
        return post ? post(body, h.posts.length) : ack(body);
      }
      if (url.startsWith('progress.json?')) {
        h.reads.push(url);
        if (failProgress) throw new Error('progress read unavailable');
        return { ok: true, json: async () => ({ piece: 'forehand', version: new URLSearchParams(url.split('?')[1]).get('version'), feedback: [...h.stored.values()] }) };
      }
      throw new Error('Unexpected read: ' + url);
    },
  };
  await vm.runInNewContext(script + '\n' + progress + '\n(async () => { ' + mount + ' })()', context,
    { filename: 'actual-player-comments-and-progress.js' });
  h.context = context;
  h.sendWords = async words => { await h.comment.fire('click'); h.words.value = words; await h.form.fire('submit'); await settle(); };
  return h;
}

test('an exact saved-comment acknowledgment refreshes its timed marker through the mounted player handlers', async () => {
  const h = await page();
  await h.sendWords('check this moment');
  assert.equal(h.comment.dataset.state, 'kept');
  assert.equal(h.reads.length, 1, 'the exact acknowledgment requests fresh progress');
  assert.equal(h.moments.children.length, 1);
  assert.equal(h.moments.children[0].style.left, '20%');
  await h.form.fire('submit'); await settle();
  assert.equal(h.posts.length, 1, 'a confirmed empty composer cannot save the same comment again');
  assert.equal(h.reads.length, 1);
});

test('lost and wrong acknowledgments do not refresh markers; the exact retry stays on its original target after the view changes', async () => {
  const h = await page({ post: (body, count) => {
    if (count === 1) throw new Error('acknowledgment lost after storage');
    if (count === 2) return { ok: true, json: async () => ({ id: 'review:another-comment', kept_at: 'now' }) };
    return ack(body);
  } });
  await h.sendWords('keep this target');
  assert.equal(h.comment.dataset.state, 'failed');
  assert.equal(h.reads.length, 0);
  h.context.plan = { head: identity('b') };
  await h.context.showMaking();
  assert.equal(h.moments.children.length, 0);
  const readsBeforeRetry = h.reads.length;
  await h.comment.fire('click'); await h.form.fire('submit'); await settle();
  assert.equal(h.comment.dataset.state, 'failed');
  assert.equal(h.reads.length, readsBeforeRetry, 'a different comment id is not confirmation');
  await h.comment.fire('click'); await h.form.fire('submit'); await settle();
  assert.equal(h.comment.dataset.state, 'kept');
  assert.equal(h.posts[0], h.posts[1]); assert.equal(h.posts[1], h.posts[2]);
  assert.equal(h.stored.size, 1);
  assert.equal(h.reads.length, readsBeforeRetry + 1);
  assert.match(h.reads.at(-1), new RegExp(encodeURIComponent(identity('b'))));
  assert.equal(h.moments.children.length, 0, 'the old-view comment is never placed on the newer viewed version');
  h.context.plan = { head: identity('a') };
  await h.context.showMaking();
  assert.equal(h.moments.children.length, 1, 'the original version has exactly one marker after retries');
  assert.equal(h.moments.children[0].style.left, '20%');
});

test('a failed progress refresh cannot turn an exact saved acknowledgment into an uncertain comment', async () => {
  const h = await page({ failProgress: true });
  await h.sendWords('already saved');
  assert.equal(h.reads.length, 1);
  assert.equal(h.comment.dataset.state, 'kept');
  assert.equal(h.words.value, '');
  assert.equal(h.context.comments.beforeNavigate(), true);
  await h.form.fire('submit'); await settle();
  assert.equal(h.posts.length, 1);
});
