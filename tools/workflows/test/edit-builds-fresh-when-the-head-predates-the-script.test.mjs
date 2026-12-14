// tools/workflows/test/edit-builds-fresh-when-the-head-predates-the-script.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changeAtPath, correction } from '../do-work/correct-checks-read-bindings.mjs';

// A head cut from the recorded footage before the content run answered its hook and script is the cut that script replaces:
// continuing it could only lay the hook over the words said there (Dec 13 2026). The program is edit#prior-cut as its row held it.
const today = JSON.parse(readFileSync(new URL('./fixtures/edit-prior-cut-program-2026-12-13.json', import.meta.url), 'utf8')).program;
const rule = correction('edit-builds-fresh-when-the-head-predates-the-script');
// The second record finds the run folder from the run id wf hands the step, and the SQL reader in the run's pinned Workshop tree.
const second = correction('edit-builds-fresh-reads-its-run-folder');
const corrected = () => {
  const step = { id: 'edit#prior-cut', config: { input: { argv: ['-I', '-c', today], do: rule.steps[0].changes.at(-1).text_before } } };
  [...rule.steps[0].changes, ...second.steps[0].changes].forEach(change => changeAtPath(step, change));
  return step.config.input.argv[2];
};

const PIECE = 'thing:owner:piece:a-short';
const HEAD = '1f:' + 'a'.repeat(64);
const facts = { timeline: 'project_folder:a-short', picture_format: '9x16', format_reference: 'format:short', script_beats: [{ id: 'b1' }], filmed_points: [{ id: 'p1' }] };

// A Workshop place whose SQL reader answers the piece row, its timeline head and when that head was made; a run folder whose
// answered_at.json says when the script was answered.
function run(program, { headMadeAt, scriptAt, beats = true }) {
  const place = mkdtempSync(join(tmpdir(), 'fresh-'));
  mkdirSync(join(place, 'tools/run-sql-in-my-database/do-work'), { recursive: true });
  writeFileSync(join(place, 'tools/run-sql-in-my-database/do-work/sql_here.py'), [
    'import json', 'from datetime import datetime',
    'class Cur:',
    '    def execute(self, sql, params): self.sql = sql',
    `    def fetchone(self): return (json.loads(${JSON.stringify(JSON.stringify(facts))}), ${JSON.stringify(facts.timeline)}, ${JSON.stringify(HEAD)}, "1f:${'b'.repeat(64)}", datetime.fromisoformat(${JSON.stringify(headMadeAt)}))`,
    'class Conn:',
    '    def cursor(self): return Cur()',
    '    def close(self): pass',
    'def connect(name): return Conn()', ''].join('\n'));
  // wf's home holds the run's folder by its id; the folder names the Workshop tree the run is pinned to.
  const folder = join(place, 'runs', '1797000000-1-workflow_a-content-run');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'workshop_tree.json'), JSON.stringify({ path: place }));
  writeFileSync(join(folder, 'answered_at.json'), JSON.stringify({ 'titles-and-hooks': '2026-12-12T09:00:00Z', ...(scriptAt ? { script: scriptAt } : {}) }));
  const input = { database: 'owner_for_who_runs_it', piece_id: PIECE, ...(beats ? { embedded: { beats: [{ id: 'b1', words: 'A hook.' }], database: 'owner_for_who_runs_it' } } : {}) };
  const done = spawnSync('python3', ['-I', '-c', program], { input: JSON.stringify(input), encoding: 'utf8',
    env: { ...process.env, WF_HOME: place, WF_RUN: '1797000000-1', WF_WORKSHOP_PLACE: '' } });
  return { ...done, answer: done.status === 0 ? JSON.parse(done.stdout.trim().split('\n').pop()) : null };
}

test("today's step continues a head cut before the run's script was answered, so the hook can only go over the recorded words", () => {
  const program = today.replace('"/a-checkout/tools/run-sql-in-my-database/do-work"', 'os.path.join(os.environ["WF_HOME"], "tools/run-sql-in-my-database/do-work")');
  const { answer } = run(program, { headMadeAt: '2026-12-11T22:37:05+00:00', scriptAt: '2026-12-13T10:26:15Z' });
  assert.equal(answer.prior?.head, HEAD);
  assert.equal(answer.fresh_over, undefined);
});

test('a head made before the script was answered is built fresh from the beats and named in fresh_over', () => {
  const { answer, stderr } = run(corrected(), { headMadeAt: '2026-12-11T22:37:05+00:00', scriptAt: '2026-12-13T10:26:15Z' });
  assert.ok(answer, stderr);
  assert.equal(answer.prior, null);
  assert.match(answer.from, /^fresh/);
  assert.deepEqual(answer.fresh_over, { timeline: facts.timeline, head: HEAD, head_made_at: '2026-12-11T22:37:05+00:00', script_answered_at: '2026-12-13T10:26:15Z' });
  assert.deepEqual(answer.piece.beats, [{ id: 'b1', words: 'A hook.' }]);
});

test("a head made after the script (this run's own cut) is continued, and so is a head with no wrapping script", () => {
  const after = run(corrected(), { headMadeAt: '2026-12-13T11:00:00+00:00', scriptAt: '2026-12-13T10:26:15Z' }).answer;
  assert.equal(after.prior.head, HEAD);
  assert.equal(after.fresh_over, undefined);
  const alone = run(corrected(), { headMadeAt: '2026-12-11T22:37:05+00:00', scriptAt: null, beats: false }).answer;
  assert.equal(alone.prior.head, HEAD);
});

test('beats with no script answer in the run, or no run folder, are refused rather than guessed', () => {
  const missing = run(corrected(), { headMadeAt: '2026-12-11T22:37:05+00:00', scriptAt: null });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /names no script answer/);
});

test('the keep is handed fresh_over, so the fresh cut is kept as the next version after the head it replaces', () => {
  const keep = rule.steps.find(part => part.step === 'edit#keep');
  assert.deepEqual(keep.changes.map(change => [change.path.at(-1), change.value_after.select]),
    [['fresh_over', { from: 'steps', key: 'edit#prior-cut', path: 'output.fresh_over' }]]);
});
