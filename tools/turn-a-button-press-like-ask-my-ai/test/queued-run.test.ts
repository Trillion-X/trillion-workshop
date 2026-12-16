// tools/turn-a-button-press-like-ask-my-ai/test/queued-run.test.ts
// The queue road from a page: a press is read against its job row, handed as one run of the workflow owner-routes.json
// names (tool:workflow-run-start, the press as `press`), and the AI's answer is read from its step task; a refused or
// too-long press starts nothing; a run that stopped ends in words; a button shows only when its largest press fits.
import assert from 'node:assert/strict';
import test from 'node:test';
import { answerOfHanded, canHand, handPress, type Runner } from '../show/workspace/queued-run.ts';
import road from '../show/workspace/queued-run.json' with { type: 'json' };
import ownerRoutes from '../show/workspace/owner-routes.json' with { type: 'json' };
import queued from '../src/queued-work.json' with { type: 'json' };

const PLACES = { roles: { tasks: { database: 'owner_tasks', credential_name: 'owner-connection', table: 'calendar_tasks', caller: 'person:someone' } } };
const PRESS = { job_id: 'edit-next-suggestion', context: { title: 'Three clips about serves', clips: 'Serve 1 1f:aa; Serve 2 1f:bb' }, press_key: 'press-1' };

/** A stand-in door: the owner-places read answers PLACES; every other run is answered by `answer` and recorded. */
function door(answer: (tool: string, input: Record<string, unknown>, count: number) => unknown) {
  const runs: { tool: string; input: Record<string, unknown> }[] = [];
  const run = (async (tool: string, input: Record<string, unknown>) => {
    if (tool === road.sql_tool && Array.isArray(input.params) && input.params[0] === 'owner-places') {
      return { tool, exit_code: 0, result: { rows: [{ value: JSON.stringify(PLACES) }] } };
    }
    runs.push({ tool, input });
    return { tool, exit_code: 0, result: answer(tool, input, runs.filter(one => one.tool === tool).length) };
  }) as Runner;
  return { run, runs };
}

test('a press starts one run of the queue road workflow with the press as its input, and answers the run and the person words', async () => {
  const { run, runs } = door(() => ({ event_id: 'workflow-run-start:one' }));
  const handed = await handPress(PRESS, queued, run);
  assert.deepEqual(handed, { asked_id: 'workflow-run-start:one', said: 'Edit Three clips about serves' });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].tool, road.start_tool);
  assert.deepEqual(runs[0].input, { workflow: ownerRoutes.queue.workflow, caller: 'person:someone', database: 'owner_tasks', input: { press: PRESS } });
});

test('a press its row refuses, or one too long for the run start, starts nothing', async () => {
  const { run, runs } = door(() => ({ event_id: 'never' }));
  await assert.rejects(handPress({ ...PRESS, job_id: 'no-such-job' }, queued, run), new RegExp(queued.words.unknown_job.slice(0, 20)));
  await assert.rejects(handPress({ job_id: 'ask-my-ai', context: { title: 'x'.repeat(900), request: 'y'.repeat(900), page: 'Media' }, press_key: 'k' }, queued, run),
    new RegExp(queued.words.too_long.slice(0, 20)));
  assert.equal(runs.length, 0);
});

test('the answer is the AI step result, read once its step is done', async () => {
  const { run, runs } = door((tool, _input, count) => {
    if (tool === road.show_tool) return { runs: [{ tasks: [{ id: 'step-1', status: count >= 2 ? road.finished_state : 'In progress', step: road.answer_step }] }] };
    return { rows: [{ status: road.finished_state, result: JSON.stringify({ text: 'Open on the second serve.' }), summary: 'Planned it' }] };
  });
  assert.equal(await answerOfHanded('workflow-run-start:one', { run, every: 1 }), 'Open on the second serve.');
  const read = runs.find(one => one.tool === road.sql_tool);
  assert.deepEqual(read?.input.params, ['step-1']);
  assert.match(String(read?.input.sql), /from calendar_tasks where id = \$1/);
});

test('a run whose step stopped for good ends in words', async () => {
  const { run } = door(() => ({ runs: [{ tasks: [{ id: 'step-1', status: 'Broken', step: road.answer_step }] }] }));
  await assert.rejects(answerOfHanded('workflow-run-start:one', { run, every: 1 }), new RegExp(road.words.stopped));
});

test('a run the engine stopped before it made the AI step (a press it refused) ends in words', async () => {
  const { run, runs } = door(tool => tool === road.show_tool ? { runs: [] } : { rows: [{ status: 'failed' }] });
  await assert.rejects(answerOfHanded('workflow-run-start:one', { run, every: 1 }), new RegExp(road.words.stopped));
  const read = runs.find(one => one.tool === road.sql_tool);
  assert.match(String(read?.input.sql), new RegExp(`from ${road.runs.table} where ${road.runs.event} = \\$1`));
  assert.deepEqual(read?.input.params, ['workflow-run-start:one']);
});

test('a button is offered only when the road is on and its largest press fits one run start', () => {
  assert.equal(canHand('edit-next-suggestion', queued), ownerRoutes.queue.shown);
  assert.equal(canHand('ask-my-ai', queued), false, 'a row of three 2000-character values cannot fit 1024 bytes');
  assert.equal(canHand('no-such-job', queued), false);
});
