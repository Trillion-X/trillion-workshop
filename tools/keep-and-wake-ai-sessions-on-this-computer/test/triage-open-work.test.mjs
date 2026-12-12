// Retired automatic triage cannot act on work. Preserve independently useful helper regressions.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { candidates, laterMessages, modelCommand, runModels, runTriage, verdictOf } from '../harness/triage-open-work.mjs';
import settingsFile from '../harness/take-open-work.json' with { type: 'json' };

const NOW = '2026-09-30T12:00:00.000Z';
const base = { ...settingsFile, use_ai: 'claude' };

test('sorting prefers the selected AI, retaining its provider configuration with customer tools disabled', async () => {
  const seen = [];
  const ask = runModels({ ...base, use_ai: 'codex' }, '/unused', async (_, __, row) => {
    seen.push(row.id);
    return '{"outcome":"work"}';
  });
  assert.equal(await ask({ system: 's', prompt: 'p' }), '{"outcome":"work"}');
  assert.deepEqual(seen, ['codex-small']);
  const command = settingsFile.triage.models.find(row => row.ai === 'codex').command;
  assert.ok(!command.includes('--ignore-user-config'), 'the configured provider must remain loaded');
  for (const override of ['notify=[]', 'web_search="disabled"']) assert.ok(command.includes(override));
  for (const feature of ['hooks', 'apps', 'plugins', 'shell_tool', 'browser_use', 'computer_use', 'multi_agent', 'multi_agent_v2', 'view_image', 'image_generation', 'code_mode_host', 'sleep_tool', 'goals', 'tool_suggest']) {
    assert.ok(command.some((part, index) => part === '--disable' && command[index + 1] === feature));
  }
  assert.ok(command.includes('--ephemeral'));
  const compiled = modelCommand(settingsFile.triage.models.find(row => row.ai === 'codex'), { system: 's' }, {
    read: () => '[mcp_servers.customer]\nurl="https://example.invalid"\n[plugins."customer-tools"]\nenabled=true\n',
  });
  assert.ok(compiled.includes('mcp_servers.customer.enabled=false'));
  assert.ok(compiled.includes('plugins."customer-tools".enabled=false'));
  assert.throws(() => modelCommand(settingsFile.triage.models.find(row => row.ai === 'codex'), { system: 's' }, {
    read: () => { throw Object.assign(new Error('unreadable configuration'), { code: 'EACCES' }); },
  }), /unreadable configuration/, 'unknown tool configuration fails closed');
});

test('a selected sorting AI with no capacity gives way without saving a false verdict', async () => {
  const seen = [];
  const ask = runModels({ ...base, use_ai: 'codex', ai_order: ['codex', 'claude'] }, '/unused', async (_, __, row) => {
    seen.push(row.id);
    return row.ai === 'codex' ? { none: 'provider has no capacity' } : '{"outcome":"work"}';
  });
  assert.equal(await ask({ system: 's', prompt: 'p' }), '{"outcome":"work"}');
  assert.deepEqual(seen, ['codex-small', 'claude-haiku']);
  assert.equal(ask.why['codex-small'], 'provider has no capacity');
});

test('a chosen AI that fails is never swapped for an AI the person did not choose', async () => {
  const seen = [];
  const ask = runModels({ ...base, use_ai: 'codex', ai_order: ['codex'] }, '/unused', async (_, __, row) => {
    seen.push(row.id);
    return row.ai === 'codex' ? { none: 'provider has no capacity' } : '{"outcome":"work"}';
  });
  assert.equal(await ask({ system: 's', prompt: 'p' }), null);
  assert.deepEqual(seen, ['codex-small']);
});

test('chosen AIs are tried in the order the person gave them, and only those', async () => {
  const seen = [];
  const ask = runModels({ ...base, use_ai: 'claude', ai_order: ['codex', 'claude'] }, '/unused', async (_, __, row) => {
    seen.push(row.id);
    return row.ai === 'codex' ? { none: 'provider has no capacity' } : '{"outcome":"work"}';
  });
  assert.equal(await ask({ system: 's', prompt: 'p' }), '{"outcome":"work"}');
  assert.deepEqual(seen, ['codex-small', 'claude-haiku']);
});

test('with no chosen AI, no model row is asked at all', async () => {
  const seen = [];
  const ask = runModels({ ...base, use_ai: 'claude', ai_order: [] }, '/unused', async (_, __, row) => {
    seen.push(row.id);
    return '{"outcome":"work"}';
  });
  assert.equal(await ask({ system: 's', prompt: 'p' }), null);
  assert.deepEqual(seen, []);
});

test('a job is sorted by the outcome its answer names, and an answer naming none counts as when_unsure', () => {
  assert.deepEqual(verdictOf(base, 'Sure: {"outcome": "handled", "reason": "The chat fixed it an hour later."}'), { outcome: 'handled', then: 'close', reason: 'The chat fixed it an hour later.', meaning: null, understood: true });
  assert.equal(verdictOf(base, '{"outcome": "information", "reason": "A status note."}').then, 'digest');
  assert.equal(verdictOf(base, 'no idea').outcome, base.triage.when_unsure);
  assert.equal(verdictOf(base, '{"outcome": "shrug"}').then, 'take');
});

test('only work this computer may take now is sorted: not named, not held, and past its chat\'s turn with no chat of its own', () => {
  const job = (id, extra = {}) => ({ handoff_id: id, state: 'open', to_agent: null, input: {}, handed_at: `2026-09-30T0${id.slice(-1)}:00:00.000Z`, ...extra });
  const open = [
    job('h1'),
    job('h2', { to_agent: 'someone' }),
    job('h3', { input: { arrived: { source_id: 'note-1' } }, anyone_from: '2026-09-30T13:00:00.000Z' }),
    job('h4', { input: { arrived: { source_id: 'note-2' } }, anyone_from: '2026-09-30T11:00:00.000Z' }),
    job('h5', { input: { arrived: { source_id: 'chat-x' } }, anyone_from: '2026-09-30T11:00:00.000Z' }),
    job('h6', { state: 'taken', hold_until: '2026-09-30T13:00:00.000Z' }),
    job('h7'),
  ];
  const agents = [{ agent_id: 'x', takes_work: true, source_id: 'chat-x' }];
  const found = candidates({ open, agents, settings: base, triaged: new Map([['h7', {}]]), started: new Set(), now: NOW });
  assert.deepEqual(found.map(item => item.handoff_id), ['h1', 'h4']);
});

test('what the chat said after the job arrived is read from its transcript, and nothing from before', () => {
  const root = tempFolder(join(tmpdir(), 'triage-'));
  mkdirSync(join(root, 'p'), { recursive: true });
  writeFileSync(join(root, 'p', 's1.jsonl'), [
    { timestamp: '2026-09-30T08:00:00.000Z', type: 'user', message: { content: 'before' } },
    { timestamp: '2026-09-30T09:30:00.000Z', type: 'assistant', message: { content: [{ type: 'text', text: 'Done: I fixed the sidebar.' }, { type: 'tool_use', name: 'Edit' }] } },
    { timestamp: '2026-09-30T09:40:00.000Z', type: 'attachment' },
  ].map(row => JSON.stringify(row)).join('\n'));
  const settings = { ...base, chats: base.chats.map(row => (row.id === 'claude-code' ? { ...row, session_file: `${root}/*/{session}.jsonl` } : row)) };
  const later = laterMessages(settings, { input: { arrived: { source_id: 'claude-code:s1', at: '2026-09-30T09:00:00.000Z' } } });
  assert.equal(later, 'assistant: Done: I fixed the sidebar.');
  assert.equal(laterMessages(settings, { input: { arrived: { source_id: 'note-1' } } }), '');
});

test('a model row that keeps answering nothing gives way to the next row for the rest of the pass', async () => {
  const { runModels } = await import('../harness/triage-open-work.mjs');
  const settings = { ...base, triage: { ...base.triage, give_up_after: 2, models: [{ id: 'first', ai: 'claude' }, { id: 'second', ai: 'claude' }] } };
  const asked = [];
  const ask = runModels(settings, '/tmp', async (_, __, row) => { asked.push(row.id); return row.id === 'first' ? null : '{"outcome":"work"}'; });
  for (let i = 0; i < 4; i += 1) assert.equal(await ask({ system: 's', prompt: 'p' }), '{"outcome":"work"}');
  assert.deepEqual(asked, ['first', 'second', 'first', 'second', 'second', 'second']);
});


// The previous six positive automatic-pass fixtures remain in Git history. Their
// effects are no longer authorized, including exact-job reads, close/digest writes,
// attached-file and transcript reads, model calls and retries.
test('retired automatic triage refuses every old invocation before inspecting or acting on caller input', async () => {
  const untouched = new Proxy({}, { get() { assert.fail('retired triage inspected input'); }, ownKeys() { assert.fail('retired triage enumerated input'); } });
  for (const input of [undefined, untouched]) {
    await assert.rejects(runTriage(input), /Dedicated task taker retired/);
  }
});
