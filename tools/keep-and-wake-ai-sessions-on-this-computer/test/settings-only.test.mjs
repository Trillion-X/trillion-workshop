// Retirement regression: the old worker's settings writer and startup entry must refuse without effects.
// The pre-retirement settings writer tests remain in Git history; the old CLI no longer has a positive write case.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { start } from '../harness/wake-handlers/take-open-work.mjs';
const ENTRY = fileURLToPath(new URL('../harness/take-open-work-in-a-run.mjs', import.meta.url));
const read = name => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
const invoke = (args, input, home) => spawnSync(process.execPath, [ENTRY, ...args], {
  input, encoding: 'utf8', timeout: 5000, env: {...process.env, HOME:home},
});
const fixture = t => {
  const home = mkdtempSync(join(tmpdir(), 'retired-task-taker-'));
  t.after(() => rmSync(home, {recursive:true,force:true}));
  return home;
};
test('the old settings-only command refuses valid and malformed requests and never creates its old config', t => {
  const home = fixture(t);
  for (const input of [JSON.stringify({settings:{computer_name:'fixture', chosen_ai:'codex'},expected_sha256:'0'.repeat(64)}), '{private_fixture_value', '']) {
    const child = invoke(['--keep-settings-only','--home',home],input,home);
    assert.equal(child.error, undefined);
    assert.equal(child.status, 2);
    assert.deepEqual(JSON.parse(child.stdout), {
      kept:false, outcome:'not_changed', code:'retired_task_taker',
      reason:'Dedicated task taker retired; the actual requesting AI owns its work.',worker_started:false,
    });
    assert.deepEqual(readdirSync(home), []);
    assert.ok(!child.stdout.includes('private_fixture_value'));
  }
});
test('the old worker launch command refuses before creating settings or reading credentials', t => {
  const home = fixture(t);
  const child = invoke(['--home',home,'--program','must-not-start','--work',home],JSON.stringify({settings:{chosen_ai:'codex'},logins:[{name:'must-not-read'}]}),home);
  assert.equal(child.error, undefined);
  assert.equal(child.status, 2);
  assert.match(child.stderr,/Dedicated task taker retired/);
  assert.deepEqual(readdirSync(home), []);
});
test('the old entry leaves historical settings, claims and receipts byte-for-byte intact', t => {
  const home = fixture(t);
  const folder = join(home,'.trillion','take-open-work');
  mkdirSync(folder,{recursive:true});
  const files = {'take-open-work.computer.json':'{"chosen_ai":"historical"}\n','started.json':'{"claim":"old"}\n','resting.json':'{"receipt":"old"}\n'};
  for (const [name,data] of Object.entries(files)) writeFileSync(join(folder,name),data);
  const child = invoke(['--keep-settings-only','--home',home],JSON.stringify({settings:{chosen_ai:'replacement'},expected_sha256:'0'.repeat(64)}),home);
  assert.equal(child.status,2);
  assert.deepEqual(readdirSync(folder).sort(), Object.keys(files).sort());
  for (const [name,data] of Object.entries(files)) assert.equal(readFileSync(join(folder,name),'utf8'),data);
  assert.equal(existsSync(join(folder,'take-open-work.computer.json.write-lock')),false);
});
test('a stale direct helper invocation cannot start the retired timer',()=>{
  assert.throws(()=>start({rules:{},log:()=>{throw new Error('unexpected effect')}}),/Dedicated task taker retired/);
});
test('the registry removes exactly the retired tool and legacy wake while preserving unrelated routes',()=>{
  const rows=read('../what-this-tool-does-and-how-to-run-it.json').records.map(r=>r.payload.id);
  assert.ok(!rows.includes('tool:take-given-tasks-on-this-computer'));
  for(const id of ['tool:manage-harness','tool:set-up-account-hooks-in-an-ai-app-on-this-computer','tool:connect-an-ai-app-on-this-computer-to-my-account','tool:start-a-codex-run-on-this-computer','tool:read-a-codex-run-on-this-computer','tool:cancel-a-codex-run-on-this-computer','tool:manage-claude-cloud-sessions','tool:find-stopped-ai-chats-on-this-computer']) assert.ok(rows.includes(id), id);
  const handlers=read('../harness/wake-sessions.json').handlers;
  assert.deepEqual(handlers,['./wake-handlers/keep-every-message.mjs','./wake-handlers/keep-web-chats.mjs','../../run-on-a-persons-computer/read-this-computer.mjs','../../run-on-a-persons-computer/report-progress.mjs','../../run-on-a-persons-computer/watch-this-mac.mjs','../../run-on-a-persons-computer/mac-tools.mjs']);
});

test('the retired tool has no executable package closure; unrelated shared closures remain',()=>{
  const map=read('../../../package-files.json');
  assert.ok(!Object.hasOwn(map,'tool:take-given-tasks-on-this-computer'));
  for(const id of ['tool:find-stopped-ai-chats-on-this-computer','tool:answer-the-calendar-page-route','tool:render-an-edit']) {
    assert.ok(Array.isArray(map[id]) && map[id].some(row=>row.package==='keep-and-wake-ai-sessions-on-this-computer'),id);
  }
});
