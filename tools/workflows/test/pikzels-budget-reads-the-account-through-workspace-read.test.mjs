import test from 'node:test';
import assert from 'node:assert/strict';
import { changeAtPath, correction } from '../do-work/correct-checks-read-bindings.mjs';

const [{ changes }] = correction('pikzels-budget-reads-the-account-through-workspace-read').steps;
const [change] = changes;

test('the record replaces the one old account read with the workspace_read operation account_get', () => {
  const step = { config: { input: { argv: ['-I', '-c', `engine({'address': a})\n${change.text_before}\ncredits = 1`] } } };
  changeAtPath(step, change);
  const program = step.config.input.argv[2];
  assert.equal(program.includes("'tool': 'account_get'"), false);
  assert.match(program, /'tool': 'workspace_read', 'input': \{'request': \{'operation': 'account_get'\}\}/);
});

test('a program that no longer holds the old call is refused, never rewritten', () => {
  const step = { config: { input: { argv: ['-I', '-c', 'nothing of the kind'] } } };
  assert.throws(() => changeAtPath(step, change), /change_text_anchor_changed/);
});
