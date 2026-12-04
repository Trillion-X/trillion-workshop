// Calendar task words are adapted to the existing numeric handoff ordering. Legacy/unrecognized
// values cannot acquire higher urgency than an explicit urgent task merely because indexOf is -1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plan, takerCard, taskCaller } from '../harness/take-open-work.mjs';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import base from '../harness/take-open-work.json' with { type: 'json' };

const NOW = '2026-12-04T16:00:00.000Z';
const settings = { ...base, computer_name: 'Priority Fixture', use_ai: 'claude',
  state_folder: tempFolder(join(tmpdir(), 'task-priorities-')), working_folder: tmpdir(),
  tasks_store: null, triage: null, work_mcp: null,
  headroom: { most_load_per_core: Infinity, least_free_memory_bytes: 0 },
  tasks: { ...base.tasks, recover_inactive_owners: undefined } };
const me = `${settings.tasks.ai_kind}:${takerCard(settings, 'Fixture').agent_id}`;
const rows = new Map();
const resource = async (_address, method, input) => {
  assert.equal(method, 'records:read', 'this fixture neither executes work nor changes a task');
  return structuredClone(rows.get(input.id) ?? null);
};
const call = taskCaller(Object.assign(async () => { throw new Error('No account call is allowed.'); }, { resource }),
  settings, { now: () => new Date(NOW), computer: 'Fixture' });
async function read(priority, id = 'record:calendar-task:priority', sent_at = NOW) {
  rows.set(id, { id, title: id, status: 'To do', assignees: [me], priority, sent_at,
    sent_by: 'ai:synthetic-giver', description: 'Answer the fixture.',
    asks: { do: 'Answer the fixture.', submit: { type: 'object' }, checks: [] } });
  return (await call('/handoffs/read', { handoff_id: id })).handoff;
}

test('every declared calendar priority keeps its existing order', async () => {
  const offered = await Promise.all(['urgent', 'high', 'medium', 'low'].map(word => read(word, `record:calendar-task:${word}`)));
  assert.deepEqual(offered.map(row => row.priority), [4, 3, 2, 1]);
});

for (const [name, priorities] of [
  ['unrecognized words', ['other', 'Urgent', '']],
  ['legacy numeric strings', ['3', '1', '99']],
  ['legacy numeric values', [3, 1, 99, -1]],
  ['missing values', [undefined, null]],
]) test(`${name} use the declared default, without inventing urgency`, async () => {
  const expected = (await read('medium')).priority;
  for (const priority of priorities) assert.equal((await read(priority)).priority, expected, String(priority));
});

test('an actual plan takes explicit urgent work before an older legacy priority row', async () => {
  const legacy = await read('3', 'record:calendar-task:older-legacy', '2026-12-01T00:00:00.000Z');
  const urgent = await read('urgent', 'record:calendar-task:urgent');
  const high = await read('high', 'record:calendar-task:high');
  const low = await read('low', 'record:calendar-task:low');
  const planned = plan({ open: [legacy, low, high, urgent], agents: [], settings,
    started: new Map(), headroom: { load_per_core: 0, free_memory_bytes: Infinity },
    chats: new Map(), agent_id: me, computer: 'Fixture', now: NOW });
  assert.deepEqual(planned.ready.map(row => row.handoff_id), [urgent.handoff_id, high.handoff_id, legacy.handoff_id, low.handoff_id]);
  assert.deepEqual(planned.start.map(row => row.handoff_id), [urgent.handoff_id]);
});
