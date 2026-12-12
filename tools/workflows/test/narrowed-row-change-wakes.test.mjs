// tools/workflows/test/narrowed-row-change-wakes.test.mjs
//
// tool:run-a-workflow's narrowed wakes hear only their own facts (a-main-line-moved a main line's move), and its row-change wakes only their own table: a-task-row-changed a calendar_tasks change,
// an-asked-run-row-changed a workflow_runs_asked change, and a workflow_recipes change wakes neither. The engine hears a
// fact when its kind and teller match and every field of `match` equals the fact's payload field (the engine's
// src/wake.rs On::hears); this test reads the shipped row and judges facts by that rule. Nov 21 2026: copies of
// a-row-changed that heard every something-changed fact spent about half the Mac's work ledger by 10:18 PM CST.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records;
const runner = rows.find((row) => row.payload.id === 'tool:run-a-workflow').payload;
const wake = (id) => runner.wakes.find((one) => one.id === id);

/** Whether `declared` hears a fact of `kind` told by `teller` with `payload`, by the engine's rule. */
function hears(declared, kind, teller, payload) {
  const fact = declared.on.fact;
  return fact.kind === kind && fact.from.includes(teller)
    && Object.entries(fact.match ?? {}).every(([field, want]) => payload[field] === want);
}

const change = (place) => ({ where: 'a-pursuit-database-connection', place, change: 'changed', key: `a_pursuit_database:1:${place}` });

test('each narrowed wake hears its own table and nothing else', () => {
  assert.ok(hears(wake('a-task-row-changed'), 'something-changed', 'run', change('calendar_tasks')));
  assert.ok(!hears(wake('a-task-row-changed'), 'something-changed', 'run', change('workflow_runs_asked')));
  assert.ok(hears(wake('an-asked-run-row-changed'), 'something-changed', 'run', change('workflow_runs_asked')));
  assert.ok(!hears(wake('an-asked-run-row-changed'), 'something-changed', 'run', change('calendar_tasks')));
});

// A repository main line's move (notice-when-something-shows-up's repository-main-line leaf: place the branch, change
// moved) wakes a-main-line-moved and nothing else does. Dec 10 2026, 1:40 AM CST (dec8-a12): the engine repository's
// main-line fact reached no wake on the Mac. The broad a-row-changed there would have routed every row change of a
// database Elestio already routes a second time.
const moved = { where: 'a-main-line', place: 'main', change: 'moved', key: '84c6f1c80e7216444cfe9b3a502895a1a001fd9e', kinds: '["watched-path-changed"]' };

test('the known bad: a main-line move wakes a-main-line-moved, and no row change or message does', () => {
  assert.ok(hears(wake('a-main-line-moved'), 'something-changed', 'run', moved));
  for (const place of ['calendar_tasks', 'workflow_runs_asked', 'workflow_recipes', 'message', 'waiter-health']) {
    assert.ok(!hears(wake('a-main-line-moved'), 'something-changed', 'run', change(place)), `a-main-line-moved heard a ${place} change`);
  }
  assert.ok(!hears(wake('a-main-line-moved'), 'something-changed', 'sender', moved), 'only a run tells a main-line move');
  for (const id of ['a-task-row-changed', 'an-asked-run-row-changed']) assert.ok(!hears(wake(id), 'something-changed', 'run', moved));
});

test('a workflow_recipes change wakes neither narrowed wake', () => {
  for (const id of ['a-task-row-changed', 'an-asked-run-row-changed']) {
    assert.ok(!hears(wake(id), 'something-changed', 'run', change('workflow_recipes')), `${id} heard a workflow_recipes change`);
  }
});
