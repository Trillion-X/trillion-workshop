// Exercise the actual merge CLI and its handed descriptor. The generic records-door transport owns the wire and
// nested run result; neither the workflow package nor a broader local-command fallback is needed in a copied tool.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const program = fileURLToPath(new URL('../do-work/merge.ts', import.meta.url));
const card = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
const ask = { op: 'history', database: 'owner_for_who_runs_it', thing: 'document:fixture', by: 'actor:fixture' };
const capability = 'made-up-descriptor-capability';

async function receiver(answer, use) {
  const requests = [];
  const server = createServer(async (request, response) => {
    try {
      let bytes = '';
      for await (const chunk of request) bytes += chunk;
      requests.push({ authorization: request.headers.authorization, body: JSON.parse(bytes) });
      const reply = answer(requests.at(-1));
      response.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(reply.body));
    } catch (error) {
      response.writeHead(500); response.end(JSON.stringify({ error: String(error) }));
    }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try {
    await use({ url: `http://127.0.0.1:${server.address().port}/mcp`, resource: '@owner-fixture',
      tools_resource: '@tools-fixture', capability }, requests);
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  }
}

async function run(descriptor, args = ['--door'], environment = {}) {
  const child = spawn(process.execPath, [program, ...args], {
    env: { ...process.env, ...environment, TOOL_CALL_COMMAND: '' },
    stdio: ['pipe', 'pipe', 'pipe', descriptor === undefined ? 'ignore' : 'pipe'],
  });
  let stdout = ''; let stderr = '';
  child.stdout.setEncoding('utf8').on('data', text => { stdout += text; });
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  child.stdin.end(JSON.stringify(ask));
  if (descriptor !== undefined) child.stdio[3].end(typeof descriptor === 'string' ? descriptor : JSON.stringify(descriptor));
  const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
  let status;
  try {
    status = await new Promise((done, refused) => {
      child.once('error', refused);
      child.once('close', done);
    });
  } finally { clearTimeout(timer); }
  assert.equal(stdout.includes(capability), false, 'the handed capability is not an answer');
  return { status, answer: JSON.parse(stdout.trim()), stderr };
}

test('the real merge CLI reads through its generic handed door and unwraps the SQL result once', async () => {
  await receiver(() => ({ body: { result: { isError: false, structuredContent: {
    tool: 'tool:run-sql-in-my-database', exit_code: 0, replayed: false,
    result: { columns: ['sequence'], rows: [{ sequence: 7, detail: { fixture: true } }], row_count: 1 },
  } } } }), async (descriptor, requests) => {
    const result = await run(descriptor);
    assert.equal(result.status, 0, JSON.stringify(result));
    assert.equal(result.answer.status, 'done');
    assert.deepEqual(result.answer.history, [{ sequence: 7, detail: { fixture: true } }]);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].authorization, `Bearer ${capability}`);
    const operation = requests[0].body.params.arguments;
    assert.equal(operation.address, '@tools-fixture');
    assert.equal(operation.method, 'tools:run');
    assert.equal(operation.input.tool, 'tool:run-sql-in-my-database');
    assert.equal(operation.input.input.database, 'owner_for_who_runs_it');
    assert.match(operation.request_key, /^merge:/);
  });
});

test('history reaches only its handed SQL door when no Git executable is available', async () => {
  const withoutPrograms = mkdtempSync(join(tmpdir(), 'merge-history-no-programs-'));
  try {
    await receiver(() => ({ body: { result: { isError: false, structuredContent: {
      tool: 'tool:run-sql-in-my-database', exit_code: 0, replayed: false,
      result: { rows: [{ ref: 'main', sequence: 16, change: 'moved', head: 'fixture-head' }] },
    } } } }), async (descriptor, requests) => {
      const result = await run(descriptor, ['--door'], { PATH: withoutPrograms });
      assert.equal(result.status, 0, JSON.stringify(result));
      assert.equal(result.answer.status, 'done');
      assert.deepEqual(result.answer.history, [{ ref: 'main', sequence: 16, change: 'moved', head: 'fixture-head' }]);
      assert.equal(requests.length, 1);
      const call = requests[0].body.params.arguments.input;
      assert.equal(call.tool, 'tool:run-sql-in-my-database');
      assert.match(call.input.sql, /^select /);
      assert.doesNotMatch(call.input.sql, /\b(?:insert|update|delete|call)\b/i);
    });
  } finally { rmSync(withoutPrograms, { recursive: true, force: true }); }
});

test('a failed nested SQL run remains refused', async () => {
  await receiver(() => ({ body: { result: { isError: false, structuredContent: {
    tool: 'tool:run-sql-in-my-database', exit_code: 1, error: 'fixture statement refused',
    cause: 'process_exit_unsuccessful', replayed: false,
  } } } }), async descriptor => {
    const result = await run(descriptor);
    assert.equal(result.status, 1);
    assert.equal(result.answer.status, 'refused');
    assert.match(result.answer.refused.why, /fixture statement refused/);
  });
});

test('a refused descriptor capability cannot become a local-command call', async () => {
  await receiver(() => ({ status: 401, body: { cause: 'fixture capability expired' } }), async (descriptor, requests) => {
    const result = await run(descriptor);
    assert.equal(result.status, 1);
    assert.equal(result.answer.status, 'refused');
    assert.match(result.answer.refused.why, /fixture capability expired/);
    assert.equal(requests.length, 1);
  });
});

test('a malformed or absent handed descriptor refuses without a local-command fallback', async () => {
  for (const descriptor of ['not JSON', { url: 'http://127.0.0.1:1/mcp' }, undefined]) {
    const result = await run(descriptor);
    assert.equal(result.status, 1);
    assert.equal(result.answer.status, 'refused');
    assert.doesNotMatch(result.answer.refused.why, /TOOL_CALL_COMMAND/);
  }
});

test('an old injected-module invocation is refused explicitly', async () => {
  const result = await run(undefined, ['--door-module', '/missing/workflow-helper.mjs']);
  assert.equal(result.status, 1);
  assert.match(result.answer.refused.why, /Run with --door/);
});

test('the published card carries the generic reader and needs no workflow package', () => {
  const invoke = card.records.find(row => row.payload.id === 'tool:merge-changes-from-branches').payload.invoke;
  assert.deepEqual(invoke.run.slice(2), ['--door']);
  assert.ok(invoke.files.package_files.some(row => row.package === 'records-door' && row.paths.includes('read-data')));
  assert.equal(invoke.files.package_files.some(row => row.package === 'workflows'), false);
});

// A copied tool has no obligation to install its publisher's shared manifest.
test('the independent card declares every package its actual run mounts', () => {
  const card = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
  const row = card.records.find(one => one.payload?.id === 'tool:merge-changes-from-branches').payload;
  for (const item of row.invoke.files.package_files) for (const name of item.packages ?? []) {
    const declaration = row.invoke.packages?.[name];
    assert.ok(declaration, `The copied card cannot inherit ${name} from its publisher's root`);
    assert.equal(declaration.archive, 'tgz');
    assert.match(declaration.fetch.any.blake3, /^[a-f0-9]{64}$/);
    assert.match(declaration.fetch.any.url, /^https:\/\//);
  }
});

// Without its own runtime declaration, a registered copy can choose a system Node with configuration outside its grant.
test('the independent card pins the Node runtime it actually starts', () => {
  const row = card.records.find(one => one.payload?.id === 'tool:merge-changes-from-branches').payload;
  const declaration = row.invoke.programs?.[row.invoke.run[0]];
  assert.ok(declaration?.fetch, 'A copied tool must not inherit its publisher\'s Node declaration');
  for (const platform of ['macos-aarch64', 'macos-x86_64', 'linux-aarch64', 'linux-x86_64']) {
    const program = declaration.fetch[platform];
    assert.equal(program?.executable, 'bin/node', platform);
    assert.match(program.blake3, /^[a-f0-9]{64}$/);
    assert.match(program.url, /^https:\/\/nodejs\.org\/dist\//);
    assert.ok(program.version);
  }
});
