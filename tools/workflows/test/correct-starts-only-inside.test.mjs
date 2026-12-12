// tools/workflows/test/correct-starts-only-inside.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { correctedDefinition, correction } from '../do-work/correct-checks-read-bindings.mjs';

const definition = () => ({ id: 'workflow:part', steps: [{ id: 'a', kind: 'return' }], edges: [] });
const record = parents => ({ steps: [{ starts_only_inside: parents }] });

test('a part names the workflows it runs inside once; a second apply changes nothing', () => {
  const answer = correctedDefinition(definition(), record(['workflow:whole']));
  assert.equal(answer.changed, true);
  assert.deepEqual(answer.definition.starts_only_inside, ['workflow:whole']);
  assert.deepEqual(answer.definition.steps, definition().steps, 'the steps are untouched');
  assert.equal(correctedDefinition(answer.definition, record(['workflow:whole'])).changed, false);
});

test('another list already named, an empty list or a non-workflow id is refused', () => {
  const named = { ...definition(), starts_only_inside: ['workflow:other'] };
  assert.throws(() => correctedDefinition(named, record(['workflow:whole'])), /starts_only_inside_changed/);
  assert.throws(() => correctedDefinition(definition(), record([])), /starts_only_inside_differs/);
  assert.throws(() => correctedDefinition(definition(), record(['tool:x'])), /starts_only_inside_differs/);
});

test('the landed part records name the content workflow or the checks as their parent', () => {
  const names = ['edit-is-a-part-of-the-content-workflow', 'checks-are-a-part-of-the-content-workflow', 'film-is-a-part-of-the-content-workflow',
    'sound-is-a-part-of-the-content-workflow', 'inspect-reference-is-a-part-of-the-content-workflow',
    'title-receipt-is-a-part-of-the-content-workflow', 'fix-once-is-a-part-of-the-checks'];
  for (const name of names) {
    const rule = correction(name);
    assert.match(rule.recipe, /^workflow:make-one-piece-/);
    assert.ok(rule.why.length > 80 && rule.source_key);
    const parents = rule.steps[0].starts_only_inside;
    assert.ok(parents.includes('workflow:make-one-piece-of-content-from-audience-to-publish') || parents.includes('workflow:make-one-piece-checks'), name);
    assert.ok(!parents.includes(rule.recipe), `${name} does not name itself`);
  }
});

test('the cover-provider record lets the hook step run when the provider cannot be reached', () => {
  const rule = correction('content-hook-step-runs-without-the-cover-provider');
  assert.equal(rule.recipe, 'workflow:make-one-piece-of-content-from-audience-to-publish');
  const [budget, noCredits, edges] = rule.steps;
  assert.match(budget.changes[0].text_after, /except RuntimeError/);
  assert.deepEqual(noCredits.changes[0], { path: ['kind'], value_before: 'fail', value_after: 'return' });
  assert.deepEqual(edges.edges_changed[0].after, { from: 'titles-and-hooks#no-credits', kind: 'always', to: 'pretest#mode' });
  for (const part of [budget, noCredits]) assert.match(part.corrected_step_sha256, /^[0-9a-f]{64}$/);
});

test('the hook step scores a recorded opening and cannot answer without it', () => {
  const rule = correction('content-hook-step-scores-the-recorded-opening');
  const [part] = rule.steps;
  assert.equal(part.step, 'titles-and-hooks');
  const [words, shape, required] = part.changes;
  assert.match(words.text_after, /never the hook by default/);
  assert.match(words.text_after, /library.*then holdings.*then research/s);
  assert.deepEqual(shape.value_after.properties.verdict, { enum: ['strong', 'weak'] });
  assert.equal(required.value_after.at(-1), 'recorded_opening');
  assert.deepEqual(required.value_after.slice(0, -1), required.value_before);
});
