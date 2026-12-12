import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { correction } from '../do-work/correct-checks-read-bindings.mjs';

const rule = correction('speech-split-uses-the-declared-work-place');
const split = rule.changes.find(change => change.path.at(-1) === '2').text_after;
const runSplit = workPlace => spawnSync('python3', ['-I', '-c',
  `import json
lines = [{'line': 1, 'text': 'Keep these words.'}]
parts = [{'line': 1, 'words': 3}]
${split}`],
{ env: { ...process.env, WF_WORK_PLACE: workPlace }, encoding: 'utf8' });

test('each narration run gets its own keeper-readable project path and returns the original words', t => {
  const workPlace = mkdtempSync(join(realpathSync(tmpdir()), 'narration-place-'));
  t.after(() => rmSync(workPlace, { recursive: true, force: true }));
  mkdirSync(join(workPlace, '.git'));
  const first = runSplit(workPlace);
  const second = runSplit(workPlace);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  const a = JSON.parse(first.stdout);
  const b = JSON.parse(second.stdout);
  const scratch = join(workPlace, '.git', 'scratch', 'narration') + '/';
  assert.ok(a.folder.startsWith(scratch) && b.folder.startsWith(scratch));
  assert.ok(existsSync(a.folder) && existsSync(b.folder));
  assert.notEqual(a.folder, b.folder);
  assert.deepEqual(a.lines, [{ line: 1, text: 'Keep these words.' }]);
  assert.deepEqual(b.parts, [{ line: 1, words: 3 }]);
  assert.deepEqual(rule.changes[1], {path: ['config', 'context', 'fresh'], value_after: true});
});

test('narration refuses a missing work place, an ordinary folder and redirected scratch', t => {
  const workPlace = mkdtempSync(join(realpathSync(tmpdir()), 'narration-refuse-place-'));
  t.after(() => rmSync(workPlace, { recursive: true, force: true }));
  const missing = runSplit('');
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /declared project folder/);
  const plain = runSplit(workPlace);
  assert.notEqual(plain.status, 0);
  assert.match(plain.stderr, /own \.git folder/);
  mkdirSync(join(workPlace, '.git'));
  const target = join(workPlace, 'redirected');
  mkdirSync(target);
  symlinkSync(target, join(workPlace, '.git', 'scratch'));
  const redirected = runSplit(workPlace);
  assert.notEqual(redirected.status, 0);
  assert.match(redirected.stderr, /cannot leave its declared checkout/);
  assert.equal(existsSync(join(target, 'narration')), false);
});
