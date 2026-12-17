import test from 'node:test';
import assert from 'node:assert/strict';
import { measureDoors, doors } from '../read-data/measure-doors.mjs';

const settings = { limits: { max_nodes: 10, max_depth: 3 } };
const probesOf = ready => Object.fromEntries(doors.order.map(door => [door, async () => ({ ready: ready.includes(door) })]));
const measure = ready => measureDoors('Any', { settings, program: () => null, run: probesOf(ready), where: () => '/nowhere' });

test('the cheapest ready door in the rows wins, whatever else is ready', async () => {
  assert.equal((await measure(['api', 'web', 'accessibility', 'pixels'])).use, 'api');
  assert.equal((await measure(['web', 'accessibility', 'pixels'])).use, 'web');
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
