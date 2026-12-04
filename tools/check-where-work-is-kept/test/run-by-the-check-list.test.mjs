// The guard that wires this judge, from tools/check-every-tool-call's own guards list, run by its `check_switches.py run`
// the way a repository's hook starts it, with no list reader at all: a Write to /tmp is refused in the judge's words (exit 2),
// a Write to the repository's source and an ordinary command pass in silence, and a judge that cannot run refuses
// nothing (failure_policy is not "deny").
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const RUNNER = resolve(import.meta.dirname, '..', '..', 'check-every-tool-call', 'do-work', 'check_switches.py');
const GUARDS = resolve(import.meta.dirname, '..', '..', 'check-every-tool-call', 'read-data', 'guards.json');
const GUARD = JSON.parse(readFileSync(GUARDS, 'utf8')).guards.find((one) => one.workshop_run.some((part) => part.includes('check-where-work-is-kept')));

function settings(t) {
  const folder = tempFolder(join(tmpdir(), 'check-where-work-is-kept-settings-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  // No list reader is declared: the guard comes from the runner's own list, as in a session with no database.
  const file = join(folder, 'check-list.json');
  writeFileSync(file, JSON.stringify({
    rows_from: { command_from: { env: 'UNSET_SYNTHETIC_LIST_READER' }, page: 100, timeout_seconds: 5 },
    types: [{ type: 'record:example-check', id_prefix: 'record:example-check:' }],
    guards_list: GUARDS,
    field: 'on', off_value: 'Off', detail_fields: ['why_off'],
    snapshot: { file: 'check-switches.json', refresh_seconds: 60 },
    honour_off: false, harness: 'claude', scope: 'every-repository',
  }));
  return { file, state: join(folder, 'state') };
}

async function call(where, event, home) {
  const child = spawn('python3', [RUNNER, 'run', where.file], {
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'CLAUDE_PROJECT_DIR')),
      HOME: home, CHECK_LIST_STATE: where.state },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', ...event }));
  const status = await new Promise((done) => child.on('close', done));
  return { status, stdout, stderr };
}

function checkout(t, home) {
  // A checkout of a repository the row's rules declare, so its source passes.
  const root = join(home, 'code', 'trillion-workshop');
  mkdirSync(join(root, 'tools'), { recursive: true });
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/Trillion-X/trillion-workshop.git']);
  writeFileSync(join(root, 'tools', 'reader.mjs'), 'x\n');
  execFileSync('git', ['-C', root, 'add', '.']);
  return root;
}

test("the runner's listed guard: a Write to /tmp is refused naming the list and the row to keep; source passes", async (t) => {
  const definition = GUARD;
  assert.deepEqual(definition.on, [{ harness: 'claude', event: 'PreToolUse', tools: 'Write|Edit|Bash', scope: 'every-repository' }]);
  assert.notEqual(definition.failure_policy, 'deny');
  const home = tempFolder(join(tmpdir(), 'check-where-work-is-kept-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = checkout(t, home);
  const where = settings(t);
  const refused = await call(where, { cwd: root, tool_name: 'Write', tool_input: { file_path: '/tmp/plan.md', content: 'the plan' } }, home);
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /never onto disk/);
  // The rules name list:notes for /tmp and define no list:notes, so the refusal names the default list.
  assert.match(refused.stderr, /Keep it in list:agent-memories instead, as the person's own row: \{"id":"record:agent-memory:plan","type":"record:agent-memory"/);
  const memory = await call(where, { cwd: root, tool_name: 'Bash', tool_input: { command: 'echo remember > ~/.claude/projects/x/memory/MEMORY.md' } }, home);
  assert.equal(memory.status, 2, memory.stderr);
  assert.match(memory.stderr, /the copy of list:agent-memories that the list-copy sync writes/);
  for (const event of [
    { cwd: root, tool_name: 'Write', tool_input: { file_path: join(root, 'tools', 'reader.mjs'), content: 'y\n' } },
    { cwd: root, tool_name: 'Edit', tool_input: { file_path: join(root, 'tools', 'reader.mjs'), old_string: 'x', new_string: 'y' } },
    { cwd: root, tool_name: 'Bash', tool_input: { command: 'mkdir -p .git/scratch && git status > .git/scratch/status.txt 2>/dev/null' } },
    { cwd: root, tool_name: 'Read', tool_input: { file_path: '/tmp/anything' } },
  ]) {
    const passed = await call(where, event, home);
    assert.equal(passed.status, 0, `${JSON.stringify(event)}: ${passed.stderr}`);
  }
});
