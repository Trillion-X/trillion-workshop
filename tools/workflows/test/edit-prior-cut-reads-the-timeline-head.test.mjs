// tools/workflows/test/edit-prior-cut-reads-the-timeline-head.test.mjs
// edit#prior-cut finds a piece's cut from the head of its timeline (things.head of project_folder:PIECE_ID), never from the latest
// kept cut: the program text the correction puts in the step is run with a stand-in for the database reader.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const record = name => JSON.parse(fs.readFileSync(new URL(`../corrections/${name}`, import.meta.url), 'utf8'));
const change = record('edit-prior-cut-reads-the-timeline-head.json').steps[0].changes[0];
const standalone = record('edit-prior-cut-reads-the-timeline-head-standalone.json');
const HEAD = `1f:${'a'.repeat(64)}`;
const EDIT = `1f:${'b'.repeat(64)}`;

function run(found, given) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'prior-cut-'));
  const asked = path.join(folder, 'asked.json');
  fs.writeFileSync(path.join(folder, 'sql_here.py'), [
    'import json', 'class Cursor:',
    '    def execute(self, sql, params): open(' + JSON.stringify(asked) + ', "w").write(json.dumps([sql, params]))',
    `    def fetchone(self): return ${found ? `(${JSON.stringify(HEAD)}, ${JSON.stringify(EDIT)})` : 'None'}`,
    'class Conn:', '    def cursor(self): return Cursor()', '    def close(self): pass', 'def connect(name): return Conn()', ''].join('\n'));
  // The step reads the real reader from the Workshop; the test points the same line at the stand-in.
  // What follows the changed lines in the step, as far as the cases need: the given prior cut, then a run with no predecessor.
  const rest = '\n    print(json.dumps({"prior": g["prior_cut"], "from": "input.prior_cut"})); sys.exit(0)\nprint(json.dumps({"prior": None, "from": None}))\n';
  const program = ('import json, os, pathlib, subprocess, sys\n' + change.text_after + rest).replace(/sys\.path\.insert\(0, "[^"]+"\)/, `sys.path.insert(0, ${JSON.stringify(folder)})`);
  const result = spawnSync('python3', ['-I', '-c', program], { input: JSON.stringify(given), encoding: 'utf8' });
  const read = fs.existsSync(asked) ? JSON.parse(fs.readFileSync(asked, 'utf8')) : null;
  fs.rmSync(folder, { recursive: true, force: true });
  return { result, asked: read };
}

test('a piece with a timeline continues from its head, even when a prior cut or a predecessor run is given', () => {
  const { result, asked } = run(true, { database: 'owner_for_who_runs_it', piece_id: 'a-piece', prior_cut: { cut_identity: 'the latest kept cut' }, predecessor_run: 'an-older-run' });
  assert.equal(result.status, 0, result.stderr);
  const answer = JSON.parse(result.stdout);
  assert.equal(answer.from, 'timeline head');
  assert.equal(answer.prior.edl_identity, EDIT);
  assert.equal(answer.prior.head, HEAD);
  assert.equal(answer.prior.timeline, 'project_folder:a-piece');
  assert.deepEqual(asked[1], ['project_folder:a-piece']);
  assert.match(asked[0], /t\.head/);
  assert.doesNotMatch(asked[0], /made_at|order by/);
});

test('a piece with no timeline head falls through to the prior cut it was given, and one with no piece id never reads a timeline', () => {
  const none = run(false, { database: 'owner_for_who_runs_it', piece_id: 'a-piece', prior_cut: { cut_identity: 'given' } });
  assert.equal(JSON.parse(none.result.stdout).from, 'input.prior_cut');
  const unnamed = run(true, { database: 'owner_for_who_runs_it', prior_cut: { cut_identity: 'given' } });
  assert.equal(JSON.parse(unnamed.result.stdout).from, 'input.prior_cut');
  assert.equal(unnamed.asked, null);
});

test('both recipes that hold the step get the same reviewed change', () => {
  assert.equal(standalone.steps[0].original_step_sha256 !== undefined, true);
  assert.deepEqual(standalone.steps[0].changes, record('edit-prior-cut-reads-the-timeline-head.json').steps[0].changes);
  assert.equal(standalone.steps[0].corrected_step_sha256, record('edit-prior-cut-reads-the-timeline-head.json').steps[0].corrected_step_sha256);
});
