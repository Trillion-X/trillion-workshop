import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { inspectNativeParentRepair } from '../harness/native-parent-repair.mjs';

export const identity = text => makeHashCodeHexFromBytes(Buffer.from(text));
export const OLD = '2026-12-04T08:00:00.000Z', NOW = '2026-12-04T12:00:00.000Z';
export function fixture(t, { consumed = true, legacy = false } = {}) {
  const folder = tempFolder(join(tmpdir(), 'native-parent-repair-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const root = join(folder, 'runs'), run = join(root, '1796372000-123-workflow_original');
  mkdirSync(run, { recursive: true });
  const step = 'answer', event = 'wf-1796372000-123-workflow_original:answer', id = `record:calendar-task:step-${event}`;
  const answerText = '{"z":1,"answer":{"kept":"original result"}}';
  const request = { protocol: 'native-task-answer-v1', task: id, store: 'fixture-store', run,
    workflow: 'workflow:original', step, event_id: event, answer_text: answerText, answer_identity: identity(answerText),
    taken_by: 'ai:old-actual-answerer', taken_at: OLD, take_key: `old:take:${id}`, take_signature: 'original-claim-signature', offered_at: OLD };
  const marker = state => { const { answer_text, offered_at, store, ...fields } = request; return { ...fields, state }; };
  const state = { run, workflow: request.workflow, status: 'failed', steps: { answer: consumed || legacy ? 'completed' : 'paused', publish: 'failed' },
    failed: [{ step: 'publish', error: 'The existing external consumer could not be confirmed.' }], waiting: [] };
  const told = { answer: { told: true, task: id, fact_id: event, for: 'anyone',
    ...(legacy ? {} : { native_read: marker('read'), ...(consumed ? { native_consumed: marker('consumed') } : {}) }) } };
  const definition = { id: request.workflow, steps: [{ id: 'answer', for: 'anyone' }, { id: 'publish', after: ['answer'] }] };
  const files = { 'input.json': { original: 'unchanged job' }, 'definition.json': definition, 'last.json': state,
    'told_waiting.json': told, 'answers.json': { answer: JSON.parse(answerText), prior: 'already completed' },
    'answered_by.json': { answer: 'ai:original-answerer' }, 'answered_at.json': { answer: OLD } };
  const save = (name, value) => writeFileSync(join(run, name), JSON.stringify(value));
  for (const [name, value] of Object.entries(files)) save(name, value);
  const pending = { ...marker('pending'), consumed, answer_read: !legacy, requires_review: true,
    read_marker: told.answer.native_read ?? null, consumption_marker: told.answer.native_consumed ?? null,
    parent_status: state.status, parent_state_file: join(run, 'last.json'),
    parent_state_identity: identity(JSON.stringify(state)), parent_state_bytes: Buffer.byteLength(JSON.stringify(state)),
    parent_definition_identity: identity(JSON.stringify(definition)),
    ...(legacy ? { consumed: false, legacy_completion_without_consumption_marker: true } : {}) };
  const delivery = { request, pending: false, needs_review: true, ended_at: NOW, pending_reply: pending };
  const task = { id, status: 'Waiting', title: 'Finish this original native continuation', step, for: 'anyone',
    asks: { do: 'Answer the original question.', submit: { type: 'object' } }, answer: JSON.parse(answerText),
    told_as: { source: 'wf-step-answered', event_id: event, payload: { run, workflow: request.workflow, step, for: 'anyone' } } };
  const settings = { tasks_store: 'fixture-store', tasks: { step_task_prefix: 'record:calendar-task:step-',
    execution_context: { native_runs: root, max_parent_bytes: 1_048_576 } } };
  const sync = () => {
    save('last.json', state); save('told_waiting.json', told); save('definition.json', definition);
    Object.assign(pending, { read_marker: told.answer.native_read ?? null, consumption_marker: told.answer.native_consumed ?? null,
      parent_state_identity: identity(JSON.stringify(state)), parent_state_bytes: Buffer.byteLength(JSON.stringify(state)),
      parent_definition_identity: identity(JSON.stringify(definition)) });
  };
  return { folder, root, run, request, task, delivery, pending, settings, told, state, definition, save, sync,
    inspect: () => inspectNativeParentRepair(task, delivery, settings) };
}
