import test from 'node:test';
import assert from 'node:assert/strict';
import { checkedPlan, doOnADevice, SETTINGS } from '../do-work/do-on-a-device.mjs';
import { routeCall } from '../do-work/talk.mjs';

const ran = [];
const run = (program, argv) => ran.push([program, argv]);
const asks = plan => async () => plan;

test('a plan that names a row runs that row\'s program with its arguments filled, and the reply is the model\'s own words', async () => {
  ran.length = 0;
  const answer = await doOnADevice({ kind: 'mac', words: 'कैलकुलेटर खोलो' }, { ask: asks({ action: 'open_app', args: { app: 'Calculator' }, reply: 'कैलकुलेटर खुल गया।' }), run });
  assert.equal(answer.reply, 'कैलकुलेटर खुल गया।');
  assert.deepEqual(ran, [['/usr/bin/open', ['-g', '-a', 'Calculator']]]);
});

test('an action with no row, a flag-like argument, a url that is not https or a missing device fact runs nothing', async () => {
  ran.length = 0;
  for (const [kind, plan, device] of [
    ['mac', { action: 'place_order', args: { item: 'x' }, reply: 'ok' }, {}],
    ['mac', { action: 'open_app', args: { app: '-a /bin/sh' }, reply: 'ok' }, {}],
    ['mac', { action: 'play_video', args: { url: 'file:///etc/passwd' }, reply: 'ok' }, {}],
    ['iphone', { action: 'open_app', args: { bundle_id: 'com.apple.mobilesafari' }, reply: 'ok' }, {}],
    ['mac', { action: null, reply: 'मैं यह नहीं कर सकता।' }, {}],
  ]) {
    const answer = await doOnADevice({ kind, words: 'w', device }, { ask: asks(plan), run });
    assert.equal(answer.did, null);
  }
  assert.deepEqual(ran, []);
});

test('the phone row launches the app on the device named in its row, and a dry run runs nothing', async () => {
  ran.length = 0;
  const plan = { action: 'open_app', args: { bundle_id: 'com.apple.mobilesafari' }, reply: 'ok' };
  await doOnADevice({ kind: 'iphone', words: 'w', device: { device: 'UDID-1' } }, { ask: asks(plan), run });
  assert.deepEqual(ran, [['/usr/bin/xcrun', ['devicectl', 'device', 'process', 'launch', '--device', 'UDID-1', 'com.apple.mobilesafari']]]);
  ran.length = 0;
  const dry = await doOnADevice({ kind: 'iphone', words: 'w', device: { device: 'UDID-1' }, dryRun: true }, { ask: asks(plan), run });
  assert.equal(dry.did.ran, false); assert.deepEqual(ran, []);
});

test('no row in the file can place an order, make a call, pay or send a message', () => {
  const words = JSON.stringify(SETTINGS.actions).toLowerCase();
  for (const bad of ['order', 'call', 'pay', 'purchase', 'send', 'message', 'sms']) assert.ok(!new RegExp(`\\b${bad}`).test(words.replace(/"says"[^,]*/g, '')), bad);
  assert.equal(checkedPlan({ action: 'call' }, SETTINGS.actions), null);
});

test('an AI row of the voice tool can name this route, and its argv is filled from the row', () => {
  const ai = { name: 'Phone', route: 'do-on-a-device', values: { program: '/p/do-on-a-device.mjs', device_kind: 'mac', device_facts: '{}' } };
  const call = routeCall(ai, 'open the calculator', { wait: 30 });
  assert.deepEqual(call.argv, ['node', '/p/do-on-a-device.mjs', 'mac', 'open the calculator', '--device', '{}']);
});
