import test from 'node:test';
import assert from 'node:assert/strict';
import { measureDoors, readNativeApp, maskText, readers, doors } from '../read-data/measure-doors.mjs';

const settings = { limits: { max_nodes: 10, max_depth: 3 } };
const probesOf = ready => Object.fromEntries(doors.order.map(door => [door, async () => ({ ready: ready.includes(door) })]));
const measure = ready => measureDoors('Any', { settings, program: () => null, run: probesOf(ready), where: () => '/nowhere' });

test('the doors are the five of the rule, cheapest first', () => {
  assert.deepEqual(doors.order, ['api', 'pwa-cdp', 'terminal-ui', 'accessibility', 'pixels']);
});

test('the cheapest ready door in the rows wins, whatever else is ready', async () => {
  assert.equal((await measure(['api', 'pwa-cdp', 'accessibility', 'pixels'])).use, 'api');
  assert.equal((await measure(['pwa-cdp', 'accessibility', 'pixels'])).use, 'pwa-cdp');
  assert.equal((await measure(['terminal-ui', 'accessibility', 'pixels'])).use, 'terminal-ui');
  assert.equal((await measure(['accessibility', 'pixels'])).use, 'accessibility');
  assert.equal((await measure(['pixels'])).use, 'pixels');
});

test('every door is probed and timed, and a door that throws is not ready and says why', async () => {
  const run = { ...probesOf(['pixels']), accessibility: async () => { throw new Error('Unexpected end of JSON input'); } };
  const row = await measureDoors('Any', { settings, program: () => null, run, where: () => '/nowhere' });
  assert.deepEqual(Object.keys(row.doors), doors.order);
  assert.match(row.doors.accessibility.error, /JSON/);
  assert.equal(row.use, 'pixels');
  assert.ok(Object.values(row.doors).every(d => Number.isFinite(d.ms)));
});

test('a door over its max_ms is skipped for the next one', async () => {
  const slow = { ...probesOf(['accessibility', 'pixels']), accessibility: async () => { await new Promise(r => setTimeout(r, doors.max_ms.accessibility + 100)); return { ready: true }; } };
  const row = await measureDoors('Any', { settings, program: () => null, run: slow, where: () => '/nowhere' });
  assert.equal(row.use, 'pixels');
});

const element = (role, label, extra = {}) => ({ role, label, x: 1, y: 2, width: 30, height: 10, ...extra });
const reading = (ready, extra = {}) => readNativeApp('Any', {
  settings, program: () => null, where: () => '/nowhere', run: probesOf(ready),
  look: async ({ sources }) => ({ elements: sources[0] === 'ax' ? [element('AXButton', 'Save', { actions: ['AXPress'] }), element('AXStaticText', 'key sk-ant-abcdefghijklmnopqrstuvwxyz0123', { value: 'v' })] : [element('text', 'Hello')] }),
  ...extra,
});

test('a read answers items with role, name, value, frame and actionable, the door, ms and bytes, secrets painted out', async () => {
  const answer = await reading([]);
  assert.equal(answer.door, 'accessibility');
  assert.deepEqual(answer.items[0], { role: 'AXButton', name: 'Save', value: null, frame: { x: 1, y: 2, w: 30, h: 10 }, actionable: true });
  assert.equal(answer.items[1].name, 'key [masked]');
  assert.ok(answer.ms >= 0 && answer.bytes === Buffer.byteLength(JSON.stringify(answer.items)));
  assert.equal(maskText('sk-ant-abcdefghijklmnopqrstuvwxyz0123'), '[masked]');
});

test('a ready cheaper door answers first, a door that fails is said and the next one answers, and pixels come last', async () => {
  const first = await reading(['pwa-cdp'], { read: { 'pwa-cdp': async () => [{ role: 'page', name: 'T', value: 'https://x', frame: null, actionable: true }] } });
  assert.equal(first.door, 'pwa-cdp');
  const failed = await reading(['pwa-cdp'], { read: { 'pwa-cdp': () => { throw new Error('boom'); }, accessibility: async () => { throw new Error('no tree'); }, pixels: async () => [{ role: 'text', name: 'Hello', value: null, frame: null, actionable: false }] } });
  assert.equal(failed.door, 'pixels');
  assert.deepEqual(failed.tried.map(t => [t.door, t.ready, Boolean(t.error)]), [['api', false, false], ['pwa-cdp', true, true], ['terminal-ui', false, false], ['accessibility', true, true]]);
  const none = await reading(['api'], { read: { ...readers, api: () => { throw new Error('must not be asked'); } } });
  assert.equal(none.door, 'accessibility', 'with no reader row the api door is not ready, however scriptable the app is');
});

test('the pixel door reads the words of one masked still with their places, and says why when there is no picture', async () => {
  const still = async () => ({ picture: { base64: Buffer.from('x').toString('base64'), width: 1000, height: 500 } });
  const ocr = async () => ({ lines: [{ text: ' Hello ', x: 0.1, y: 0.8, width: 0.2, height: 0.1 }, { text: '  ', x: 0, y: 0, width: 1, height: 1 }] });
  assert.deepEqual(await readers.pixels({ limit: 10, still, ocr }), [{ role: 'text', name: 'Hello', value: null, frame: { x: 100, y: 50, w: 200, h: 50 }, actionable: false }]);
  await assert.rejects(readers.pixels({ limit: 10, still: async () => ({ cannot: 'Turn on Screen Recording' }), ocr }), /Screen Recording/);
});
