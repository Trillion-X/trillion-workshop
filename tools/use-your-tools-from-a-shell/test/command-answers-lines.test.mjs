// tools/use-your-tools-from-a-shell/test/command-answers-lines.test.mjs
//
// `example answer-engine-operations-one-per-line`: one node answers many calls, each read as a line {id, argv, stdin} and
// answered as a line {id, status, stdout, stderr} when it ends, beside the others (wf starts it once per process, Dec 3 2026).
// Each call keeps its own request key, and its retries carry that key; a refused call is said as the command alone says it.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import settings from '../do-work/command.json' with { type: 'json' };
import { main, stateOf, speakFor } from '../do-work/command.mjs';

speakFor({ cli: 'example', site_name: 'Example' });

const ORIGIN = 'http://127.0.0.1:8788';
const KEY = `nm_${'ab'.repeat(16)}`;
const noGrants = { where: 'test sign-in', read: () => null, write: () => {}, forget: () => {} };

/** Answer `lines` (objects, or raw text) with a door made by `fetchImpl`; the answers, parsed, in the order they were written. */
async function answered(lines, fetchImpl) {
  const written = [];
  const stdout = new Writable({ write(chunk, _encoding, done) { written.push(...chunk.toString().split('\n').filter(Boolean)); done(); } });
  const stdin = Readable.from(lines.map(line => `${typeof line === 'string' ? line : JSON.stringify(line)}\n`));
  const said = await main(['answer-engine-operations-one-per-line'], {
    env: { EXAMPLE_KEY: KEY }, store: { read: () => KEY, where: 'test key' }, grants: noGrants, state: stateOf({ home: tempFolder(join(tmpdir(), 'example-lines-')) }),
    fetchImpl, wait: async () => {}, localDoor: () => null, computerName: 'Mac', model: null, place: () => ({}), stdin, stdout,
  });
  assert.equal(said, '');
  return written.map(line => JSON.parse(line));
}

const op = (id, key, input) => ({ id, argv: ['run-an-engine-operation', 'records:read', '-', '--json', '--request-key', key, '--origin', ORIGIN], stdin: JSON.stringify(input) });

test('calls on lines run beside each other, each answered on its own line under its own key', async () => {
  const seen = [];
  let releaseSlow;
  const slowMayEnd = new Promise(resolve => { releaseSlow = resolve; });
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    const { request_key: key, input } = body.params.arguments;
    seen.push(key);
    // The slow call ends only once the fast one has been asked: one after the other, it would never end.
    if (input.which === 'slow') await slowMayEnd; else releaseSlow();
    return Response.json({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { key, which: input.which }, content: [] } });
  };
  const answers = await answered([op('a', 'key-slow', { which: 'slow' }), op('b', 'key-fast', { which: 'fast' })], fetchImpl);
  assert.deepEqual(answers.map(answer => answer.id), ['b', 'a'], 'the fast call is answered first');
  for (const answer of answers) assert.equal(answer.status, 0, answer.stderr);
  const [fast, slow] = answers.map(answer => JSON.parse(answer.stdout));
  assert.deepEqual([fast.key, fast.which, slow.key, slow.which], ['key-fast', 'fast', 'key-slow', 'slow']);
  assert.deepEqual(seen.sort(), ['key-fast', 'key-slow']);
});

test('a call whose every try fails is answered as the command alone says it, every try under its one key; a bad line is refused by name', async () => {
  const seen = [];
  const fetchImpl = async (_url, init) => {
    seen.push(JSON.parse(init.body).params.arguments.request_key);
    throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  };
  const answers = await answered([op('t', 'key-timeout', {}), '{"id":"x","argv":["sign-out"]}', 'not json'], fetchImpl);
  const byId = Object.fromEntries(answers.map(answer => [answer.id, answer]));
  assert.notEqual(byId.t.status, 0);
  const last = JSON.parse(byId.t.stderr.trim().split('\n').at(-1));
  assert.match(last.message, /key-timeout/, 'the refusal names the key, as with --json alone');
  assert.equal(seen.length, settings.retry.count + 1);
  assert.deepEqual([...new Set(seen)], ['key-timeout'], 'every try carried the one key');
  assert.equal(byId.x.status, 2);
  assert.match(byId.x.stderr, /run-an-engine-operation or run-a-tool/);
  assert.equal(byId.null.status, 2, 'a line that is not JSON is refused');
});

test('a refusal keeps the engine\'s own refusal whole on its --json line, its condition among it', async () => {
  const refusal = { code: 'tools_tool_not_runnable_here', detail: { condition: 'records_need_a_door', words: 'a records run needs a door' } };
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    return Response.json({ jsonrpc: '2.0', id: body.id, result: { isError: true, structuredContent: refusal, content: [] } });
  };
  const [answer] = await answered([op('r', 'key-refused', {})], fetchImpl);
  assert.notEqual(answer.status, 0);
  const last = JSON.parse(answer.stderr.trim().split('\n').at(-1));
  assert.equal(last.code, 'tools_tool_not_runnable_here');
  assert.equal(last.engine.detail.condition, 'records_need_a_door', JSON.stringify(last));
});
