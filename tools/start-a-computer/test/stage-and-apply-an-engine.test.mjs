// The real parent and child owners share a simulated host and row store. Immutable transfer bytes are checked here; the
// shell's no-clobber publication and temporary-file cleanup are exercised separately by stage-a-prebuilt-program.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blake3 } from '@noble/hashes/blake3.js';
import { applyARow, checkApplyProtocol } from '../do-work/apply-a-computer-row.mjs';
import { applyAComputerRow, checkScopedEngine, computerRowApplyFailure, computerRowApplyReceipt, planScopedEngine, prepareScopedEngine, readRequest, ROW_ENGINE_PREBUILT_PROTOCOL } from '../do-work/start-a-computer.mjs';
import { renderWhatItRuns, withSlots } from '../do-work/render-what-a-computer-runs.mjs';

const hash = bytes => Buffer.from(blake3(bytes)).toString('hex');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const oldBytes = Buffer.from('incumbent executable'), nextBytes = Buffer.from('candidate executable'), earlierBytes = Buffer.from('older standby executable');
const old = { commit: '1'.repeat(40), prebuilt: { blake3: hash(oldBytes) } };
const next = { commit: '2'.repeat(40), prebuilt: { blake3: hash(nextBytes) } };
const earlier = { commit: '0'.repeat(40), prebuilt: { blake3: hash(earlierBytes) } };
const a = 'example-a.service', b = 'example-b.service', address = '192.0.2.9', invocation = 'a'.repeat(32);
const engine = {
  unit: 'example.service', template: 'tools/keep-an-engine-on-a-computer/serve-computer.service', description: 'Example', user: 'example',
  state: '/var/lib/example', builds: '/var/lib/example/builds', program: 'engine', current: 'current', writable: '/var/lib/example',
  settings_file: '/etc/example/settings.json', settings: { listen: '127.0.0.1:7199', doors: [{ accepts_hosts: ['page.example.test'] }] },
  health: { wait_seconds: 5 }, source: old,
  slots: { a: { 'settings.listen': '127.0.0.1:7199', health_listen: '127.0.0.1:7199' }, b: { 'settings.listen': '127.0.0.1:7198', health_listen: '127.0.0.1:7198' } },
};
const initial = { name: 'example-box', address, runs: { rendered_from_workshop: '3'.repeat(40), units: [engine,
  { unit: 'caddy.service', prepare: 'tools/keep-a-caddy-front-door-on-a-computer/prepare-a-caddy-site.mjs', site: {
    site_file: 'single-name-front-door', door_host: 'page.example.test', engine_paths: ['/.well-known/oauth-protected-resource'],
    engine_routes: ['tools/keep-an-engine-on-a-computer/caddy-route-engine.caddy'], pools: { engine: { listen: ['127.0.0.1:7199', '127.0.0.1:7198'] } },
  } },
  { unit: 'auth.service', source: { commit: '9'.repeat(40) }, settings: { kept: 'the freshly deployed auth row' } },
] } };
const scope = { kind: 'engine-slot', unit: engine.unit, incumbent: { unit: a, pid: 101, invocation } };
const wanted = { computer: initial.name, workshop_commit: '4'.repeat(40), scope, edits: [
  { at: 'runs.units[unit=example.service].source.commit', from: old.commit, to: next.commit },
  { at: 'runs.units[unit=example.service].source.prebuilt.blake3', from: old.prebuilt.blake3, to: next.prebuilt.blake3 },
] };
const copied = value => structuredClone(value);
const failed = (message, code = 2) => Object.assign(new Error(message), { code });

function fixture(t, options = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'stage-engine-')), store = join(folder, 'built');
  mkdirSync(store); writeFileSync(join(store, next.prebuilt.blake3), nextBytes);
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const f = { events: [], commands: [], writes: [], row: copied(initial), version: 1, loss: null, child: null,
    artifacts: new Map([[old.commit, oldBytes], [earlier.commit, earlierBytes]]),
    slots: { [a]: { pid: 101, invocation, enabled: true, selection: old.commit, executing: old.commit },
      [b]: { pid: 0, invocation: '', enabled: false, selection: options.absent ? null : earlier.commit, executing: null } },
    rendered: Object.fromEntries(renderWhatItRuns(withSlots({ units: [engine] })).map(({ path, text }) => [path, text])),
  };
  if (options.ownedMetadata) {
    Object.assign(f.row.runs.units[0], { files: [{ path: '/etc/example/product-settings.json', text: '{"kept":true}\n' }],
      switch_check_command: `curl -s -m 5 http://{listen}/readyz | grep -q '"all_running":true'`, switch_check_seconds: 5 });
    f.rendered = Object.fromEntries(renderWhatItRuns(withSlots({ units: [f.row.runs.units[0]] })).map(({ path, text }) => [path, text]));
  }
  const event = async name => { f.events.push(name); await options.on?.(name, f); };
  const file = commit => `${engine.builds}/${commit}/${engine.program}`;
  const stateOf = unit => {
    const s = f.slots[unit];
    return Object.entries({ Id: unit, LoadState: 'loaded', ActiveState: s.pid ? 'active' : 'inactive', SubState: s.pid ? 'running' : 'dead',
      UnitFileState: s.enabled ? 'enabled' : 'disabled', MainPID: s.pid, InvocationID: s.invocation, NeedDaemonReload: 'no', Job: 0,
      FragmentPath: `/etc/systemd/system/${unit}`, DropInPaths: '', ...s.controls,
    }).map(([key, value]) => `${key}=${value}`).join('\n');
  };
  const run = async (_, command, input) => {
    f.commands.push(command);
    const named = /^systemctl show -p Id .* '([^']+)'$/.exec(command)?.[1];
    if (named) { await event('slot-read'); return stateOf(named); }
    if (command.startsWith('while IFS= read')) {
      await event('render-read');
      return input.trim().split('\n').filter(path => f.rendered[path] !== undefined).map(path => `${sha(f.rendered[path])}  ${path}\n`).join('');
    }
    if (command.startsWith('if [ -f ')) {
      const path = command.split("'")[1];
      await event('settings-read');
      assert.ok(['/etc/example/settings-a.json', '/etc/example/settings-b.json'].includes(path));
      if (!Object.hasOwn(f.rendered, path)) throw failed('absent', 3);
      return f.rendered[path];
    }
    if (command.startsWith('if [ -L ')) { await event('selection-read'); return f.slots[b].selection ?? ''; }
    const selected = /^readlink -- '.*\/current-([ab])'$/.exec(command)?.[1];
    if (selected) return f.slots[selected === 'a' ? a : b].selection ?? '';
    if (command.startsWith('test -x ') && command.includes('b3sum --no-names')) {
      const commit = /\/([0-9a-f]{40})\/engine/.exec(command)?.[1];
      await event('artifact-read');
      if (!f.artifacts.has(commit)) throw failed('resident absent');
      return hash(f.artifacts.get(commit));
    }
    const pid = /^readlink -f -- \/proc\/(\d+)\/exe$/.exec(command)?.[1];
    if (pid) { const s = Object.values(f.slots).find(s => s.pid === Number(pid)); assert.ok(s); return file(s.executing); }
    if (command.startsWith('systemctl show -p MemoryCurrent')) return '104857600';
    if (command.startsWith('cat ') && command.includes('start-peak-bytes')) return '';
    if (command.startsWith("awk '/^MemAvailable:")) {
      await event(f.events.includes('child') ? 'child-headroom' : 'parent-headroom');
      return options.memoryAlways || (options.memoryAtChild && f.events.includes('child')) ? '0' : '1000000000';
    }
    if (command.startsWith('command -v zstd')) throw failed('no zstd in fixture', 3);
    if (command.startsWith('[ -d ') && command.includes('sha256sum')) {
      if (!f.artifacts.has(next.commit)) throw failed('not resident', 3);
      if (sha(f.artifacts.get(next.commit)) !== sha(nextBytes)) throw failed('published bytes conflict');
      return '';
    }
    if (command.startsWith('set -e; [ -d ') && command.includes('.stage.XXXXXX')) {
      assert.deepEqual(Buffer.from(input), nextBytes);
      assert.equal(f.writes.length, 0); assert.equal(f.slots[b].pid, 0); assert.equal(f.slots[b].enabled, false);
      f.artifacts.set(next.commit, Buffer.from(input)); await event('stage'); return '';
    }
    if (command.startsWith('set -e; [ "$(systemctl show')) {
      const target = /ln -s -- '([0-9a-f]{40})'/.exec(command)?.[1] ?? null;
      const phase = target === next.commit ? 'select' : 'restore';
      assert.equal(f.slots[b].pid, 0); assert.equal(f.slots[b].enabled, false);
      if (f.slots[b].selection === null) assert.match(command, /\[ ! -e .*current-b/);
      else assert.ok(command.includes(`= '${f.slots[b].selection}'`), 'selection compare-and-set names the observed prior commit');
      f.slots[b].selection = target; await event(phase);
      if (options.lostPhase === phase) throw failed('lost command acknowledgement', 255);
      return '';
    }
    if (command === `systemctl start '${b}'`) {
      assert.equal(f.slots[a].pid, 101); assert.equal(f.slots[b].selection, next.commit);
      f.slots[b].pid = 202; f.slots[b].invocation = 'b'.repeat(32); f.slots[b].executing = f.slots[b].selection;
      await event('start'); if (options.lostPhase === 'start') throw failed('lost start acknowledgement', 255); return '';
    }
    if (command.startsWith('curl --fail')) {
      await event('ready');
      if (options.badReady === 'timeout') throw failed('readiness timeout');
      return JSON.stringify({ release_commit: options.badReady === 'commit' ? old.commit : next.commit, draining: options.badReady === 'draining',
        ...(options.ownedMetadata && (options.badReady === 'misplaced'
          ? { all_running: true }
          : { kept_running: { all_running: options.badReady !== 'all_running' } })) });
    }
    if (command === `systemctl stop '${b}'`) {
      f.slots[b].pid = 0; await event('stop'); if (options.lostPhase === 'stop') throw failed('lost stop acknowledgement', 255); return '';
    }
    if (command === `systemctl enable '${b}' >/dev/null 2>&1`) {
      f.slots[b].enabled = true; await event('enable'); if (options.lostPhase === 'enable') throw failed('lost enable acknowledgement', 255); return '';
    }
    if (command === `systemctl disable --now '${a}' >/dev/null 2>&1`) {
      assert.equal(f.slots[b].enabled, true); f.slots[a].pid = 0; f.slots[a].enabled = false;
      await event('retire'); if (options.lostPhase === 'retire') throw failed('lost retire acknowledgement', 255); return '';
    }
    assert.fail(`undeclared host action: ${command}`);
  };
  f.hold = { holder: { since: new Date(0).toISOString() }, retaken: [], get effectsLost() { return f.loss; },
    async beginEffects() { await event('begin-effects'); await this.check(); },
    async check() { await event('hold-check'); if (f.loss) throw Object.assign(new Error('hold continuity lost'), { exit: 3, row_hold_lost_after_effects: true, hold_loss: f.loss }); },
    async release() { await event('release'); },
  };
  f.deps = {
    targets: { machines: { [address]: { ssh: { known_hosts: '/fixture-hosts', identity_file: '/fixture-id' } } }, probe: { stop_after_ms: 0 } },
    store: { read: async () => { await event('row-read'); return { computer: copied(f.row), rowVersion: f.version }; },
      write: async (_, row) => { f.row = copied(row); f.writes.push(copied(row)); await event(f.writes.length === 1 ? 'cas' : 'row-rollback'); return { read_back_equal: true }; } },
    holdRow: async () => { await event('hold'); return f.hold; },
    heldValues: () => assert.fail('scoped apply asks no held values'), addressesOf: () => assert.fail('scoped apply asks no DNS'),
    isAncestor: async () => true, commitIsIn: async () => true, programBytes: async () => null, now: Date.now, sleep: async () => {}, runFolder: () => join(folder, 'apply'),
    archive: async (_, tree) => { mkdirSync(tree, { recursive: true }); await event('archive'); },
    checkApplyProtocol: async () => ({ ROW_ENGINE_PREBUILT_PROTOCOL: options.oldRenderer ? undefined : ROW_ENGINE_PREBUILT_PROTOCOL, readRequest,
      planScopedEngine: request => planScopedEngine(request, { run }),
      prepareScopedEngine: request => prepareScopedEngine(request, { run, store }), checkScopedEngine: async request => { await event('preflight'); return checkScopedEngine(request, { run }); } }),
    startProbe: async () => {
      await event('probe'); if (options.missingProbe) throw failed('probe not admitted');
      return { stop: async () => { await event('probe-stop'); return { started: new Date(0).toISOString(), stopped: new Date(1).toISOString(), sent: 1, ok: 1, failed: 0, retried: 0, slow: 0, resource_checked: 1 }; } };
    },
    runApply: async ({ requestFile }) => {
      await event('child');
      let report;
      try { report = { exit: 0, receipt: computerRowApplyReceipt(await applyAComputerRow(readRequest(requestFile), { run, wait: async () => {} })) }; }
      catch (error) { report = { exit: error.exit ?? 1, receipt: computerRowApplyFailure(error) }; }
      options.receipt?.(report);
      f.child = report; await event('child-result'); return report;
    },
  };
  f.apply = (flags = { stagePrebuilt: true }, request = wanted) => applyARow(copied(request), flags, f.deps);
  return f;
}

const retained = f => { assert.deepEqual(f.row, initial); assert.equal(f.slots[a].pid, 101); assert.equal(f.slots[a].enabled, true); };
const noSwitch = f => assert.ok(!f.events.some(event => ['select', 'start', 'enable', 'retire'].includes(event)));
const nextRow = () => { const row = copied(initial); row.runs.units[0].source = copied(next); return row; };
const loss = { lost_at: '2026-12-05T00:00:00.000Z', cause: 'fixture transport loss' };

test('scoped release preserves and verifies owned text while enforcing the existing all_running readiness contract', async t => {
  const f = fixture(t, { ownedMetadata: true }), before = copied(f.row);
  const { code, summary } = await f.apply();
  const expected = copied(before); expected.runs.units[0].source = copied(next);
  assert.equal(code, 0); assert.deepEqual(f.row, expected); assert.deepEqual(f.child.receipt.written, []);
  assert.equal(f.rendered['/etc/example/product-settings.json'], before.runs.units[0].files[0].text);
  assert.ok(f.commands.every(command => !command.includes('grep -q')));
});

test('owned-file drift prevents staging and all_running failure retains the incumbent and restores the row', async t => {
  await t.test('oversized readiness budget', async t => {
    const f = fixture(t, { ownedMetadata: true }); f.row.runs.units[0].switch_check_seconds = 1000000000;
    await assert.rejects(f.apply(), /readiness budget/);
    assert.equal(f.commands.length, 0); assert.equal(f.writes.length, 0); assert.ok(!f.events.includes('stage'));
  });
  await t.test('settings drift', async t => {
    const f = fixture(t, { ownedMetadata: true }); f.rendered['/etc/example/product-settings.json'] = 'drift';
    await assert.rejects(f.apply(), /existing rendered files differ/);
    assert.equal(f.writes.length, 0); assert.ok(!f.events.includes('stage')); noSwitch(f);
  });
  for (const badReady of ['all_running', 'misplaced']) await t.test(badReady, async t => {
    const f = fixture(t, { ownedMetadata: true, badReady }), before = copied(f.row);
    const { code, summary } = await f.apply();
    assert.equal(code, 1); assert.equal(summary.row_put_back, true);
    assert.deepEqual(f.row, before); assert.equal(f.slots[a].pid, 101); assert.equal(f.slots[a].enabled, true);
    assert.ok(!f.events.includes('retire')); assert.equal(f.slots[b].pid, 0);
  });
});

test('staged apply preserves older or absent standby history, whole renderer, auth and every unrelated field', async t => {
  for (const absent of [false, true]) await t.test(absent ? 'absent standby selection' : 'older valid standby selection', async t => {
    const f = fixture(t, { absent });
    const { code, summary } = await f.apply();
    assert.equal(code, 0); assert.deepEqual(f.row, nextRow()); assert.equal(f.writes.length, 1);
    assert.equal(f.slots[a].pid, 0); assert.equal(f.slots[b].pid, 202); assert.equal(f.slots[b].selection, next.commit);
    assert.deepEqual(summary.prebuilt_preparation.previous_selection, absent ? null : { commit: earlier.commit, blake3: earlier.prebuilt.blake3 });
    assert.deepEqual(summary.engine_scope.prebuilt_preparation, summary.prebuilt_preparation);
    const trace = f.events.filter(event => ['hold', 'stage', 'probe', 'begin-effects', 'cas', 'child', 'child-headroom', 'select', 'start', 'ready', 'enable', 'retire', 'release'].includes(event));
    assert.deepEqual(trace, ['hold', 'stage', 'probe', 'begin-effects', 'cas', 'child', 'child-headroom', 'select', 'start', 'ready', 'enable', 'retire', 'release']);
    assert.equal(f.artifacts.get(next.commit).equals(nextBytes), true);
  });
});

test('staging is explicit, real-apply-only and admitted by the renderer before any stage or row write', async t => {
  for (const kind of ['ordinary', 'dry-run', 'plan', 'old renderer', 'no hold', 'default']) await t.test(kind, async t => {
    const f = fixture(t, { oldRenderer: kind === 'old renderer' }), request = copied(wanted);
    const flags = kind === 'default' ? {} : { stagePrebuilt: true, ...(kind === 'dry-run' ? { dryRun: true } : {}), ...(kind === 'plan' ? { plan: true } : {}) };
    if (kind === 'ordinary') delete request.scope;
    if (kind === 'no hold') delete f.deps.holdRow;
    await assert.rejects(f.apply(flags, request), /requires a real engine-slot|do not support held prebuilt|does not select the required resident/);
    retained(f); noSwitch(f); assert.equal(f.writes.length, 0); assert.ok(!f.events.includes('stage'));
  });
  for (const mode of ['--make', '--dry-run', '--plan']) {
    let error; try { execFileSync(process.execPath, [fileURLToPath(new URL('../do-work/apply-a-computer-row.mjs', import.meta.url)), '--stage-prebuilt', mode, '--targets', '/absent', '/absent'], { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { error = e; }
    assert.equal(error.status, 2); assert.match(error.stderr.toString(), /usage:/);
  }
});

test('staging, probe or prepared identity refusal before CAS leaves selections and services unchanged', async t => {
  const cases = ['probe', 'memory', 'standby running', 'standby enabled', 'bad old selection', 'incumbent drift', 'selection drift', 'artifact drift', 'render drift'];
  for (const kind of cases) await t.test(kind, async t => {
    const f = fixture(t, { missingProbe: kind === 'probe', memoryAlways: kind === 'memory', on: async (event, f) => {
      if (event === 'archive') {
        if (kind === 'standby running') f.slots[b].pid = 303;
        if (kind === 'standby enabled') f.slots[b].enabled = true;
        if (kind === 'bad old selection') f.slots[b].selection = '../outside';
      }
      if (event === 'stage') {
        if (kind === 'incumbent drift') f.slots[a].invocation = 'c'.repeat(32);
        if (kind === 'selection drift') f.slots[b].selection = old.commit;
        if (kind === 'artifact drift') f.artifacts.set(next.commit, oldBytes);
        if (kind === 'render drift') f.rendered[Object.keys(f.rendered)[0]] = 'unmanaged drift';
      }
    } });
    await assert.rejects(f.apply()); assert.deepEqual(f.row, initial); assert.equal(f.writes.length, 0); noSwitch(f);
    assert.equal(f.events.at(-1), 'release');
  });
});

test('a retake during immutable staging forces fresh row version and exact standby proof before CAS', async t => {
  for (const kind of ['unchanged', 'new version', 'changed row', 'changed selection at boundary']) await t.test(kind, async t => {
    const f = fixture(t, { on: async (event, f) => {
      if (event === 'stage') {
        f.hold.retaken.push({ lost_at: loss.lost_at, cause: loss.cause, retaken_at: '2026-12-05T00:00:01.000Z' });
        if (kind === 'new version') f.version++;
        if (kind === 'changed row') f.row.runs.units[2].settings.kept = 'another owner edit';
      }
      if (event === 'begin-effects' && kind === 'changed selection at boundary') f.slots[b].selection = old.commit;
    } });
    if (kind === 'unchanged') { assert.equal((await f.apply()).code, 0); assert.equal(f.writes.length, 1); }
    else { await assert.rejects(f.apply(), /row changed while|changed since preparation/); assert.equal(f.writes.length, 0); noSwitch(f); }
    assert.equal(f.events.filter(event => event === 'row-read').length, 2);
    assert.ok(f.artifacts.has(next.commit), 'unselected immutable bytes can remain after a refusal');
  });
});

test('a headroom refusal in the child emits a scoped pre-start receipt and rolls back only the row', async t => {
  const f = fixture(t, { memoryAtChild: true });
  const { code, summary } = await f.apply();
  assert.equal(code, 2); assert.equal(summary.apply_not_started, true); assert.equal(summary.row_put_back, true);
  assert.deepEqual(f.child.receipt.prebuilt_retained, summary.prebuilt_preparation);
  retained(f); noSwitch(f); assert.equal(f.slots[b].selection, earlier.commit); assert.equal(f.writes.length, 2);
});

test('known readiness failures restore the exact older or absent selection before row rollback', async t => {
  for (const badReady of ['timeout', 'commit', 'draining']) for (const absent of [false, true]) await t.test(`${badReady}, absent=${absent}`, async t => {
    const f = fixture(t, { badReady, absent });
    const { code, summary } = await f.apply();
    assert.equal(code, 1); assert.equal(summary.row_put_back, true); retained(f);
    assert.equal(f.slots[b].selection, absent ? null : earlier.commit); assert.equal(f.slots[b].pid, 0); assert.equal(f.slots[b].enabled, false);
    assert.deepEqual(f.child.receipt.slot_not_switched.prebuilt_restored, summary.prebuilt_preparation);
    assert.ok(f.events.indexOf('restore') < f.events.indexOf('row-rollback'));
    assert.ok(!f.events.includes('retire')); assert.ok(!f.events.includes('enable'));
  });
});

test('ambiguous selection, start, restore, enable or retire keeps the row and never blindly replays', async t => {
  for (const lostPhase of ['select', 'start', 'stop', 'restore', 'enable', 'retire']) await t.test(lostPhase, async t => {
    const f = fixture(t, { lostPhase, badReady: ['stop', 'restore'].includes(lostPhase) ? 'timeout' : undefined });
    const { code, summary } = await f.apply();
    assert.equal(code, 5); assert.equal(summary.apply_outcome, 'slot_switch_unconfirmed'); assert.deepEqual(f.row, nextRow()); assert.equal(f.writes.length, 1);
    assert.equal(f.events.filter(event => event === lostPhase).length, 1); assert.ok(!f.events.includes('row-rollback'));
    if (lostPhase === 'select' || lostPhase === 'start') assert.ok(!f.events.includes('restore'));
  });
});

test('changed candidate or third selection after a stop cannot authorize restoration or row undo', async t => {
  for (const kind of ['running', 'enabled', 'third selection', 'incumbent invocation']) await t.test(kind, async t => {
    const f = fixture(t, { badReady: 'timeout', on: async (event, f) => {
      if (event !== 'stop') return;
      if (kind === 'running') f.slots[b].pid = 303;
      if (kind === 'enabled') f.slots[b].enabled = true;
      if (kind === 'third selection') f.slots[b].selection = old.commit;
      if (kind === 'incumbent invocation') f.slots[a].invocation = 'c'.repeat(32);
    } });
    assert.equal((await f.apply()).code, 5); assert.deepEqual(f.row, nextRow()); assert.equal(f.writes.length, 1); assert.ok(!f.events.includes('restore'));
  });
});

test('staged failure receipts must carry the exact retained or restored preparation', async t => {
  for (const kind of ['missing restored', 'different hash', 'missing retained']) await t.test(kind, async t => {
    const f = fixture(t, { badReady: kind === 'missing retained' ? undefined : 'timeout', memoryAtChild: kind === 'missing retained', receipt: report => {
      if (kind === 'missing retained') delete report.receipt.prebuilt_retained;
      else if (kind === 'missing restored') delete report.receipt.slot_not_switched.prebuilt_restored;
      else report.receipt.slot_not_switched.prebuilt_restored.candidate.blake3 = 'f'.repeat(64);
    } });
    await assert.rejects(f.apply(), error => { assert.equal(error.apply_outcome, 'unknown_needs_readback'); return true; });
    assert.deepEqual(f.row, nextRow()); assert.equal(f.writes.length, 1);
  });
});

test('detected effect-phase hold loss prevents rollback and preserves a separate child result', async t => {
  for (const kind of ['before CAS', 'after CAS', 'after failed child', 'after successful child', 'probe finish']) await t.test(kind, async t => {
    const f = fixture(t, { badReady: kind === 'after failed child' ? 'timeout' : undefined, on: async (event, f) => {
      if ((kind === 'before CAS' && event === 'begin-effects') || (kind === 'after CAS' && event === 'cas') ||
          (kind.includes('child') && event === 'child-result') || (kind === 'probe finish' && event === 'probe-stop')) f.loss = loss;
    } });
    await assert.rejects(f.apply(), error => {
      if (kind === 'before CAS') assert.equal(error.apply_not_started, true);
      else { assert.equal(error.apply_outcome, 'row_hold_lost_after_effects'); assert.deepEqual(error.row_hold_loss, loss); assert.deepEqual(error.child_receipt, f.child?.receipt); }
      return true;
    });
    assert.equal(f.writes.length, kind === 'before CAS' ? 0 : 1); assert.ok(!f.events.includes('row-rollback'));
    if (kind === 'after CAS') { assert.ok(!f.events.includes('child')); noSwitch(f); }
    assert.equal(f.events.at(-1), 'release');
  });
});

test('a child preflight identity failure is unknown until its exact safe standby can be read back', async t => {
  const f = fixture(t, { on: async (event, f) => { if (event === 'child') f.slots[a].invocation = 'c'.repeat(32); } });
  await assert.rejects(f.apply(), error => { assert.equal(error.apply_outcome, 'unknown_needs_readback'); return true; });
  assert.deepEqual(f.row, nextRow()); assert.equal(f.writes.length, 1); noSwitch(f); assert.equal(f.child.receipt, undefined);
});

test('an old archived renderer cannot claim staged capability through its ordinary scope protocol', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'old-scope-renderer-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const entry = join(folder, 'tools/start-a-computer/do-work'); mkdirSync(entry, { recursive: true });
  writeFileSync(join(entry, 'start-a-computer.mjs'), 'export const ROW_APPLY_RESULT_PROTOCOL = 1, ROW_ENGINE_SCOPE_PROTOCOL = 1; export function checkScopedEngine() {} export function readRequest() {}');
  await checkApplyProtocol(folder, scope);
  await assert.rejects(checkApplyProtocol(folder, scope, { stagePrebuilt: true }), /cannot prepare immutable engine bytes/);
});

test('an unconfirmed row CAS never launches the child or claims that the row was restored', async t => {
  for (const kind of ['lost write acknowledgement', 'readback differs']) await t.test(kind, async t => {
    const f = fixture(t), write = f.deps.store.write;
    f.deps.store.write = async (...args) => { await write(...args); if (kind === 'readback differs') return { read_back_equal: false }; throw failed(kind); };
    await assert.rejects(f.apply(), error => { assert.equal(error.apply_outcome, 'row_write_unconfirmed'); assert.equal(error.apply_not_started, true); return true; });
    assert.equal(f.writes.length, 1); assert.deepEqual(f.row, nextRow()); assert.ok(!f.events.includes('child')); noSwitch(f);
  });
});

function carriedFixture(t, changes = {}) {
  const f = fixture(t);
  const site = f.row.runs.units[1].site;
  f.row.runs.units[1].site = { site_file: 'each-name-its-own-folder', pools: site.pools, inner_doors: [{ pool: 'engine', listen: '127.0.0.1:7100' }] };
  const settings = { computer_id: initial.name, local_port: 7100, way: { transport_kind: 'reverse_tunnel' }, relay_host: { hostname: site.door_host }, ...changes };
  f.row.runs.units.push({ unit: 'carrier.service', template: 'tools/reach-a-computer-with-no-open-incoming-port/on-a-computer/carry-a-computer.service',
    settings_file: '/etc/carrier.json', files: [{ path: '/etc/carrier.json', text: JSON.stringify(settings) }] });
  const read = f.deps.store.read;
  f.deps.store.read = async name => ({ ...await read(name), siteSetting: JSON.stringify({ cli: 'example', app_host: site.door_host }) });
  f.deps.readPinnedTools = async (origin, pin, cli) => {
    assert.equal(cli, 'example');
    assert.equal(origin, 'https://page.example.test');
    assert.equal(pin, initial.name);
    f.events.push('pinned');
    return { tools: [{ id: 'tool:example' }] };
  };
  return f;
}

test('carrier reads bracket the switch and a lost final read cannot report success', async t => {
  for (const lose of [false, true]) {
    const f = carriedFixture(t);
    const read = f.deps.readPinnedTools;
    f.deps.readPinnedTools = async (...args) => {
      const answer = await read(...args);
      if (lose && f.events.includes('child')) throw Error('lost reply');
      return answer;
    };
    const { code, summary } = await f.apply();
    assert.deepEqual(f.events.filter(e => ['pinned', 'stage', 'cas', 'child', 'release'].includes(e)), ['pinned', 'stage', 'cas', 'child', 'pinned', 'release']);
    assert.equal(code, lose ? 7 : 0);
    assert.equal(summary.probe.pinned_before_and_after, lose ? undefined : initial.name);
    assert.equal(summary.probe_outcome, lose ? 'evidence_unconfirmed' : undefined);
    assert.equal(f.writes.length, 1);
  }
});

test('carrier identity, inner route, pin and reply must all be established before staging', async t => {
  const cases = [
    [{ computer_id: 'other' }], [{ local_port: 7101 }], [{ way: {} }], [{ relay_host: { hostname: 'other.test' } }],
    [{}, f => { delete f.deps.readPinnedTools; }],
    [{ relay_host: { hostname: 'other.test' } }, (_, units) => units[0].settings.doors[0].accepts_hosts.push('other.test')],
    [{}, f => { f.deps.readPinnedTools = async () => ({ tools: [] }); }],
    [{}, (_, units) => units.push(copied(units.at(-1)))],
    [{}, (_, units) => { units.at(-1).files[0].path = '/other'; }],
    [{}, (_, units) => { units.at(-1).files[0].text = '{'; }],
    [{}, (_, units, site) => site.inner_doors.push(copied(site.inner_doors[0]))],
    [{}, (_, units, site) => { site.pools.engine.listen[0] = '127.0.0.1:7000'; }],
  ];
  for (const [changes, alter] of cases) {
    const f = carriedFixture(t, changes);
    const units = f.row.runs.units;
    alter?.(f, units, units[1].site);
    await assert.rejects(f.apply(), /carrier|engine probe/);
    assert.equal(f.events.includes('stage'), false);
    assert.equal(f.writes.length, 0);
    noSwitch(f);
  }
});

test('scoped planning and differences read the standby without staging, probing or switching', async t => {
  for (const flags of [{ plan: true }, { differences: true }]) {
    const f = carriedFixture(t);
    const { summary } = await f.apply(flags);
    assert.equal(summary.read_only, true);
    assert.equal(summary.requires_stage_prebuilt, true);
    assert.equal(summary.target.commit, next.commit);
    assert.equal(summary.incumbent.commit, old.commit);
    assert.equal(summary.previous_selection.commit, earlier.commit);
    assert.deepEqual(summary.booted, [b]);
    assert.deepEqual(summary.retired, [a]);
    assert.deepEqual(f.events.filter(e => ['pinned', 'probe', 'hold', 'stage', 'cas', 'child'].includes(e)), []);
    noSwitch(f);
    assert.equal(f.writes.length, 0);
  }
  const f = fixture(t, { memoryAlways: true });
  await assert.rejects(f.apply({ plan: true }));
  noSwitch(f);
});

test('scoped settings accept only a lossless key reorder and read only mismatches', async t => {
  for (const changed of [[], ['a'], ['a', 'b']]) {
    const f = fixture(t);
    for (const slot of changed) {
      const path = `/etc/example/settings-${slot}.json`;
      const current = JSON.parse(f.rendered[path]);
      f.rendered[path] = JSON.stringify({ doors: current.doors, listen: current.listen }, null, 2) + '\n';
    }
    assert.equal((await f.apply({ plan: true })).code, 0);
    assert.equal(f.events.filter(e => e === 'settings-read').length, changed.length);
    assert.equal((await f.apply()).code, 0);
  }
});

test('a changed, missing, malformed or ambiguous setting and unrelated JSON drift all refuse before staging', async t => {
  for (const kind of ['value', 'missing', 'malformed', 'duplicate', 'other']) {
    const f = fixture(t, { ownedMetadata: true });
    const path = '/etc/example/settings-b.json';
    if (kind === 'value') f.rendered[path] = f.rendered[path].replace('7198', '7190');
    if (kind === 'missing') delete f.rendered[path];
    if (kind === 'malformed') f.rendered[path] = '{';
    if (kind === 'duplicate') f.rendered[path] = f.rendered[path].replace('{', '{"listen":"other",');
    if (kind === 'other') f.rendered['/etc/example/product-settings.json'] += ' ';
    await assert.rejects(f.apply(), /existing rendered files differ/);
    assert.equal(f.events.includes('stage'), false);
    assert.equal(f.writes.length, 0);
    noSwitch(f);
  }
});

function withMemoryLimits(f) {
  const path = '/etc/example/limits.sh';
  const text = [a, b].map(unit => `systemctl cat ${unit} >/dev/null 2>&1 && systemctl set-property ${unit} MemoryHigh=infinity MemoryMax=3G\n`).join('');
  const file = { path, text, then: [['sh', path]] };
  f.row.runs.units.push({ unit: 'limits.service', files: [file] });
  f.rendered[path] = text;
  for (const unit of [a, b]) {
    const limits = { MemoryHigh: 'infinity', MemoryMax: '3221225472' };
    const paths = Object.entries(limits).map(([key, value]) => {
      const control = `/etc/systemd/system.control/${unit}.d/50-${key}.conf`;
      f.rendered[control] = `# This is a drop-in unit file extension, created via "systemctl set-property"\n# or an equivalent operation. Do not edit.\n[Service]\n${key}=${value}\n`;
      return control;
    });
    f.slots[unit].controls = { ...limits, DropInPaths: paths.join(' ') };
  }
  return file;
}

test('scoped plan and switch verify declared systemd memory settings without running the producer', async t => {
  const f = fixture(t);
  withMemoryLimits(f);
  assert.equal((await f.apply({ plan: true })).code, 0);
  assert.equal((await f.apply()).code, 0);
  assert.ok(f.commands.every(command => !command.includes('set-property')));
});

test('unexpected controls, changed declarations, file drift and runtime drift stop staging', async t => {
  for (const change of ['extra', 'absent', 'changed', 'effective', 'missing', 'producer', 'duplicate', 'no action']) {
    const f = fixture(t);
    const file = withMemoryLimits(f);
    const first = f.slots[a].controls, second = f.slots[b].controls;
    if (change === 'extra') second.DropInPaths += ' /etc/other.conf';
    if (change === 'absent') first.DropInPaths = '';
    if (change === 'changed') f.rendered[first.DropInPaths.split(' ')[0]] += 'MemorySwapMax=0\n';
    if (change === 'effective') second.MemoryMax = 'infinity';
    if (change === 'missing') delete second.MemoryHigh;
    if (change === 'producer') f.rendered[file.path] += ' ';
    if (change === 'duplicate') file.text += file.text;
    if (change === 'no action') delete file.then;
    await assert.rejects(f.apply(), /unmanaged unit|rendered files differ|effective memory limits|unambiguous/);
    assert.equal(f.writes.length, 0);
    assert.equal(f.events.includes('stage'), false);
    noSwitch(f);
  }
});
