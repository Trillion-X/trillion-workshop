// Every Workshop item ships with its kit (L082, tools/workflows/kit-template.json): its lists with example rows, its
// workflows, tools and instructions, worked examples naming the MCP call, workflow and step, and a pour into a list the
// person already keeps. The kit is one file beside the item (<item folder>/kits/<id without its prefix>.json). An item
// with no kit is refused unless test/items-without-a-kit.json names it from before kits, and that list may only shrink.
// The same gate (test-helpers/every-item-kit.mjs, `npm run check-kits`) runs at every push to this repository, because tests
// are off in publication: the push gate push-time-workshop-every-item-ships-its-kit.py in the orchestration repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { OWED_FILE, items, kitFileOf, kitGateProblems, touchedIds } from '../test-helpers/every-item-kit.mjs';
import { rows } from '../test-helpers/tool-rows.mjs';
import { KIT_TEMPLATE, kitToolkitInput } from '../tools/workflows/read-data/kit-problems.mjs';

const owed = JSON.parse(readFileSync(OWED_FILE, 'utf8'));
const withKits = () => items().filter(item => item.problems !== null);

test('every item ships its kit, or shipped before kits and is named as owing one', () => {
  assert.deepEqual(kitGateProblems({ owed }), []);
});

test('the allowance list is dated', () => {
  assert.match(owed.dated, /^\d{4}-\d{2}-\d{2}$/);
});

test('an item that is not named as owing a kit and has none is refused, and told where its kit goes', () => {
  // No shipped item lacks a kit any more, so a made-up recipe with no kit file stands in for one.
  const made = 'workflow:made-up-without-a-kit';
  const all = [...items(), { id: made, kind: 'workflow', file: kitFileOf('workflows', made), item: { id: made }, problems: null }];
  const problems = kitGateProblems({ owed, all });
  assert.deepEqual(problems, [`${made} ships with no kit: add ${kitFileOf('workflows', made).replace(/^.*\/tools\//, 'tools/')} (tools/workflows/kit-template.json shows every part).`]);
});

test('workflow items are exactly the recipes its actual row sources offer', () => {
  const offered = rows().filter(({ payload }) => payload.kind === 'workflow-recipe').map(({payload}) => payload.id).sort();
  assert.deepEqual(items().filter(item => item.kind === 'workflow').map(item => item.id).sort(), offered);
});

test('the list of items owing a kit only shrinks: an id with a kit, or gone, must come out', () => {
  const known = withKits().find(item => item.kind === 'tool');
  assert.ok(known);
  const problems = kitGateProblems({ owed: { ...owed, tools: [...owed.tools, known.id, 'tool:not-here'] } });
  assert.deepEqual(problems, [
    `test/items-without-a-kit.json names ${known.id}, which now has its kit: take it out.`,
    'test/items-without-a-kit.json names tool:not-here, which is not a tool here: take it out.',
  ]);
});

test('an id added to the allowance list since the list a commit or push is compared with is refused', () => {
  // The list is empty now that every item has its kit, so a made-up item owing one stands in, as in the test below.
  const added = 'tool:made-up-owed-tool';
  const made = { id: added, kind: 'tool', file: kitFileOf('paid-access', added), item: { id: added }, problems: null };
  const owedWith = { ...owed, tools: [...owed.tools, added] };
  assert.deepEqual(kitGateProblems({ owed: owedWith, before: owed, all: [...items(), made] }), [`test/items-without-a-kit.json gained ${added}: the list only shrinks, so give ${added} its kit instead.`]);
});

test('the existing pour tool carries its whole kit', () => {
  assert.deepEqual(withKits().find(item => item.id === 'tool:pour-example-rows-into-my-list')?.problems, []);
});

test('every kit file belongs to a workflow here: none is left beside a workflow that is gone', () => {
  const known = new Set(items().map(item => item.file));
  const folder = new URL('../tools/workflows/kits/', import.meta.url);
  for (const name of readdirSync(folder).filter(entry => entry.endsWith('.json'))) {
    assert.ok(known.has(new URL(name, folder).pathname), `tools/workflows/kits/${name} belongs to a workflow here`);
  }
});

test('every kit pours its example rows through the pour tool', async () => {
  const { pour } = await import('../tools/pour-example-rows-into-my-list/do-work/pour.mjs');
  for (const item of withKits()) {
    const kit = JSON.parse(readFileSync(item.file, 'utf8'));
    if (!kit.pour) continue;
    const { example, least_coverage } = kit.pour;
    const answer = pour({ kit_list: kit.lists.find(list => list.list === example.kit_list), into: example.into, field_map: example.field_map, least_coverage });
    assert.equal(answer.poured, true, `${item.id}: ${answer.says}`);
    assert.ok(answer.coverage >= least_coverage, `${item.id} covers ${answer.coverage}`);
  }
});

test('every kit names its marketplace components without requiring their installations beside the software', () => {
  for (const item of withKits()) {
    const set = kitToolkitInput(JSON.parse(readFileSync(item.file, 'utf8')), { id: item.id, title: item.id });
    for (const { kind, id } of set.components) {
      assert.ok(['tool', 'workflow', 'list'].includes(kind), `${item.id}: recognized component kind ${kind}`);
      assert.ok(typeof id === 'string' && id.length > 0, `${item.id}: a component has its explicit identifier`);
    }
  }
});

test('when changed items are refused, an item still on the list that a change touches is refused until it has its kit', () => {
  const folderOf = id => items().find(item => item.id === id).file.replace(/^.*\/tools\/([^/]+)\/kits\/.*$/, '$1');
  const tool = 'tool:pour-example-rows-into-my-list';
  const touched = touchedIds({ changed: [`tools/${folderOf(tool)}/do-work/anything.mjs`] });
  assert.ok(touched.has(tool), 'a file in the tool folder touches the tool');
  assert.equal(touchedIds({ changed: [`tools/${folderOf(tool)}/kits/${tool.slice(5)}.json`] }).has(tool), false, 'a kit file is not a change to the item');
  // The list is empty now that every item has its kit, so a made-up item owing one stands in for the refusal.
  const owing = 'tool:made-up-owed-tool';
  const made = { id: owing, kind: 'tool', file: kitFileOf(folderOf(tool), owing), item: { id: owing }, problems: null };
  const owedWith = { ...owed, tools: [...owed.tools, owing] };
  const changed = new Set([owing]);
  const rules = { ...KIT_TEMPLATE.rules, refuse_changed_items: true };
  assert.deepEqual(kitGateProblems({ owed: owedWith, all: [...items(), made], touched: changed, rules }).map(line => line.split(' ')[0]), [owing]);
  assert.deepEqual(kitGateProblems({ owed: owedWith, all: [...items(), made], touched: changed, rules: { ...rules, refuse_changed_items: false } }), []);
});

test('a file in the workflows folder touches no workflow: a workflow is touched only through its own recipe file', () => {
  const touched = touchedIds({ changed: ['tools/workflows/kit-template.json', 'tools/workflows/README.md', 'tools/workflows/recipes/no-such-recipe.json'] });
  for (const id of owed.workflows) assert.equal(touched.has(id), false, `${id} is not touched by an edit that leaves its recipe as it was`);
});

test('a workflow is touched through its actual declared publication source', () => {
  const sources = rows().filter(({ payload }) => payload.kind === 'tool-row-source' && payload.list?.records?.kind === 'workflow-recipe');
  for (const {payload: source} of sources) {
    const location = `tools/${source.list.records.package}/${source.list.records.file ?? 'records.json'}`;
    const path = new URL('../'+location+'/', import.meta.url);
    const name = readdirSync(path).filter(file => file.endsWith('.json')).sort()[0];
    const ids = JSON.parse(readFileSync(new URL(name, path), 'utf8')).records.map(({ payload }) => payload.id);
    const touched = touchedIds({ changed: [location+'/'+name] });
    assert.deepEqual([...touched].filter(id => id.startsWith('workflow:')).sort(), [...ids].sort());
  }
});
