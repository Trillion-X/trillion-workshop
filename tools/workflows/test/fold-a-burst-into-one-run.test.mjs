// tools/workflows/test/fold-a-burst-into-one-run.test.mjs
//
// A condition that says `fold` folds the parts it keeps for one workflow, condition and input into one choice (up to max_parts, else the
// input's max_rows): a burst of row changes starts one run, the next batch the next run; without `fold` each part is its own choice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseTheWorkflowsThatFire } from '../read-data/choose-the-workflows-that-fire.mjs';
import { conditionProblems } from '../read-data/fires-when.mjs';

const when = (table, extra) => ({
  label: `a row of ${table} changes`, made_by: 'the person', state: 'On', input: { tables: [table], max_rows: 3 }, ...extra,
  condition: { fields: [{ id: 'place', kind: 'choice', path: ['place'] }], tree: { kind: 'group', combinator: 'and', negate: false, rules: [{ kind: 'rule', field: 'place', operator: 'is_any_of', params: { values: [table] } }] } },
});
const own = (slug, fires_when) => ({ id: slug, value: { recipe: `workflow:${slug}`, title: slug, fires_when } });
const part = place => ({ place });
const ask = (rows, parts) => chooseTheWorkflowsThatFire({ installed: false, parts, own: rows });

test('without fold every kept part is its own choice', async () => {
  const answer = await ask([own('w', [when('t')])], [part('t'), part('t'), part('t')]);
  assert.equal(answer.chosen.length, 3);
});

test('with fold a burst of one table is one choice naming every part it took in, up to max_rows, then the next batch', async () => {
  const parts = [part('t'), part('u'), part('t'), part('t'), part('t'), part('t'), part('t'), part('t')];
  const answer = await ask([own('w', [when('t', { fold: true }), when('u', { fold: true })])], parts);
  const t = answer.chosen.filter(item => item.input.tables[0] === 't');
  assert.deepEqual(t.map(item => item.folded), [[0, 2, 3], [4, 5, 6], undefined]);
  assert.deepEqual(t.map(item => item.part), [0, 4, 7]);
  const u = answer.chosen.filter(item => item.input.tables[0] === 'u');
  assert.equal(u.length, 1);
  assert.equal(u[0].folded, undefined);
  assert.equal(answer.named.unmatched_parts, 0);
});

test('fold with max_parts sets the batch size, and different inputs never fold together', async () => {
  const answer = await ask([own('w', [when('t', { fold: { max_parts: 2 }, input: { tables: ['t'] } })]), own('v', [when('t', { fold: true, input: { tables: ['other'], max_rows: 100 } })])],
    [part('t'), part('t'), part('t'), part('t'), part('t')]);
  assert.deepEqual(answer.chosen.filter(item => item.workflow === 'workflow:w').map(item => item.folded ?? [item.part]), [[0, 1], [2, 3], [4]]);
  assert.deepEqual(answer.chosen.filter(item => item.workflow === 'workflow:v').map(item => item.folded), [[0, 1, 2, 3, 4]]);
});

test('a fold that is not true or { max_parts } is a problem in words', () => {
  assert.deepEqual(conditionProblems([when('t', { fold: true })]), []);
  assert.deepEqual(conditionProblems([when('t', { fold: { max_parts: 5 } })]), []);
  assert.match(conditionProblems([when('t', { fold: 3 })])[0], /fold must be true or \{ max_parts \}/);
  assert.match(conditionProblems([when('t', { fold: { max_parts: 0 } })])[0], /fold must be true/);
});
