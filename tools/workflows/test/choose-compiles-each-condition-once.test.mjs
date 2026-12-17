// tools/workflows/test/choose-compiles-each-condition-once.test.mjs
// The chooser compiles each condition once, by its content, and judges every condition over one loaded table of the parts
// (read-data/choose-the-workflows-that-fire.mjs `bindingOf`, Dec 17 2026: 100 row changes over 588 live conditions took
// 23,086 ms when each condition copied every part into the engine, 121 ms loaded once). Proved here: a changed fires_when
// takes effect on the very next choice in the same process; each choice judges only its own parts, never the last one's;
// and the matches are exactly the ones filterRecords gives condition by condition.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chooseTheWorkflowsThatFire } from '../read-data/choose-the-workflows-that-fire.mjs';
import { initSync, filterRecords } from '../../formula-engine/built-stored-bytes/formula-engine/formula_engine.js';
initSync({ module: readFileSync(new URL('../../formula-engine/built-stored-bytes/formula-engine/formula_engine_bg.wasm', import.meta.url)) });

const placeIs = place => ({
  fields: [{ id: 'place', kind: 'choice', path: ['place'] }, { id: 'change', kind: 'choice', path: ['change'] }],
  tree: { kind: 'group', combinator: 'and', negate: false, rules: [
    { kind: 'rule', field: 'place', operator: 'is_any_of', params: { values: [place] } },
    { kind: 'rule', field: 'change', operator: 'is_any_of', params: { values: ['insert', 'update'] } },
  ] },
});
const row = (id, place) => ({ id, value: { title: id, fires_when: [{ label: `${place} changed`, condition: placeIs(place), made_by: 'fires_when', state: 'On' }] } });
const chosen = async (own, parts) => (await chooseTheWorkflowsThatFire({ parts, own, installed: false })).chosen.map(c => [c.workflow, c.part]);

test('a changed fires_when takes effect on the next routing choice', async () => {
  const parts = [{ place: 'notes', change: 'insert' }];
  assert.deepEqual(await chosen([row('keeper', 'tasks')], parts), [], 'the condition reads tasks');
  assert.deepEqual(await chosen([row('keeper', 'notes')], parts), [['workflow:keeper', 0]], 'the row now reads notes, and the next choice says so');
  assert.deepEqual(await chosen([row('keeper', 'tasks')], parts), [], 'and changed back, back again');
});

test('each choice judges its own parts, never the parts of the choice before it', async () => {
  const own = [row('keeper', 'notes')];
  assert.deepEqual(await chosen(own, [{ place: 'notes', change: 'insert' }, { place: 'notes', change: 'update' }]), [['workflow:keeper', 0], ['workflow:keeper', 1]]);
  assert.deepEqual(await chosen(own, [{ place: 'tasks', change: 'insert' }]), []);
  assert.deepEqual(await chosen(own, [{ place: 'tasks', change: 'delete' }, { place: 'notes', change: 'update' }]), [['workflow:keeper', 1]]);
});

test('every match is the one filterRecords gives condition by condition', async () => {
  const places = ['notes', 'tasks', 'seeds', 'things', 'memories'];
  const own = places.map(place => row(`on-${place}`, place));
  const parts = [];
  for (let at = 0; at < 60; at += 1) parts.push({ place: places[at % 7 % places.length], change: ['insert', 'update', 'delete'][at % 3], key: at, after: { text: 'x'.repeat(at * 10) } });
  const expected = own.flatMap(({ id, value }) => filterRecords({ records: parts, fields: value.fires_when[0].condition.fields, tree: value.fires_when[0].condition.tree }).matches
    .map(part => [`workflow:${id}`, part])).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
  assert.ok(expected.length > 10);
  assert.deepEqual((await chosen(own, parts)).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1)), expected);
});
