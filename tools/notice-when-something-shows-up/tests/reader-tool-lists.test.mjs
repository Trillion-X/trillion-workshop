// A list read by a reader tool (request.tool) is told exactly as a list read over HTTP, and the eight change fields are
// made in one place (change-fields.mjs). Made-up cards and clips; the reader tool is a stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { changeFields, attachmentChange } from '../do-work/mechanisms/change-fields.mjs';
import { compare, readList, readSettings, watchForTransitions } from '../do-work/mechanisms/service-lists.mjs';

const ROW = { where: 'camera-card', request: { tool: { name: 'tool:read-a-camera-card-index', input: { volume: 'CARD' } } },
  shape: { items: 'files', place: { value: 'camera-card' }, key: 'identity', print: ['identity', 'size'], kinds: [{ change: 'added', kinds: ['media-appeared'] }] },
  list_is_whole: false, look_again_seconds: 1 };
const clip = (identity, size = 100) => ({ identity, size, name: `${identity}.MP4` });

test('changeFields: the eight fields, text where text travels, no where or before unless given, a bad change refused', () => {
  const a = changeFields({ place: 'p', change: 'added', at: '2026-12-03T00:00:00.000Z', key: 'k', after: { a: 1 }, kinds: ['x'] });
  assert.deepEqual(a, { place: 'p', change: 'added', at: '2026-12-03T00:00:00.000Z', key: 'k', by: null, after: '{"a":1}', kinds: '["x"]' });
  const b = changeFields({ where: 'w', place: 'p', change: 'removed', at: 't', key: 'k', before: null, after: 'text', kinds: null });
  assert.deepEqual(b, { where: 'w', place: 'p', change: 'removed', at: 't', key: 'k', by: null, before: null, after: 'text', kinds: null });
  assert.throws(() => changeFields({ place: 'p', change: 'moved', at: 't', key: 'k' }), /added, changed or removed/);
  const c = attachmentChange('became-unreachable', 'id1', { n: 1 }, { place: 'drives', kinds: ['drive-attached'] }, 1000);
  assert.equal(c.event_key, 'drives:id1:removed@1000');
  assert.equal(c.detail.kinds, '["drive-attached"]');
});

test('a reader tool answers the list: compare tells each new file added, with the row kinds', async () => {
  const asked = [];
  const runTool = async (name, input) => { asked.push([name, input]); return { files: [clip('a'), clip('b')] }; };
  const own = readSettings(ROW);
  const { items, whole } = await readList(own, null, fetch, runTool);
  assert.deepEqual(asked, [['tool:read-a-camera-card-index', { volume: 'CARD' }]]);
  assert.equal(whole, false);
  const { changes } = compare({ own, seen: {}, items, whole });
  assert.deepEqual(changes.map((one) => [one.detail.key, one.detail.change, one.detail.kinds]), [['a', 'added', '["media-appeared"]'], ['b', 'added', '["media-appeared"]']]);
});

test('a tool that answers an error, no list, or no runTool ends the pass with words', async () => {
  const own = readSettings(ROW);
  await assert.rejects(readList(own, null, fetch, async () => ({ error: 'card not mounted' })), /card not mounted/);
  await assert.rejects(readList(own, null, fetch, async () => ({ nothing: 1 })), /no list/);
  await assert.rejects(readList(own, null, fetch, null), /no runTool/);
});

test('the watcher over a reader tool: nothing at first, then only the file that appeared, once; a half-copied file changes size and is told changed', async () => {
  let call = 0;
  const lists = [[clip('a')], [clip('a'), clip('b', 50)], [clip('a'), clip('b', 100)], [clip('a'), clip('b', 100)]];
  const control = new AbortController();
  const told = [];
  await watchForTransitions({ ...ROW, shape: { ...ROW.shape, kinds: [{ kinds: ['media-appeared'] }] } }, {
    runTool: async () => { const files = lists[Math.min(call, lists.length - 1)]; call += 1; if (call >= 4) control.abort(); return { files }; },
    signal: control.signal, keepState: async () => {}, onTransition: async (t) => { told.push(t.detail); return true; },
  });
  assert.deepEqual(told.map((d) => [d.key, d.change]), [['b', 'added'], ['b', 'changed']]);
  assert.ok(told.every((d) => d.where === 'camera-card' && d.place === 'camera-card'));
});
