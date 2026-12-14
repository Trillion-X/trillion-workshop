// tools/workflows/test/research-reaches-its-landscape.test.mjs
// workflow:research-brief-and-study's research step states its landscape and reads as many different sources as the
// size it declared, not "at least five" (standing_rule:a-named-example-is-one-dot-cover-the-whole-landscape, Dec 13 2026).
// The steps are the live recipe's, kept as a fixture; the answers are made up.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { checkProblems, checkSteps } from '../read-data/check-bindings.mjs';
import { correctedDefinition, correction } from '../do-work/correct-checks-read-bindings.mjs';
import { runWorkflow } from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';

const before = () => JSON.parse(readFileSync(new URL('./fixtures/research-brief-and-study-research-steps-before.json', import.meta.url), 'utf8'));
const corrected = () => correctedDefinition(before(), correction('research-reaches-its-landscape')).definition;
const rulesOf = definition => definition.steps.find(step => step.id === 'research').config.context.checks;

const source = n => ({ url: `https://example.com/${n}`, kind: 'an article', title: `Source ${n}`, quote: 'exact words copied from the page read', read_at: '2026-12-13T10:00:00Z' });
const landscape = size => ({ whole: 'daily talking-head channels on YouTube', size, size_from: 'the platform search count for the niche',
  named_examples: ['one channel the person named'], nodes: [{ node: 'titles', gathered: size }] });

function run(rules, answer) {
  const judged = checkSteps('research', rules);
  const steps = [{ id: 'research', kind: 'ask', config: { name: 'anyone', input: { do: 'Research it.' } } }, ...judged.steps,
    { id: 'after', kind: 'ask', config: { name: 'anyone', input: { do: 'Then brief.' } } }];
  const id = 'workflow:sample-research-reaches-its-landscape';
  return runWorkflow({ definitions: [{ id, name: id, kind: 'workflow', is_active: true, version: 1, steps, edges: [...judged.edges, judged.onwards('after')] }],
    workflow_id: id, input: {}, answers: { research: answer }, partition: 'person' });
}

test('known bad: five sources read for a landscape of 2,000 are refused', async () => {
  const ran = await run(rulesOf(corrected()), { sources: [1, 2, 3, 4, 5].map(source), landscape: landscape(2000) });
  assert.equal(ran.status, 'failed');
  assert.match(String(ran.error_message), /reach the landscape size the brief declared/);
});

test('every member of a declared landscape read: the study goes on', async () => {
  const ran = await run(rulesOf(corrected()), { sources: [1, 2, 3, 4, 5, 6, 7].map(source), landscape: landscape(7) });
  assert.deepEqual(ran.waiting.map(item => item.step_id), ['after']);
});

test('a study with no landscape is refused', async () => {
  const ran = await run(rulesOf(corrected()), { sources: [1, 2, 3, 4, 5].map(source) });
  assert.equal(ran.status, 'failed');
});

test('the new kind is valid in a rule and refused without the path of its number', () => {
  const rule = rulesOf(corrected()).find(one => one.kind === 'distinct-reach-the-number-at');
  assert.deepEqual(checkProblems([rule], 'anyone', 'research', [], undefined, null), []);
  assert.equal(checkProblems([{ ...rule, of: undefined }], 'anyone', 'research', [], undefined, null).length, 1);
});

test('the corrected step asks for the landscape and requires it in the answer, on both the first ask and its retry', () => {
  for (const id of ['research', 'research#again']) {
    const step = corrected().steps.find(one => one.id === id);
    assert.match(step.config.input.do, /name the landscape the subject sits in/);
    assert.ok(step.config.input.submit.required.includes('landscape'));
    assert.ok(!step.config.input.checks.includes('At least five different sources were read'));
  }
});

test('applying the record twice changes nothing more', () => {
  const again = correctedDefinition(corrected(), correction('research-reaches-its-landscape'));
  assert.equal(again.changed, false);
});
