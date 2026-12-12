import assert from 'node:assert/strict';
import test from 'node:test';
import { answerOf, rowOf } from '../../../test-helpers/run-a-row.mjs';
import { readNativeLook } from '../do-work/read-native-look.mjs';
import cards from '../what-this-tool-does-and-how-to-run-it.json' with { type: 'json' };
import workspaceRecords from '../../records-door/show/workspace/account-records.json' with { type: 'json' };
import looks from '../../choose-and-publish-screen-looks/src/workspace/looks.json' with { type: 'json' };

const input = { time_zone: 'America/Chicago' };
const chosen = looks.themes.map(row => row.payload.id).find(id => id !== looks.start_with);
const choice = { label: 'screen-look', value: JSON.stringify([{ name: chosen }]) };
const labels = ['screen-look', 'screen-look-own-themes', 'workspace-preference:screen-look-over-time', 'workspace-preference:where-looks-apply'];
const response = rows => ({ rows });

test('the packaged native reader gets the signed-in look with a device-only request', async () => {
  const row = rowOf(cards, 'tool:read-the-workspace-look');
  const result = await answerOf(row, input, { tool_runs: { [workspaceRecords.tool]: response([choice]) } });
  assert.equal(result.status, 0, result.error);
  assert.equal(result.result.worn, chosen);
  assert.equal(result.result.now.look_id, chosen);
  assert.equal(result.result.now.colors['bg-primary'].length, 4);
  assert.equal(result.runs.length, 1);
});

test('a caller cannot replace the selected SQL, account records or app look data', async () => {
  const read = async (tool, given) => {
    assert.equal(tool, workspaceRecords.tool);
    assert.equal(given.credential_name, workspaceRecords.credential_name);
    assert.match(given.sql, /^select label, value::text as value from [a-z0-9_]+ where label = any\(\$1::text\[\]\)$/);
    assert.deepEqual(given.params, [labels]);
    return response([choice]);
  };
  const answer = await readNativeLook({ ...input, saved: { 'screen-look': [{ name: looks.start_with }] }, app_data: null }, { run: read });
  assert.equal(answer.worn, chosen);
});

test('an unsaved look uses the workspace starting look, and an unavailable read fails', async () => {
  assert.equal((await readNativeLook(input, { run: async () => response([]) })).worn, looks.start_with);
  assert.equal((await readNativeLook(input, { run: async () => { throw new Error('relation workspace_records does not exist'); } })).worn, looks.start_with);
  await assert.rejects(readNativeLook(input, { run: async () => { throw new Error('database unavailable'); } }), /database unavailable/);
  await assert.rejects(readNativeLook(input, { run: async () => response([{ label: 'other-label', value: 'null' }]) }), /invalid saved look/);
  await assert.rejects(readNativeLook(input, { run: async () => response([{ label: 'screen-look', value: 'not json' }]) }), SyntaxError);
});
