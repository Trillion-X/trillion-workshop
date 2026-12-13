import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const html = readFileSync(new URL('../do-work/player.html', import.meta.url), 'utf8');
const begin = html.indexOf('  // The comments made on this version at a second');
const end = html.indexOf('\n  showMaking();', begin);
assert.ok(begin >= 0 && end > begin, 'the test uses the actual mounted progress handler');
const handler = html.slice(begin, end);
const head = letter => '1f:' + letter.repeat(64);

test('an older progress response cannot erase timed feedback already shown for the newer viewed version', async () => {
  const pending = [], mounted = [];
  const moments = { children: [], dataset: {}, replaceChildren(...children) { this.children = children; } };
  const context = {
    document: { activeElement: null },
    plan: { head: head('a') }, total: 10, piece: 'forehand', unmountStages: null, makingGeneration: 0,
    window: { mountStages(_element, options) { mounted.push(options.dataUrl); return () => {}; } },
    $: id => id === 'moments' ? moments : {},
    make: () => ({ style: {}, setAttribute() {} }),
    at: (path, query) => path + '?piece=forehand&' + query,
    fetch: url => new Promise(resolve => pending.push({ url, resolve })),
  };
  vm.runInNewContext(handler, context, { filename: 'actual-player-progress-handler.js' });
  const first = context.showMaking();
  context.plan = { head: head('b') }; context.total = 20;
  const second = context.showMaking();
  assert.equal(mounted.length, 2);
  assert.match(pending[0].url, new RegExp(encodeURIComponent(head('a'))));
  assert.match(pending[1].url, new RegExp(encodeURIComponent(head('b'))));

  pending[1].resolve({ ok: true, json: async () => ({ piece: 'forehand', version: head('b'), feedback: [{ version: head('b'), seconds: 8 }] }) });
  await second;
  assert.equal(moments.children.length, 1);
  assert.equal(moments.children[0].style.left, '40%');
  const displayed = moments.children[0];

  pending[0].resolve({ ok: true, json: async () => ({ piece: 'forehand', version: head('a'), feedback: [{ version: head('a'), seconds: 2 }] }) });
  await first;
  assert.equal(moments.children.length, 1, 'the late response must leave the new version\'s feedback in place');
  assert.equal(moments.children[0], displayed);
});
