// The renderer plans one row: its file, its kit, the gate words it carries, and the colon-body rule. Stub rows only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gateWordsIn, usedIn, kitFromRow, canonical, carriersOf, planRender, fileFromRow, lostAgainstOrigin } from '../read-data/render.mjs';

const stub = JSON.parse(readFileSync(new URL('./fixtures/stub-row.json', import.meta.url), 'utf8'));

test('gate words are the words the recipe check reports, found case-insensitively and listed once', () => {
  assert.deepEqual(gateWordsIn('Sam uses -connection; see instagram:acct and @someone'), ['-connection', '@someone', 'instagram:acct']);
  assert.deepEqual(gateWordsIn('Pat works at Acme.co and acme_x', ['Acme.co', 'acme']), ['Acme.co', 'acme']);
});

test('the tools and workflows a definition uses come from its ask text, its tool keys and its definition ids', () => {
  const definition = {
    steps: [
      { id: 'read', kind: 'ask', config: { name: 'tool:run-sql-in-my-database', input: { do: 'then call tool:send-an-email and workflow:keep-thing#a', submit: {} } } },
      { id: 'sub', kind: 'action', config: { definition_id: 'workflow:other-thing' } },
    ],
  };
  const used = usedIn(definition);
  assert.deepEqual([...used.tools].sort(), ['tool:run-sql-in-my-database', 'tool:send-an-email']);
  assert.deepEqual([...used.workflows].sort(), ['workflow:keep-thing', 'workflow:other-thing']);
});

test('a kit lists only recipe ids in workflows, always names the run tool, and carries its worked example', () => {
  const kit = kitFromRow(stub, { tools: new Set(['tool:one']), workflows: new Set(['workflow:x:body', 'workflow:y']) });
  assert.deepEqual(kit.workflows, [stub.recipe, 'workflow:y']);
  assert.deepEqual(kit.tools, ['tool:one', 'tool:run-workflow-definition']);
  assert.equal(kit.worked_examples[0].workflow, stub.recipe);
});

test('canonical JSON ignores key order, so a body copy and its row compare equal', () => {
  assert.equal(canonical({ b: 1, a: [2, { d: 1, c: 2 }] }), canonical({ a: [2, { c: 2, d: 1 }], b: 1 }));
});

test('a body is carried by the row whose uses holds it; an id with colons that no row carries has no carrier', () => {
  const copy = { id: 'workflow:parent:body', kind: 'workflow', steps: [{ id: 'a', kind: 'return', config: { value: 1 } }] };
  const carriers = carriersOf([
    { recipe: 'workflow:parent', definition: { steps: [], uses: [copy] } },
    { recipe: 'workflow:path:1795751434-1-workflow_do-a-job-step-15', definition: JSON.stringify({ steps: [] }) },
  ]);
  assert.equal(carriers.get('workflow:parent:body').id, 'workflow:parent');
  assert.equal(carriers.has('workflow:path:1795751434-1-workflow_do-a-job-step-15'), false);
  assert.equal(carriers.has('workflow:parent'), false);
});

test('a body row that matches its carrier copy is skipped; one that differs is refused', () => {
  const copy = { id: 'workflow:parent:body', kind: 'workflow', steps: [{ id: 'a', kind: 'return', config: { value: 1 } }] };
  const body = { ...stub, recipe: 'workflow:parent:body', definition: copy };
  const same = planRender(body, { carrier: { id: 'workflow:parent', definition: { uses: [copy] } } });
  assert.match(same.note, /skipped: a body rides in its parent workflow:parent/);
  const differs = planRender(body, { carrier: { id: 'workflow:parent', definition: { uses: [{ ...copy, steps: [] }] } } });
  assert.match(differs.problems.join('\n'), /REFUSED: body/);
});

test('a row with colons in its id and no carrier is judged as a recipe of its own, not refused as a body', () => {
  const path = { ...stub, recipe: 'workflow:path:1795751434-1-workflow_do-a-job-step-15' };
  const plan = planRender(path, {});
  assert.equal(plan.rides_in_parent, false);
  assert.doesNotMatch(plan.problems.join('\n'), /REFUSED: body/);
  assert.equal(plan.slug, 'path_1795751434-1-workflow_do-a-job-step-15');
});

test('a row missing its job is reported as incomplete and planned no file', () => {
  const plan = planRender({ ...stub, job: '' }, {});
  assert.match(plan.problems.join('\n'), /row is incomplete: .*job is empty/);
  assert.equal(plan.recipe, null);
});

test('a render that would drop an origin step is refused unless the step is named as moved', () => {
  const origin = { records: [{ payload: { definition: { steps: [{ id: 'gone', kind: 'return', config: {} }] } } }] };
  const plan = planRender({ ...stub }, { origin });
  assert.match(plan.problems.join('\n'), /lost against origin file: step gone/);
  const allowed = planRender({ ...stub }, { origin, allowLost: ['step gone'] });
  assert.doesNotMatch(allowed.problems.join('\n'), /lost against origin file/);
});

test('a dropped kit entry is carried under see_also, never removed', () => {
  const originKit = { tools: ['tool:old-one'], workflows: [] };
  const plan = planRender({ ...stub }, { originKit });
  assert.deepEqual(plan.kit.dropped, ['tools: tool:old-one']);
  assert.deepEqual(plan.kit.see_also, ['tool:old-one']);
});

test('history notes (changed_by) stay in the row and never reach the rendered file', () => {
  const row = { ...stub, definition: { steps: [{ id: 'a', kind: 'return', config: { value: 1, context: { changed_by: '2026-11-22: a note', step_id: 'a' } } }] } };
  const file = fileFromRow(row);
  assert.doesNotMatch(JSON.stringify(file), /changed_by|2026-11-22: a note/);
  assert.equal(file.records[0].payload.definition.steps[0].config.context.step_id, 'a');
  assert.match(JSON.stringify(row), /changed_by/, 'the row itself is not changed');
});

const woken = (name) => ({ ...stub, wakes: [], fires_when: [{ label: 'a part asks for it', state: 'On', evidence: 'written 2026-11-18', condition: { fields: [{ id: 'kinds', kind: 'tags', path: ['kinds'] }], tree: { kind: 'group', combinator: 'and', negate: false, rules: [{ kind: 'rule', field: 'kinds', operator: 'has_any_of', params: { values: ['x'] } }] } } }],
  definition: { steps: [{ id: 'ask', kind: 'ask', config: { name, input: { do: 'Say it.', submit: { type: 'object', required: ['found'], properties: { found: { type: 'array', items: { type: 'object', properties: { evidence: { type: 'string', minLength: 3 } } } } } } } } }], edges: [] } });

test("an ask its author left to anyone is asked of the run's own actor, so a woken recipe with one is not refused; a hand ask still is", () => {
  const file = fileFromRow(woken('anyone'));
  const payload = file.records[0].payload;
  assert.deepEqual(payload.definition.steps[0].config.name, { $kind: 'binding', select: { from: 'context', path: 'actor.user_id' } });
  assert.ok(payload.wakes.length, 'the recipe wakes on its condition');
  assert.equal(planRender(woken('anyone')).problems.some(line => line.startsWith('hand ask')), false);
  assert.ok(planRender(woken('actor')).problems.includes('hand ask: ask'), 'an ask still naming a hand is refused');
});

test('a condition makes its wake in the file, a row wake keeps every key, and only history notes are dropped', () => {
  const row = { ...woken('anyone'), wakes: [{ id: 'monday', needs_input: ['project.computer'], on: { cron: '0 9 * * 1' }, budget: { steps: 9 }, replay: { within_ms: 1 }, switched_on: true, input: { start_at: 'ask', person: 'not in the file' } }] };
  const payload = fileFromRow(row).records[0].payload;
  assert.deepEqual(payload.wakes.map(wake => wake.id), ['monday', 'chosen--a-part-asks-for-it']);
  assert.deepEqual(payload.wakes[0], { id: 'monday', needs_input: ['project.computer'], on: { cron: '0 9 * * 1' }, budget: { steps: 9 }, replay: { within_ms: 1 }, input: { start_at: 'ask' } });
  assert.equal(payload.wakes[1].input.start_at, 'ask');
  assert.equal('evidence' in payload.fires_when[0], false, "a rule's evidence is history and stays in the row");
  assert.deepEqual(payload.definition.steps[0].config.input.submit.properties.found.items.properties.evidence, { type: 'string', minLength: 3 },
    "an answer shape's evidence field is what the step asks for, and is kept");
});

test('a row with no steps is planned as a problem, never a crash', () => {
  const plan = planRender({ ...stub, definition: { steps: [] } }, { origin: null, originKit: null, carrier: null, allowLost: [] });
  assert.ok(plan.problems.includes('definition has no steps'));
});

test('fires_when provenance (evidence) stays in the row and never reaches the rendered file', () => {
  const fires_when = [{ label: 'someone wants a map', state: 'Off', made_by: 'lead session', evidence: 'Written 2026-11-14 from the Geo Kit Sam shared' }];
  const row = { ...stub, fires_when };
  const file = fileFromRow(row);
  assert.doesNotMatch(JSON.stringify(file), /evidence|Sam shared/);
  assert.equal(file.records[0].payload.fires_when[0].made_by, 'lead session');
  assert.match(JSON.stringify(row), /Sam shared/, 'the row itself is not changed');
});

test('an old-layout origin file (steps at its top level) loses nothing when the row keeps every step in definition', () => {
  const steps = [{ id: 'read', kind: 'ask' }, { id: 'done', kind: 'return' }];
  const origin = { records: [{ payload: { id: 'workflow:x', steps, edges: [], fires_when: [], erase: { after_days: 30 } } }] };
  const payload = { id: 'workflow:x', definition: { steps, edges: [] } };
  assert.deepEqual(lostAgainstOrigin(payload, origin, { erase: { after_days: 30 }, fires_when: [], job: 'Nothing is kept; plain words, not JSON' }), []);
  assert.deepEqual(lostAgainstOrigin(payload, origin, {}), ['erase']);
  const dropped = { id: 'workflow:x', definition: { steps: [steps[1]], edges: [] } };
  assert.deepEqual(lostAgainstOrigin(dropped, origin, { erase: { after_days: 30 } }), ['step read']);
});

test('a row that holds its own kit renders that kit; a row with none is given the drafted one', () => {
  const kit = { start_here: 'Say to your AI: "Keep a note."', lists: [], workflows: [stub.recipe], tools: ['tool:run-workflow-definition'], instructions: ['1. Say it.'], worked_examples: [] };
  assert.deepEqual(kitFromRow({ ...stub, kit }, usedIn(stub.definition)), kit);
  assert.deepEqual(kitFromRow({ ...stub, kit: JSON.stringify(kit) }, usedIn(stub.definition)), kit);
  assert.match(kitFromRow({ ...stub, kit: null }, usedIn(stub.definition)).drafted_from, /rendered from its row/);
});
