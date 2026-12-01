import test from 'node:test';
import assert from 'node:assert/strict';
import settings from '../do-work/command.json' with { type: 'json' };
import { resultFilesClient, CommandError } from '../do-work/command.mjs';
import { keepResult, readResult, KeepRefused } from '../do-work/keep-result.mjs';
import { makeHashCodeHexFromBytes } from '../do-work/packs/read-data/identity.mjs';

test('task keeper and whole binary reader use the public Files session, with absence and content guards', async () => {
  const rules = { ...settings, keep: { ...settings.keep, piece_bytes: 4, read_bytes: 3 } };
  const bytes = Buffer.from([0xff, 0, 1, 2, 3, 4, 5, 6, 7]);
  const identity = makeHashCodeHexFromBytes(bytes), calls = [], pieces = [];
  const client = { async op(address, method, input) {
    calls.push({ address, method, input });
    if (method === rules.engine.tools_list) return { input_schema: { properties: { result: { maxLength: 2 } } } };
    assert.notEqual(address, rules.engine.files, 'no account-door Namespace call');
    assert.equal(method, rules.engine.tools_run);
    assert.equal(input.tool, rules.engine.files_tool);
    const { name, arguments: args } = input.call;
    let value;
    if (name === 'write_file_start') {
      assert.equal(args.expected_version, 0, 'an independent name is never overwritten');
      assert.match(args.upload_id, /^[a-f0-9]{32}$/);
      value = { state: 'open' };
    } else if (name === 'write_file_piece') {
      assert.equal(args.offset, pieces.reduce((n, piece) => n + piece.length, 0));
      pieces.push(Buffer.from(args.content_base64, 'base64'));
      value = { kept: true };
    } else if (name === 'write_file_finish') {
      assert.deepEqual(Buffer.concat(pieces), bytes);
      assert.equal(args.identity, identity, 'the store checks content before binding the name');
      value = { state: 'finished' };
    } else if (name === 'find_file') value = { identity, byte_length: bytes.length };
    else if (name === 'read_file') {
      const part = bytes.subarray(args.offset, args.offset + args.length);
      value = { identity, byte_length: bytes.length, offset: args.offset, bytes_returned: part.length, encoding: 'base64', content: part.toString('base64') };
    } else assert.fail(`Unexpected operation ${name}`);
    return { tool: input.tool, result: { structuredContent: value, isError: false } };
  } };
  const adapted = resultFilesClient(client, rules);
  const pointer = await keepResult(adapted, 'task:one', bytes, rules);
  assert.deepEqual(await readResult(adapted, pointer, rules), bytes);
  assert.ok(calls.filter(x => x.method === rules.engine.tools_run).every(x => x.input.tool === rules.engine.files_tool));
});

for (const [label, answer, code] of [
  ['session refusal', { result: { isError: true, structuredContent: { code: 'namespace_conflict', outcome: 'not_started', content: 'eA==' } } }, 'namespace_conflict'],
  ['unflagged refusal', { result: { structuredContent: { code: 'namespace_not_found', outcome: 'not_started' } } }, 'namespace_not_found'],
  ['false flag refusal', { result: { isError: false, structuredContent: { code: 'namespace_conflict', outcome: 'not_started' } } }, 'namespace_conflict'],
  ['outer refusal wins', { error: { code: 'call_refused', outcome: 'not_started' }, result: { structuredContent: { state: 'finished' } } }, 'call_refused'],
  ['missing structured content', { result: { content: [{ type: 'text', text: '{"state":"finished"}' }] } }, 'files_reply_invalid'],
  ['missing result', {}, 'files_reply_invalid'],
]) {
  test(`Files ${label} preserves failure and never falls back to direct Namespace`, async () => {
    const calls = [];
    const client = { async op(...args) { calls.push(args); return answer; } };
    await assert.rejects(resultFilesClient(client).op(settings.engine.files, 'write_file_start', {}, { requestKey: 'same-key' }), error => {
      assert.ok(error instanceof CommandError);
      assert.equal(error.code, code);
      assert.match(error.message, /same-key/);
      assert.equal(error.answer, answer, 'the complete original reply is retained');
      if (code !== 'files_reply_invalid') assert.equal(error.outcome, 'not_started');
      return true;
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1], settings.engine.tools_run);
    assert.equal(calls[0][3].requestKey, 'same-key');
  });
}

test('unknown transport outcome retains its request key and makes no alternate write', async () => {
  const failure = Object.assign(new CommandError('connection ended', { status: 4, answer: { outcome: 'unknown' } }), { code: 'unknown' });
  let calls = 0;
  const client = { async op() { calls++; throw failure; } };
  await assert.rejects(resultFilesClient(client).op(settings.engine.files, 'write_file_finish', {}, { requestKey: 'held-key' }), error => {
    assert.equal(error.code, 'unknown');
    assert.equal(error.answer.outcome, 'unknown');
    assert.match(error.message, /held-key/);
    return true;
  });
  assert.equal(calls, 1);
});

test('a session outcome-unknown reply is not described as a refusal or used as success', async () => {
  const client = { async op() { return { result: { isError: true, structuredContent: { code: 'namespace_error', outcome: 'unknown' } } }; } };
  await assert.rejects(resultFilesClient(client).op(settings.engine.files, 'write_file_finish', {}, { requestKey: 'unknown-key' }), error => {
    assert.equal(error.outcome, 'unknown');
    assert.equal(error.answer.result.structuredContent.outcome, 'unknown');
    assert.match(error.message, /outcome unknown/);
    assert.doesNotMatch(error.message, /refused/);
    return true;
  });
});

test('missing Files owner fails before IO and unrelated operations are unchanged', async () => {
  const calls = [], client = { async op(...args) { calls.push(args); return 'unchanged'; } };
  const rules = { ...settings, engine: { ...settings.engine, files_tool: undefined } };
  await assert.rejects(resultFilesClient(client, rules).op(rules.engine.files, 'read_file', {}), KeepRefused);
  assert.equal(calls.length, 0);
  const input = { tool: 'some-tool' }, options = { requestKey: 'read-key', idempotent: true };
  assert.equal(await resultFilesClient(client).op('@tools', 'tools:list', input, options), 'unchanged');
  assert.deepEqual(calls, [['@tools', 'tools:list', input, options]]);
});
