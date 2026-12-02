import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, cpSync, mkdtempSync, rmSync, openSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import rules from '../do-work/command.json' with { type: 'json' };
import { keepResult, readResult, KeepRefused } from '../do-work/keep-result.mjs';
import { readTaskResult } from '../do-work/read-task-result.mjs';
import { makeHashCodeHexFromBytes } from '../do-work/packs/read-data/identity.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const name = '/task-results/synthetic-task/result';
const pointer = (bytes, size = bytes.length, identity = makeHashCodeHexFromBytes(bytes)) =>
  `Kept as file ${name} (${size} bytes, ${identity}). Read it whole: example print-a-tasks-whole-result synthetic-task`;
function pages(bytes, mutate = page => page) {
  const calls = [];
  const host = { async files(method, input) {
    calls.push({ method, input });
    assert.equal(method, 'read_file');
    assert.equal(input.name_or_identity, name);
    assert.equal(input.encoding, 'base64');
    const part = bytes.subarray(input.offset, input.offset + input.length);
    return mutate({ identity: makeHashCodeHexFromBytes(bytes), offset: input.offset, byte_length: bytes.length,
      content: part.toString('base64'), bytes_returned: part.length, encoding: 'base64' }, calls.length);
  } };
  return { calls, host, client: { op: (_address, method, input) => host.files(method, input) } };
}

for (const [label, value] of Object.entries({ object: { a: 1 }, array: [null, true, 'x'], null: null, number: 4, boolean: false, string: 'text' })) {
  test(`inline ${label} is parsed once without authority or IO`, async () => {
    assert.deepEqual(await readTaskResult({ result: JSON.stringify(value) }, { files() { assert.fail('no file read'); } }), { value });
  });
}
test('literal text and a later-mentioned reference remain byte-exact', async () => {
  const literal = `Ordinary source words\n${pointer(Buffer.from('x'))}`;
  assert.deepEqual(await readTaskResult({ result: literal }), { value: literal });
  assert.equal((await readResult(null, literal, rules)).toString(), literal);
});
test('a JSON string containing a managed reference is parsed once, never followed', async () => {
  const literal = pointer(Buffer.from('x'));
  assert.deepEqual(await readTaskResult({ result: JSON.stringify(literal) }), { value: literal });
});
test('a JSON string resembling JSON is parsed once and remains a string', async () => {
  assert.deepEqual(await readTaskResult({ result: JSON.stringify('{"n":9007199254740993}') }), { value: '{"n":9007199254740993}' });
});
for (const source of ['9007199254740993', '{"n":0.10000000000000001}', '[1.2345678901234567890123]', '1e400', '-0', '-0.0']) {
  test(`JSON numeric precision loss refuses: ${source}`, async () => {
    await assert.rejects(readTaskResult({ result: source }), /number.*(precision|exactly)/);
    const bytes = Buffer.from(source);
    await assert.rejects(readTaskResult({ result: pointer(bytes) }, pages(bytes).host), /number.*(precision|exactly)/);
  });
}
for (const source of ['1.00', '10e-1', '0.10', '1e20', '0.0000e400', '9007199254740992']) {
  test(`equal JSON numeric value survives representation spelling: ${source}`, async () => {
    assert.deepEqual(await readTaskResult({ result: source }), { value: JSON.parse(source) });
  });
}
test('binary shell results remain raw while native text refuses invalid UTF-8', async () => {
  const bytes = Buffer.from([0xff, 0x00, 0xc0]);
  const source = pages(bytes);
  assert.deepEqual(await readResult(source.client, pointer(bytes), rules), bytes);
  await assert.rejects(readTaskResult({ result: pointer(bytes) }, source.host), /valid UTF-8/);
});
test('managed JSON and multibyte text cross byte pages without character loss', async () => {
  const value = { source: 'π😀界'.repeat(18000), literal: '{\"quoted\":true}' };
  const bytes = Buffer.from(JSON.stringify(value));
  const source = pages(bytes);
  const small = { ...rules, keep: { ...rules.keep, read_bytes: 32767 } };
  const whole = await readResult(source.client, pointer(bytes), small);
  assert.deepEqual(whole, bytes);
  assert.ok(source.calls.length > 2);
  assert.deepEqual(await readTaskResult({ result: pointer(bytes) }, pages(bytes).host), { value });
});
test('a kept JSON string which names another pointer is not recursively read', async () => {
  const literal = pointer(Buffer.from('second'));
  const bytes = Buffer.from(JSON.stringify(literal));
  const source = pages(bytes);
  assert.deepEqual(await readTaskResult({ result: pointer(bytes) }, source.host), { value: literal });
  assert.equal(source.calls.length, 1);
});
test('valid UTF-8 non-JSON kept text stays literal, including BOM bytes', async () => {
  for (const text of ['literal source words π', '\ufeffliteral source words']) {
    const bytes = Buffer.from(text);
    assert.deepEqual(await readTaskResult({ result: pointer(bytes) }, pages(bytes).host), { value: text });
  }
});
for (const [label, mutate] of Object.entries({
  identity: p => ({ ...p, identity: `1f:${'0'.repeat(64)}` }),
  offset: p => ({ ...p, offset: p.offset + 1 }),
  whole_length: p => ({ ...p, byte_length: p.byte_length + 1 }),
  returned_length: p => ({ ...p, bytes_returned: p.bytes_returned + 1 }),
  zero_progress: p => ({ ...p, content: '', bytes_returned: 0 }),
  overshoot: p => ({ ...p, content: Buffer.from('longer than requested').toString('base64'), bytes_returned: 21 }),
  invalid_base64: p => ({ ...p, content: `${p.content}!` }),
  noncanonical_base64: p => ({ ...p, content: 'eB==' }),
  wrong_encoding: p => ({ ...p, encoding: 'utf8' }),
  final_hash: p => ({ ...p, content: Buffer.from('y').toString('base64') }),
})) {
  test(`managed ${label} failure produces no consumer value or tell/write`, async () => {
    const source = pages(Buffer.from('x'), mutate);
    let told = false;
    await assert.rejects(async () => {
      const result = await readTaskResult({ result: pointer(Buffer.from('x')) }, source.host);
      told = true;
      return result;
    }, KeepRefused);
    assert.equal(told, false);
    assert.deepEqual(source.calls.map(c => c.method), ['read_file']);
  });
}
for (const result of [
  'Kept as file', 'Kept as file broken',
  pointer(Buffer.from('x'), '9007199254740993'),
  pointer(Buffer.alloc(0)),
  pointer(Buffer.from('x'), '-1'),
  pointer(Buffer.from('x')).replace(name, '/outside/result'),
  pointer(Buffer.from('x')).replace(name, '/task-results/../result'),
  pointer(Buffer.from('x')).replace(name, '/task-results/a/nested/result'),
  `${pointer(Buffer.from('x'))}\nextra words`,
]) {
  test(`malformed managed reference refuses before IO: ${result.slice(0, 85)}`, async () => {
    const host = { files() { assert.fail('malformed pointer must not read'); } };
    await assert.rejects(readTaskResult({ result }, host), KeepRefused);
  });
}
test('a short page that ends early cannot return a partial value', async () => {
  const bytes = Buffer.from('whole');
  const source = pages(bytes, (p, n) => n === 1 ? { ...p, content: Buffer.from('wh').toString('base64'), bytes_returned: 2 } : { ...p, content: '', bytes_returned: 0 });
  await assert.rejects(readTaskResult({ result: pointer(bytes) }, source.host), KeepRefused);
  assert.equal(source.calls.length, 2);
});
test('a missing reader or an unavailable page never returns a value', async () => {
  await assert.rejects(readTaskResult({ result: pointer(Buffer.from('x')) }), /not handed/);
  await assert.rejects(readTaskResult({ result: pointer(Buffer.from('x')) }, { files() { throw new Error('unavailable'); } }), /unavailable/);
});
test('keep and read public APIs retain inline and managed binary round trips', async () => {
  const bytes = Buffer.from([0xff, 0x00, 0xc0]);
  const file = pages(bytes);
  const calls = [];
  const client = { async op(address, method, input, options) {
    calls.push(method);
    if (method === rules.engine.tools_list) return { input_schema: { properties: { result: { maxLength: 2 } } } };
    if (method === 'write_file_start') return { state: 'finished' };
    if (method === 'find_file') return { identity: makeHashCodeHexFromBytes(bytes), byte_length: bytes.length };
    return file.client.op(address, method, input, options);
  } };
  assert.equal(await keepResult(client, 'synthetic-task', Buffer.from('ok'), rules), 'ok');
  const kept = await keepResult(client, 'synthetic-task', bytes, rules);
  assert.deepEqual(await readResult(client, kept, rules), bytes);
  assert.equal(calls.filter(c => c === 'write_file_start').length, 1);
});

const card = JSON.parse(readFileSync(join(root, 'tools/use-your-tools-from-a-shell/what-this-tool-does-and-how-to-run-it.json'))).records
  .map(r => r.payload).find(r => r.id === 'tool:read-a-task-result');
test('native descriptor grants only managed-result reads and names no shell program', () => {
  assert.deepEqual(card.stored, [{ files: '/task-results/', operations: ['read_file'] }]);
  assert.equal(card.invoke.records, undefined);
  assert.equal(card.invoke.capabilities, undefined);
  assert.equal(card.input_schema.additionalProperties, false);
  assert.deepEqual(card.input_schema.required, ['result']);
  assert.deepEqual(card.output_schema.required, ['value']);
  assert.ok(!JSON.stringify(card.invoke).includes('command.mjs'));
});

// Place only what the actual descriptor packs. Import failures here expose missing dependencies hidden by the checkout.
function placedTree() {
  const folder = mkdtempSync(join(tmpdir(), 'task-result-placed-'));
  for (const item of card.invoke.files.package_files) {
    const source = item.package ? join(root, 'tools', item.package) : join(root, item.packages[0]);
    const target = join(folder, item.at);
    for (const path of item.paths) {
      mkdirSync(dirname(join(target, path)), { recursive: true });
      cpSync(join(source, path), join(target, path), { recursive: true });
    }
  }
  return folder;
}
async function runPlaced(folder, input, descriptor) {
  const descriptorPath = join(folder, 'private-descriptor.json');
  writeFileSync(descriptorPath, JSON.stringify(descriptor), { mode: 0o600 });
  const fd = openSync(descriptorPath, 'r');
  const args = card.invoke.run.slice(1).map(arg => typeof arg === 'string' && arg.startsWith('/opt/') ? join(folder, arg) : arg);
  const child = spawn(process.execPath, args, { cwd: folder, stdio: ['pipe', 'pipe', 'pipe', fd], env: { PATH: process.env.PATH } });
  closeSync(fd);
  const output = [], errors = [];
  child.stdout.on('data', b => { output.push(b); });
  child.stderr.on('data', b => { errors.push(b); });
  child.stdin.end(JSON.stringify(input));
  const code = await new Promise((yes, no) => { child.once('error', no); child.once('close', yes); });
  const stdout = Buffer.concat(output).toString('utf8'), stderr = Buffer.concat(errors).toString('utf8');
  return { code, answer: JSON.parse(stdout), stdout, stderr };
}
test('placed native runner resolves its full import closure through private host.files', async () => {
  const folder = placedTree();
  const bytes = Buffer.from(JSON.stringify({ source: 'π😀'.repeat(50000) }));
  const calls = [];
  const source = pages(bytes);
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const b of req) chunks.push(b);
    const request = JSON.parse(Buffer.concat(chunks));
    const call = request.params.arguments;
    calls.push(call);
    assert.equal(call.method, 'tools:run');
    assert.equal(call.input.tool, 'tool:synthetic-files');
    const page = await source.host.files(call.input.call.name, call.input.call.arguments);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { result: { structuredContent: page } } } }));
  });
  await new Promise(yes => server.listen(0, '127.0.0.1', yes));
  try {
    const descriptor = { url: `http://127.0.0.1:${server.address().port}/mcp`, capability: 'synthetic-private-canary',
      files_resource: 'tool:synthetic-files', tools_resource: '@synthetic-tools' };
    const success = await runPlaced(folder, { result: pointer(bytes) }, descriptor);
    assert.equal(success.code, 0, success.stderr + success.stdout);
    assert.deepEqual(success.answer, { result: { value: JSON.parse(bytes) } });
    assert.ok(calls.length > 1);
    assert.ok(!success.stdout.includes(descriptor.capability));
    const before = calls.length;
    const denied = await runPlaced(folder, { result: pointer(bytes) }, { ...descriptor, files_resource: undefined });
    assert.equal(denied.code, 1);
    assert.equal(denied.answer.code, 'no_files');
    assert.equal(denied.answer.result, undefined);
    assert.equal(denied.answer.wake_effects, undefined);
    assert.equal(calls.length, before, 'no request with missing Files authority');
    const literal = await runPlaced(folder, { result: '{"inline":true}' }, {});
    assert.equal(literal.code, 0, literal.stderr + literal.stdout);
    assert.deepEqual(literal.answer, { result: { value: { inline: true } } });
  } finally {
    await new Promise(yes => server.close(yes));
    rmSync(folder, { recursive: true, force: true });
  }
});
