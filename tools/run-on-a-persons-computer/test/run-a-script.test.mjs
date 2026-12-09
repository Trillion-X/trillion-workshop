// tool:run-a-script (run-a-script.mjs): a script's call() is one nested tools:run through the run's own host actions, under a
// key named by its place in the script, and the row's own command answers { result } on its last line. The engine's door is a
// real local HTTP server here, reached through the descriptor the engine hands a run on fd 3; its answers are the fixtures.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runAScript } from '../run-a-script.mjs';
import { sandboxSettings } from '../script-sandbox.mjs';

const TOOL = dirname(dirname(fileURLToPath(import.meta.url)));
const WORKSHOP_TOOLS = dirname(TOOL);
const CARD = 'what-this-tool-does-and-how-to-run-it.json';
const payloadsOf = file => JSON.parse(readFileSync(file, 'utf8')).records.map(record => record.payload);
const row = payloadsOf(join(TOOL, CARD)).find(payload => payload.id === 'tool:run-a-script');
const kit = JSON.parse(readFileSync(join(TOOL, 'kits', 'run-a-script.json'), 'utf8'));
const chain = kit.worked_examples.find(example => /two tools/.test(example.title)).mcp.input.input.input;

const answers = {
  'tool:import-markdown-as-editable-document': input => ({ page: { children: input.markdown.split('\n\n').map(text => (text.startsWith('# ')
    ? { props: { custom: { heading_level: 1 }, text: text.slice(2) } } : { props: { text } })) } }),
  'tool:work-out-measures': input => ({ measures: [{ measureId: input.measure.id,
    value: input.facts.filter(fact => Object.entries(input.measure.inputs[0].match).every(([field, value]) => fact[field] === value)).length }] }),
};

/** A host whose run() answers from `answers` and records each call. */
function fakeHost() {
  const seen = [];
  return { seen, run: async (tool, input, { key }) => { seen.push({ tool, key }); return answers[tool](input); } };
}

/** The engine's door for one run: answers tools:run from `answers` the way the engine does ({ tool, exit_code, result }). */
function startDoor() {
  const seen = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      const { params } = JSON.parse(body);
      const { address, method, request_key, input } = params.arguments;
      seen.push({ authorization: request.headers.authorization, address, method, request_key, tool: input.tool });
      const structuredContent = { tool: input.tool, exit_code: 0, result: answers[input.tool](input.input), replayed: false };
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent, isError: false } }));
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}/mcp` })));
}

/** Runs the row's own command (its `run` words, /opt read as the Workshop's tools folder) with `input` on stdin and `door` on fd 3. */
async function runTheRow(input, door) {
  const folder = mkdtempSync(join(tmpdir(), 'run-a-script-'));
  try {
    const descriptor = join(folder, 'descriptor.json');
    writeFileSync(descriptor, JSON.stringify({ url: door.url, capability: 'synthetic-run-capability', tools_resource: '@tools' }));
    const fd = openSync(descriptor, 'r');
    const [, ...words] = row.invoke.run.map(word => word.replace(/^\/opt\//, `${WORKSHOP_TOOLS}/`));
    const child = spawn(process.execPath, words, { stdio: ['pipe', 'pipe', 'pipe', fd] });
    closeSync(fd);
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stdin.end(JSON.stringify(input));
    const code = await new Promise(resolve => child.on('close', resolve));
    return { code, last: JSON.parse(out.trim().split('\n').at(-1)) };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test('the body reads input and returns its value', async () => {
  assert.deepEqual(await runAScript({ code: 'return input.n * 2;', input: { n: 21 } }, fakeHost()), { result: 42 });
});

test("the kit's chain calls two tools, each one host.run under the key of its place in the script", async () => {
  const host = fakeHost();
  assert.deepEqual(await runAScript(chain, host), { result: { headings: ['Plan', 'Later'], count: 2 } });
  assert.deepEqual(host.seen, [{ tool: 'tool:import-markdown-as-editable-document', key: 'script-call-1' }, { tool: 'tool:work-out-measures', key: 'script-call-2' }]);
});

test('a refused call reaches the script as an error it can catch, with its code, and an uncaught one is the answer in words', async () => {
  const host = { run: async () => { throw Object.assign(new Error('The native side refused the request.'), { code: 'tools_tool_capability_not_granted' }); } };
  assert.deepEqual(await runAScript({ code: "try { await call('tool:other', {}); } catch (error) { return error.message; }" }, host),
    { result: 'tool:other: The native side refused the request. (tools_tool_capability_not_granted)' });
  assert.match((await runAScript({ code: "return await call('tool:other', {});" }, host)).error, /stopped with an error: tool:other: The native side refused/);
});

test('a script cannot reach the network or the process: fetch, process and require are not in its world', async () => {
  assert.deepEqual(await runAScript({ code: 'return [typeof fetch, typeof process, typeof require].join();' }, fakeHost()), { result: 'undefined,undefined,undefined' });
});

test('the row is a container row that starts only tools working on their input alone, never itself', () => {
  assert.equal(row.invoke.kind, 'container');
  assert.equal(row.invoke.capabilities, undefined, 'a script needs no capability of the computer');
  assert.equal(row.invoke.records.fd, 3);
  assert.ok(row.invoke.records.runs.length > 0 && !row.invoke.records.runs.includes(row.id));
  for (const id of Object.keys(answers)) assert.ok(row.invoke.records.runs.includes(id), `${id} is one the kit's chain calls`);
  // A nested run holds only rights its parent holds too (the engine meets them), and this row holds none but `runs`: a
  // tool that reads records or files, holds a key or reaches the network would be refused tools_tool_capability_not_granted.
  const rows = new Map(readdirSync(WORKSHOP_TOOLS).map(folder => join(WORKSHOP_TOOLS, folder, CARD)).filter(existsSync)
    .flatMap(file => payloadsOf(file)).filter(payload => row.invoke.records.runs.includes(payload.id)).map(payload => [payload.id, payload]));
  for (const id of row.invoke.records.runs) {
    const listed = rows.get(id);
    assert.ok(listed, `${id} is a row of a Workshop tool card`);
    assert.equal(listed.invoke.kind, 'container', `${id} runs as a container row`);
    for (const field of ['records', 'key', 'may_reach', 'capabilities']) assert.equal(listed.invoke[field] ?? null, null, `${id} declares no invoke.${field}`);
    assert.equal(listed.stored ?? null, null, `${id} declares no stored rights`);
  }
});

test("the row's own command runs the kit's chain through the run's door on fd 3", async () => {
  const door = await startDoor();
  try {
    const ran = await runTheRow(chain, door);
    assert.equal(ran.code, 0);
    assert.deepEqual(ran.last, { result: { result: { headings: ['Plan', 'Later'], count: 2 } } });
    assert.deepEqual(door.seen, [
      { authorization: 'Bearer synthetic-run-capability', address: '@tools', method: 'tools:run', request_key: 'script-call-1', tool: 'tool:import-markdown-as-editable-document' },
      { authorization: 'Bearer synthetic-run-capability', address: '@tools', method: 'tools:run', request_key: 'script-call-2', tool: 'tool:work-out-measures' },
    ]);
  } finally {
    door.server.close();
  }
});

const limits = sandboxSettings();

test('a script that makes more calls than the cap is stopped at the cap, with the cap in its words', async () => {
  const host = fakeHost();
  const answer = await runAScript({ code: "for (let n = 0; n < 300; n++) await call('tool:work-out-measures', { facts: [], measure: { id: 'm', op: 'count', inputs: [{ match: {}, field: ['x'] }] } }); return 'done';" }, host);
  assert.equal(host.seen.length, limits.limits.max_calls);
  assert.equal(answer.error, `The script made more than ${limits.limits.max_calls} calls to tools, which is the most one script may make.`);
});

test('a script that calls tool:run-a-script is refused at once, and cannot catch the refusal and go on', async () => {
  const host = fakeHost();
  const answer = await runAScript({ code: "try { await call('tool:run-a-script', { code: 'return 1' }); } catch (error) { return 'caught'; }" }, host);
  assert.deepEqual(host.seen, []);
  assert.equal(answer.error, 'A script may not call tool:run-a-script: it is the tool that is running it.');
});

test('a result over the one result cap is refused, and one at the cap is answered', async () => {
  const cap = limits.limits.result_chars;
  assert.equal((await runAScript({ code: `return 'x'.repeat(${cap + 100});` }, fakeHost())).error, `The script's result is larger than ${cap} characters.`);
  assert.equal((await runAScript({ code: `return 'x'.repeat(${cap - 2});` }, fakeHost())).result.length, cap - 2);
});

test('a retried script under the same outer request key repeats the same nested keys, which the engine makes from the outer key, the tool and this key', async () => {
  const attempt = async () => { const host = fakeHost(); await runAScript(chain, host); return host.seen; };
  const first = await attempt();
  assert.deepEqual(await attempt(), first);
  assert.deepEqual(first.map(call => call.key), ['script-call-1', 'script-call-2']);
  const door = await startDoor();
  try {
    await runTheRow(chain, door);
    await runTheRow(chain, door);
    const keys = door.seen.map(call => call.request_key);
    assert.deepEqual(keys.slice(0, 2), keys.slice(2));
  } finally {
    door.server.close();
  }
});
