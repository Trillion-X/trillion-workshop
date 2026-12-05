import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash, randomUUID } from 'node:crypto';

const shell = fs.readFileSync(new URL('../setup/activate-ssd-recovery.sh', import.meta.url), 'utf8');
const body = shell.split("<<'SSD_RECOVERY_NODE'\n")[1].split('\nSSD_RECOVERY_NODE')[0].replace(/^import .*;\n/gm, '');
const digest = value => createHash('sha256').update(value).digest('hex');
const aliases = ['files-store-key-id', 'files-store-secret', 'files-store-endpoint', 'files-store-bucket', 'files-store-region'].sort();

function run(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssd-activation-guard-'));
  const calls = [], out = [], err = [];
  const state = { asr: [], inventory: options.preapproved ?? [] };
  const cards = [];
  const sources = ['asr', 'inventory'].map((label, index) => {
    const directory = path.join(root, label);
    fs.mkdirSync(directory);
    const row = { input_schema: { type: 'object', properties: { file: { type: 'string' } } }, output_schema: { type: 'object' }, invoke: { key: index ? [{ secret_name_from_input: 'store', held_suffix: '-secret', fd: 4 }] : [] } };
    cards.push(row);
    const files = [['card.json', JSON.stringify({ records: [{ payload: row }] })], ['pinned-files.json', '{}']];
    for (const [name, text] of files) fs.writeFileSync(path.join(directory, name), text);
    const manifest = { runtime_commit: 'runtime', packaging_commit: 'packaging', projected_tool_id: `tool:${label}`, grants_changed: false, copied_files: [], projected_card: { path: files[0][0], bytes: Buffer.byteLength(files[0][1]), sha256: digest(files[0][1]) }, projected_pins: { path: files[1][0], bytes: 2, sha256: digest('{}') } };
    const text = JSON.stringify(manifest);
    fs.writeFileSync(path.join(directory, 'source-manifest.json'), text);
    return { label, root: directory, runtime: 'runtime', packaging: 'packaging', manifest: digest(text), tool: `tool:${label}`, request: `place-${label}`, names: index ? aliases : [] };
  });
  if (options.changed) fs.appendFileSync(path.join(sources[0].root, 'card.json'), ' ');
  if (options.priorMutation) {
    fs.mkdirSync(path.join(root, 'receipts'));
    fs.writeFileSync(path.join(root, 'receipts', 'mutation-started.json'), '{"attempt":"earlier"}');
  }
  const sourceStart = body.indexOf('const SOURCES = [');
  const sourceEnd = body.indexOf('\nconst APPROVAL_KEY', sourceStart);
  let code = body.slice(0, sourceStart) + `const SOURCES = ${JSON.stringify(sources)};` + body.slice(sourceEnd);
  code = code.replace(/const RECEIPTS = .*;/, `const RECEIPTS = ${JSON.stringify(path.join(root, 'receipts'))};`);
  const fakeProcess = { pid: 12345, exitCode: 0 };
  const spawnSync = (program, argv, execution) => {
    assert.equal(program, 'trillion');
    assert.equal(argv[0], 'run-an-engine-operation');
    assert.ok(argv.includes('--pin'));
    const method = argv[1], input = JSON.parse(execution.input);
    calls.push({ method, input, key: argv.at(-1) });
    let answer;
    if (method === 'secrets:sources') {
      if (input.names) {
        const previous = options.concurrentNames ?? (state[input.source].length ? state[input.source] : null);
        state[input.source] = input.names;
        answer = { source: input.source, before_names: previous, names: input.names };
      } else answer = { source: input.source, names: state[input.source] };
    } else if (method === 'tools:list' && input.after) {
      assert.equal(input.words, undefined);
      answer = { tools: options.existingLabel ? [{ key: `${input.after}tool:existing` }] : [{ key: 'zzz-later-source/tool:next' }], next: 'zzz-later-source/tool:next', ...(options.unavailable ? { unavailable: [{ source: input.after.slice(0, -1), left_out: 'fixture' }] } : {}) };
    }
    else if (method === 'tools:list') {
      const index = input.tool.startsWith('asr/') ? 0 : 1;
      const row = cards[index], source = sources[index];
      // Different object-key order is expected after a Rust JSON round trip.
      answer = { key: input.tool, source: { label: source.label }, runs_here: true, input_schema: { properties: row.input_schema.properties, type: 'object' }, output_schema: row.output_schema, credential_mounts: row.invoke.key };
    } else if (method === 'tools:place') {
      if (options.placeRefused) return { status: 1, stdout: '', stderr: '{"code":"tools_pin_names_the_computer"}\n' };
      answer = { source: input.source, place: input.place, packages: 'tools', tools: 1, sealed: true, approvals_kept: state[input.source], digests_blake3: 'fixture' };
    } else throw new Error(`Unexpected method ${method}`);
    return { status: 0, stdout: JSON.stringify(answer), stderr: 'The named Mac answered.\n' };
  };
  try {
    vm.runInNewContext(code, { fs, path, createHash, randomUUID, spawnSync, process: fakeProcess, console: { log: text => out.push(text), error: text => err.push(text) } });
    return { calls, status: fakeProcess.exitCode, out, err };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('fresh activation uses only two places and exactly five aliases, accepting native null before_names', () => {
  const result = run();
  assert.equal(result.status, 0, result.err.join('\n'));
  assert.equal(result.calls.filter(call => call.method === 'tools:place').length, 2);
  assert.deepEqual(result.calls.filter(call => call.method === 'secrets:sources' && call.input.names).map(call => call.input), [{ source: 'inventory', names: aliases }]);
  assert.equal(JSON.parse(result.out[0]).status, 'activated');
});

test('unexpected source approvals stop before any native write', () => {
  const result = run({ preapproved: ['another-held-name'] });
  assert.equal(result.status, 1);
  assert.ok(result.calls.every(call => call.method === 'secrets:sources' && !call.input.names));
});

test('changed artifact stops before even the first native read', () => {
  const result = run({ changed: true });
  assert.equal(result.status, 1);
  assert.equal(result.calls.length, 0);
});

test('a failed registration is kept as failure and never followed by an approval write', () => {
  const result = run({ placeRefused: true });
  assert.equal(result.status, 1);
  assert.equal(result.calls.filter(call => call.method === 'tools:place').length, 1);
  assert.ok(!result.calls.some(call => call.input.names));
});

test('even exact prior approvals are preserved by refusing to reuse the source label', () => {
  const result = run({ preapproved: aliases });
  assert.equal(result.status, 1);
  assert.ok(!result.calls.some(call => call.method === 'tools:place' || call.input.names));
});

test('a concurrent unexpected before_names produces a stopped receipt, not a success claim', () => {
  const result = run({ concurrentNames: ['another-held-name'] });
  assert.equal(result.status, 1);
  assert.equal(result.out.length, 0);
});

test('an already-used source label without this handoff receipt stops before registration', () => {
  const result = run({ existingLabel: true });
  assert.equal(result.status, 1);
  assert.ok(!result.calls.some(call => call.method === 'tools:place' || call.input.names));
});

test('an unavailable proposed source is refused before any mutation', () => {
  const result = run({ unavailable: true });
  assert.equal(result.status, 1);
  assert.ok(!result.calls.some(call => call.method === 'tools:place' || call.input.names));
});

test('a prior mutation marker refuses all native calls instead of trusting a replay as a current binding', () => {
  const result = run({ priorMutation: true });
  assert.equal(result.status, 1);
  assert.equal(result.calls.length, 0);
});
