import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as renderer from '../do-work/start-a-computer.mjs';
import { withSlots } from '../do-work/render-what-a-computer-runs.mjs';
import { inspectEngine } from '../do-work/contained-ssh-worker.mjs';
import { checkedOwnerInput } from '../do-work/contained-row-owner.mjs';

const old = 'a'.repeat(40), hash = '1'.repeat(64), invocation = 'a'.repeat(32);
const rendererCommit = 'cd412189c5a1a2720305752170beaf90f79e57fe';
const fixedCheck = `curl -s -m 5 http://{listen}/readyz | grep -q '"all_running":true'`;
const publicScope = { kind: 'engine-slot', unit: 'engine.service' };
const row = () => ({ name: 'example-box', address: '192.0.2.7', runs: { rendered_from_workshop: 'b'.repeat(40), units: [
  { unit: 'engine.service', template: 'tools/keep-an-engine-on-a-computer/serve-computer.service', user: 'engine', builds: '/srv/engine/builds', program: 'engine',
    source: { commit: old, prebuilt: { blake3: hash } }, slots: { a: { health_listen: '127.0.0.1:8001' }, b: { health_listen: '127.0.0.1:8002' } },
    files: [{ path: '/etc/example/product-settings.json', text: '{"kept":true}\n' }], switch_check_command: fixedCheck,
    settings: { doors: [{ accepts_hosts: ['engine.example.test'] }] } },
] } });
const request = () => ({ machine: { address: '192.0.2.7' }, computer_row: row(), scope: { ...publicScope, rollback: { commit: old, prebuilt: { blake3: hash } } } });

function host({ both = false, none = false, badHash = false, drift = false, fileDrift = false, fileMissing = false, fileUnreadable = false, fileDriftDuring = false, fileUnreadableDuring = false } = {}) {
  const commands = [], reads = new Map();
  let fileReads = 0;
  const run = async (_machine, command, input) => {
    commands.push(command);
    if (command === 'while IFS= read -r p; do if [ -f "$p" ]; then sha256sum -- "$p"; fi; done') {
      assert.equal(input, '/etc/example/product-settings.json\n');
      fileReads++;
      if (fileUnreadable || (fileUnreadableDuring && fileReads > 1)) throw new Error('synthetic file read refusal');
      if (fileMissing) return '';
      return `${createHash('sha256').update(fileDrift || (fileDriftDuring && fileReads > 1) ? 'different' : row().runs.units[0].files[0].text).digest('hex')}  /etc/example/product-settings.json\n`;
    }
    const unit = /'([^']+\.service)'$/.exec(command)?.[1];
    if (command.startsWith('systemctl show ') && unit) {
      const count = (reads.get(unit) ?? 0) + 1; reads.set(unit, count);
      const active = !none && (unit === 'engine-a.service' || both), changed = drift && count >= 3 && unit === 'engine-a.service';
      return Object.entries({ Id: unit, LoadState: 'loaded', ActiveState: active ? 'active' : 'inactive', SubState: active ? 'running' : 'dead',
        UnitFileState: active ? 'enabled' : 'disabled', MainPID: active ? 21 : 0, InvocationID: active ? changed ? 'b'.repeat(32) : invocation : '',
        NeedDaemonReload: 'no', Job: 0 }).map(([key, value]) => `${key}=${value}`).join('\n');
    }
    if (command.startsWith('readlink -- ')) return old;
    if (command.startsWith('test -x ') && command.includes('b3sum --no-names')) return badHash ? '2'.repeat(64) : hash;
    if (command === 'readlink -f -- /proc/21/exe') return `/srv/engine/builds/${old}/engine`;
    assert.fail(`Inspection attempted an undeclared host command: ${command}`);
  };
  return { commands, run };
}

test('read-only discovery returns the observed incumbent and hashes both resident executables without a write', async () => {
  const h = host(), result = await inspectEngine(request(), { renderer, withSlots, run: h.run });
  assert.equal(result.inspected, true); assert.equal(result.changed, false); assert.equal(result.matches, true);
  assert.deepEqual(result.incumbent, { unit: 'engine-a.service', pid: 21, invocation });
  assert.deepEqual(result.slots.map(slot => [slot.selection, slot.blake3]), [[old, hash], [old, hash]]);
  assert.deepEqual(result.files, { paths: ['/etc/example/product-settings.json'], matches: true });
  assert.ok(h.commands.every(command => /^(systemctl show |readlink |test -x |while IFS= read )/.test(command)));
  assert.ok(h.commands.every(command => !command.includes(fixedCheck)));
});

test('owned-file drift, absence and read failure cannot produce a discovered incumbent', async t => {
  for (const option of [{ fileDrift: true }, { fileMissing: true }, { fileDriftDuring: true }]) await t.test(JSON.stringify(option), async () => {
    const h = host(option), result = await inspectEngine(request(), { renderer, withSlots, run: h.run });
    assert.equal(result.files.matches, false); assert.equal(result.matches, false); assert.equal(result.incumbent, null);
  });
  await t.test('unreadable', async () => {
    const h = host({ fileUnreadable: true });
    await assert.rejects(inspectEngine(request(), { renderer, withSlots, run: h.run }), /file read refusal/);
  });
  await t.test('unreadable during observation', async () => {
    const h = host({ fileUnreadableDuring: true });
    await assert.rejects(inspectEngine(request(), { renderer, withSlots, run: h.run }), /file read refusal/);
  });
});

test('an absent or ambiguous incumbent, bad executable or captured PID mismatch cannot become an apply identity', async t => {
  for (const option of [{ both: true }, { none: true }, { badHash: true }, { wrongPid: true }]) await t.test(JSON.stringify(option), async () => {
    const h = host(option), asked = request();
    if (option.wrongPid) asked.scope.incumbent = { unit: 'engine-a.service', pid: 22, invocation };
    const result = await inspectEngine(asked, { renderer, withSlots, run: h.run });
    assert.equal(result.matches, false); assert.equal(result.incumbent, null);
  });
});

test('the final joint slot observation rejects an invocation change after the first slot was read', async () => {
  const h = host({ drift: true });
  await assert.rejects(inspectEngine(request(), { renderer, withSlots, run: h.run }), /changed during the read-only observation/);
});

test('missing incumbent is admitted only by the explicit read-only parser and owner inspect operation', () => {
  assert.deepEqual(renderer.readEngineInspectionScope(publicScope), publicScope);
  assert.throws(() => renderer.readEngineScope(publicScope), /incumbent/);
  for (const incumbent of [null, {}, { unit: 'engine-a.service', pid: 21, invocation: '0'.repeat(32) }]) {
    assert.throws(() => renderer.readEngineInspectionScope({ ...publicScope, incumbent }), /incumbent/);
  }
  const input = { operation: 'inspect', credential_name: 'synthetic-row', ssh_credential_name: 'synthetic-ssh', host: { ssh_port: 22, admin_user: 'root', host_key: 'ssh-ed25519 AAAA' },
    renderer_commit: rendererCommit, baseline_commit: 'b'.repeat(40), source_bundle: '/synthetic/bundle', source_identity: `1f:${'3'.repeat(64)}`,
    request: { computer: 'example-box', workshop_commit: rendererCommit, scope: publicScope } };
  assert.equal(checkedOwnerInput(input), input);
  for (const operation of ['plan', 'apply']) assert.throws(() => checkedOwnerInput({ ...input, operation }), /incumbent/);
  assert.throws(() => checkedOwnerInput({ ...input, request: { ...input.request, edits: [{ at: 'runs.units', to: [] }] } }), /no edits/);
  assert.throws(() => checkedOwnerInput({ ...input, request: { ...input.request, links: {} } }), /no page links/);
});

test('request hydration cannot turn a discovery request into a mutable request', t => {
  const folder = mkdtempSync(join(tmpdir(), 'engine-inspection-')); t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'row'));
  writeFileSync(join(folder, 'row', 'computer.json'), JSON.stringify(row()));
  const file = join(folder, 'request.json'); writeFileSync(file, JSON.stringify({ machine: request().machine, computer_row_file: './row/computer.json', scope: request().scope }));
  assert.throws(() => renderer.readRequest(file), /incumbent/);
  const observed = renderer.readRequest(file, { inspection: true });
  assert.deepEqual(observed.computer_row, row()); assert.equal(observed.scope.incumbent, undefined);
  assert.throws(() => renderer.engineScopeForEdit(row(), row(), observed.scope), /incumbent/);
});

test('unchanged plain files and the fixed readiness contract do not permit hooks, custom commands or row edits', () => {
  const before = row(), after = structuredClone(before), scope = { ...publicScope, incumbent: { unit: 'engine-a.service', pid: 21, invocation } };
  after.runs.units[0].source = { commit: 'c'.repeat(40), prebuilt: { blake3: '2'.repeat(64) } };
  assert.deepEqual(renderer.engineScopeForEdit(before, after, scope).rollback, before.runs.units[0].source);
  const changed = structuredClone(after); changed.runs.units[0].files[0].text = 'different';
  assert.throws(() => renderer.engineScopeForEdit(before, changed, scope), /just the selected unit/);
  for (const field of ['then', 'check', 'binary', 'secret_vault_key']) {
    const unsafe = row(); unsafe.runs.units[0].files[0][field] = field === 'then' ? ['touch /tmp/unsafe'] : 'unsafe';
    assert.throws(() => renderer.engineScopeSiteFile(unsafe, scope), /plain owned text files/);
  }
  const unsafe = row(); unsafe.runs.units[0].switch_check_command = 'touch /tmp/unsafe';
  assert.throws(() => renderer.engineScopeSiteFile(unsafe, scope), /custom switch command/);
});

test('readiness budgets are bounded and validated before any host command or staging', async t => {
  for (const value of ['120', null, 0, -1, 1.5, 1000000000, Number.NaN]) {
    for (const field of ['switch_check_seconds', 'health.wait_seconds']) await t.test(`${field}=${String(value)}`, async () => {
      const asked = request(), engine = asked.computer_row.runs.units[0], h = host();
      if (field === 'health.wait_seconds') engine.health = { wait_seconds: value }; else engine.switch_check_seconds = value;
      await assert.rejects(inspectEngine(asked, { renderer, withSlots, run: h.run }), /readiness budget/);
      assert.equal(h.commands.length, 0);
    });
  }
  const tooLong = request(), engine = tooLong.computer_row.runs.units[0]; engine.health = { wait_seconds: 200 }; engine.switch_check_seconds = 200;
  const h = host(); await assert.rejects(inspectEngine(tooLong, { renderer, withSlots, run: h.run }), /300 seconds/); assert.equal(h.commands.length, 0);
});
