// tools/workflows/test/titles-carry-this-runs-own-receipts.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { correctedDefinition, correction } from '../do-work/correct-checks-read-bindings.mjs';

const rule = correction('content-titles-carry-this-runs-own-receipts');
const today = () => ({ steps: [{ id: 'titles-and-hooks#answer', kind: 'return' }, { id: 'titles-and-hooks#provider-receipts-named', kind: 'return' }],
  edges: [{ from: 'titles-and-hooks#answer', kind: 'always', to: 'titles-and-hooks#provider-receipts-named' }] });
const program = rule.steps[0].added_step.config.input.argv[2];

// A Workshop place whose SQL reader answers the rows the test hands it, so the program runs as it would on this computer.
function run(cited, titles) {
  const place = mkdtempSync(join(tmpdir(), 'receipts-'));
  mkdirSync(join(place, 'tools/run-sql-in-my-database/do-work'), { recursive: true });
  writeFileSync(join(place, 'tools/run-sql-in-my-database/do-work/sql_here.py'),
    `import json\nclass C:\n    def close(self): pass\ndef connect(name): return C()\ndef rows(conn, sql, params):\n    return [r for r in json.loads(${JSON.stringify(JSON.stringify(cited))}) if r['run'] != params[0] and r['generation'] in params[1]]\n`);
  return spawnSync('python3', ['-I', '-c', program], { input: JSON.stringify({ titles, database: 'd' }), encoding: 'utf8',
    env: { ...process.env, WF_WORKSHOP_PLACE: place, WF_RUN: '/runs/run-a' } });
}
const titles = [{ title: 'How to Create Effortless Power on Your Forehand', pikzels: { generation: 'g-4492', chat_id: 'c', title_text: 'x' } }];

test("today's recipe has no step that reads other runs' receipts, so a reused generation passes", () => {
  const ids = today().steps.map(step => step.id);
  assert.ok(!ids.includes('titles-and-hooks#receipts-are-this-runs'));
});

test('the corrected recipe runs the receipts step after every titles answer, once', () => {
  const fixed = correctedDefinition(today(), rule);
  assert.equal(fixed.changed, true);
  assert.ok(fixed.definition.edges.some(edge => edge.from === 'titles-and-hooks#answer' && edge.to === 'titles-and-hooks#receipts-are-this-runs'));
  assert.equal(correctedDefinition(fixed.definition, rule).changed, false);
});

test('a generation another run already cites refuses the step by name', () => {
  const answer = run([{ run: 'run-b', generation: 'g-4492' }], titles);
  assert.notEqual(answer.status, 0);
  assert.match(answer.stderr, /g-4492 \(run run-b\)/);
});

test("this run's own generation, cited again by its own #again answer, passes", () => {
  const answer = run([{ run: 'run-a', generation: 'g-4492' }], titles);
  assert.equal(answer.status, 0, answer.stderr);
  assert.deepEqual(JSON.parse(answer.stdout), { generations: ['g-4492'], reused: [] });
});

test('titles with no Pikzels receipt are left to the provider-receipts step', () => {
  const answer = run([{ run: 'run-b', generation: 'g-4492' }], [{ title: 'kept verbatim', stand: 'owner' }]);
  assert.equal(answer.status, 0, answer.stderr);
});
