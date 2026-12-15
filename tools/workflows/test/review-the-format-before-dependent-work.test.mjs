import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { correctedDefinition, correction } from '../do-work/correct-checks-read-bindings.mjs';

const reviewed = correction('review-the-format-before-dependent-work');
// The other entries pin full production step hashes. This isolated engine fixture substitutes return values.
const rule = { ...reviewed, steps: reviewed.steps.slice(0, 2) };
const value = (id, value) => ({ id, kind: 'return', config: { value } });
const consumers = ['format#keep', 'titles-and-hooks', 'script', 'titles-and-hooks#covers'];

function fixture(review, held) {
  const reference = 'reference#format-check';
  const downstream = ['format#keep', 'script', 'titles-and-hooks#covers'].map(to => ({
    from: reference, to, kind: 'on_result', config: {
      $kind: 'binding', select: { from: 'input', path: 'output.held' },
      transform: [{ op: 'op:core.array_contains', args: { value: false } }, { op: 'op:core.not' }]
    }
  }));
  const before = {
    id: 'workflow:review-replay', name: 'Check format review order', version: 1, is_active: true,
    steps: [value('format#answer', {}), value('idea#answer', {}), review, value('format#lessons-unread', { lessons_unread: true }),
      value(reference, { held: [held] }), ...consumers.map(id => ({ ...value(id, {}), join: 'all' }))],
    edges: [...rule.steps[1].edges_changed.map(change => change.before), ...downstream,
      { from: 'idea#answer', to: 'titles-and-hooks', kind: 'always' }]
  };
  const { definition } = correctedDefinition(before, rule);
  assert.equal(correctedDefinition(definition, rule).changed, false);
  return definition;
}

test('format review holds every dependent on a miss, bad count, failed reader or rejected reference', () => {
  const wf = process.env.WF || 'wf';
  for (const [misses, held] of [[2,true], [3,true], [1,true], [0,true], [null,true], ['0',true], [0,false], ['offline',true]]) {
    const review = misses === 'offline'
      ? { id: 'format#lessons', kind: 'fail', config: { error: 'offline' } }
      : value('format#lessons', { misses });
    const definition = fixture(review, held);
    const run = spawnSync(wf, ['check'], { input: JSON.stringify({ input: { definition } }), encoding: 'utf8' });
    assert.ifError(run.error);
    const { result, error } = JSON.parse(run.stdout);
    assert.ok(result, error);
    for (const id of consumers) {
      if (misses === 'offline') assert.ok(!result.steps[id] || result.steps[id].status === 'skipped');
      else assert.equal(result.steps[id].status, misses === 0 && held ? 'completed' : 'skipped', JSON.stringify({ id, misses, held }));
    }
    if (misses !== 0) assert.equal(result.status, 'failed');
  }
});
