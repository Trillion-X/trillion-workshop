// tools/workflows/test/plan-voice-lines-reads-the-runs-own-verdicts.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changeAtPath, correction } from '../do-work/correct-checks-read-bindings.mjs';

// A content run keeps its script in its own answer and on the piece row, so it has no script row to read (Dec 14 2026: the four Dec 4
// forehand shorts stopped at edit#plan-voice-lines with "The edit could not read its script in the named owner database"). The step
// is as its row held it; the corrected step takes each clone line's voice verdict from the ones this run's own judge kept.
const today = JSON.parse(readFileSync(new URL('./fixtures/edit-plan-voice-lines-step-2026-12-14.json', import.meta.url), 'utf8'));
const rule = correction('plan-voice-lines-reads-the-runs-own-verdicts');
const corrected = () => {
  const step = { id: 'edit#plan-voice-lines', config: { name: today.name, input: { argv: structuredClone(today.argv) } } };
  rule.steps[0].changes.forEach(change => changeAtPath(step, change));
  return step.config;
};

// A Workshop place with the real narration script and an owner-database reader that answers from the verdicts it is given.
function place(verdicts) {
  const root = mkdtempSync(join(tmpdir(), 'voice-lines-'));
  mkdirSync(join(root, 'tools/workflows/do-work'), { recursive: true });
  mkdirSync(join(root, 'tools/run-sql-in-my-database/do-work'), { recursive: true });
  copyFileSync(new URL('../do-work/edit-narration-lines.mjs', import.meta.url), join(root, 'tools/workflows/do-work/edit-narration-lines.mjs'));
  writeFileSync(join(root, 'tools/run-sql-in-my-database/do-work/sql-reader.mjs'), `
    export const sqlReader = () => ['fake'];
    export const keptReader = () => async ({ sql, params }) => {
      if (sql.includes('voice_verdicts')) {
        const line = params[0].split(' line ')[1];
        return { exit_code: 0, result: { rows: ${JSON.stringify(verdicts)}[line] === undefined ? [] : [{ id: ${JSON.stringify(verdicts)}[line] }] } };
      }
      return { exit_code: 0, result: { rows: [] } };
    };`);
  return root;
}
const card = [
  { line: 'b1', verdict: 'missing', say: 'I deliberately try to time my forehand.' },
  { line: 'b2', verdict: 'missing', say: 'If your forehand already runs on, this is not for you.' },
  { line: 'b3', verdict: 'usable', say: 'Oh, you did not rise up enough.' },
];
const input = (extra = {}) => ({ card, database: 'owner_for_who_runs_it', kept_in: { database: 'recipe_owner' }, work_place: '/project',
  script_identity: null, store: { credential_name: 'a-connection' }, uses_store: { credential_name: 'b-connection' }, ...extra });
const run = (config, root, body) => spawnSync(config.name, config.input.argv, { input: JSON.stringify(body), encoding: 'utf8',
  env: { ...process.env, WF_WORKSHOP_PLACE: root, WF_RUN: '/runs/1797000000-1-workflow_a-content-run' } });
const last = done => JSON.parse(done.stdout.trim().split('\n').pop());

test("today's step stops for a run with no script row", () => {
  const done = run({ name: today.name, input: { argv: today.argv } }, place({ b1: 2083, b2: 2085 }), input());
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /could not read its script/);
});

test("each clone line takes the passed verdict this run's own judge kept for it", () => {
  const done = run(corrected(), place({ b1: 2083, b2: 2085 }), input());
  assert.equal(done.status, 0, done.stderr);
  const answer = last(done);
  assert.equal(answer.needed, true);
  assert.deepEqual(answer.request.lines, [
    { line: 1, text: 'I deliberately try to time my forehand.', verdict_id: 2083 },
    { line: 2, text: 'If your forehand already runs on, this is not for you.', verdict_id: 2085 }]);
  assert.equal(answer.request.work_place, '/project');
});

test('a clone line with no passed verdict of this run stops the step and nothing is said', () => {
  const done = run(corrected(), place({ b1: 2083 }), input());
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /kept no passed voice verdict for clone line b2/);
});

test('a card with no line to say needs nothing, with or without a script row', () => {
  const none = [{ line: 'b3', verdict: 'usable', say: 'Use the recording.' }];
  assert.deepEqual(last(run(corrected(), place({}), input({ card: none }))), { lines: [], needed: false });
  assert.deepEqual(last(run(corrected(), place({}), input({ card: none, script_identity: '1f:' + 'a'.repeat(64) }))), { lines: [], needed: false });
});

test('the step names no key and no home folder', () => {
  const text = JSON.stringify(corrected());
  assert.doesNotMatch(text, /\/Users\//);
  assert.match(text, /WF_WORKSHOP_PLACE/);
});
