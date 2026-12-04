// tools/use-your-tools-from-a-shell/test/command-pin-route.test.mjs
//
// `example op` and `example schedule` take `--pin COMPUTER_ID`: the computers a call is met at, in the order given. The pins
// go beside method, request_key and input in the one call tool's arguments (the engine reads them as the call's route). A
// --pin is checked against the engine's rule (command.json engine.pins) before anything is sent, and a call with no --pin is
// sent exactly as before.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import assert from 'node:assert/strict';

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import settings from '../do-work/command.json' with { type: 'json' };
import { main, stateOf, CommandError, speakFor } from '../do-work/command.mjs';

// These tests speak for one site, as an install from that site's site makes the command do.
speakFor({ cli: 'example', site_name: 'Example' });

const KEY = `nm_${'ab'.repeat(16)}`;
const noGrants = { where: 'test sign-in', read: () => null, write: () => {}, forget: () => {} };
const WRITE = ['run-an-engine-operation', 'wake:switch', '{"tool":"tool:x","id":"daily","on":false}'];
const READ = ['run-an-engine-operation', 'wake:list', '{"kind":"due-time"}'];
const SWITCH = ['switch-on-a-tool-wake', 'tool:x', 'daily'];

/** A fake door that answers every call with what it was asked; every request body is kept. */
const run = (argv, { resultFor } = {}) => {
  const asked = [];
  const result = main([...argv, '--origin', 'http://127.0.0.1:8788'], {
    env: { EXAMPLE_KEY: KEY }, store: { read: () => KEY, where: 'test key' }, grants: noGrants, state: stateOf({ home: tempFolder(join(tmpdir(), 'example-pin-route-')) }),
    fetchImpl: async (url, init) => {
      asked.push(init.body);
      const body = JSON.parse(init.body);
      if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: { _meta: { [settings.engine.account_meta]: { account_id: 'acct' } }, serverInfo: {}, capabilities: { tools: {} } } });
      return Response.json({ jsonrpc: '2.0', id: body.id, result: resultFor?.(body.params?.arguments) ?? { structuredContent: { asked: body.params?.arguments }, content: [] } });
    },
    wait: async () => {}, localDoor: () => null, computerName: 'Mac', model: null, place: () => ({}),
  });
  return { asked, result };
};

/** The arguments of each call tool request sent, in order: { method, request_key, input, pins? }. */
const envelopes = asked => asked.map(body => JSON.parse(body)).filter(body => body.params?.arguments).map(body => body.params.arguments);

test('op --pin A --pin B sends pins ["A","B"] beside method, request_key and input, and a comma list keeps its order too', async () => {
  const { asked, result } = run([...WRITE, '--pin', 'mac-a', '--pin', 'mac_b', '--request-key', 'k-1']);
  await result;
  const [sent] = envelopes(asked);
  assert.deepEqual(sent.pins, ['mac-a', 'mac_b']);
  assert.deepEqual(sent.input, { tool: 'tool:x', id: 'daily', on: false });
  assert.deepEqual(Object.keys(sent).sort(), ['input', 'method', 'pins', 'request_key']);

  const listed = run(['print-an-engine-request-without-sending-it', ...READ.slice(1), '--pin', 'mac-a,mac_b', '--pin', 'third', '--request-key', 'k-2']);
  assert.deepEqual(JSON.parse(await listed.result), { method: 'wake:list', request_key: 'k-2', pins: ['mac-a', 'mac_b', 'third'], input: { kind: 'due-time' } });
  assert.equal(listed.asked.length, 0, 'a dry run sends nothing');
});

test('schedule on TOOL ID --pin A sends the pins with the switch, and schedule list sends them with the list', async () => {
  const { asked, result } = run([...SWITCH, '--pin', 'mac-a', '--request-key', 'k-3']);
  await result;
  const switches = envelopes(asked).filter(sent => sent.method === 'wake:switch');
  assert.deepEqual(switches.map(sent => [sent.input, sent.pins]), [[{ tool: 'tool:x', id: 'daily', on: true }, ['mac-a']]]);

  const listing = run(['list-the-tool-wakes', '--pin', 'mac-a']);
  await listing.result;
  assert.deepEqual(envelopes(listing.asked).map(sent => [sent.method, sent.pins]), [['wake:list', ['mac-a']]]);
});

test('a call with no --pin sends the same envelope as before: exactly method, request_key and input, and no pins', async () => {
  const { asked, result } = run([...READ, '--request-key', 'k-4']);
  await result;
  const [sent] = envelopes(asked);
  assert.deepEqual(Object.keys(sent).sort(), ['input', 'method', 'request_key']);
  assert.deepEqual(sent.input, { kind: 'due-time' });

  // A schedule list with no --pin is the one call that carries a pin of its own: the probe that asks the engine which
  // computers are carried (command-schedule-names-the-computer.test.mjs). Its method and input are still the wake list's.
  const scheduled = run(['list-the-tool-wakes']);
  await scheduled.result;
  assert.deepEqual(envelopes(scheduled.asked).map(sent => sent.method), ['wake:list']);
  assert.equal(envelopes(scheduled.asked)[0].pins.length, 1);
  assert.match(envelopes(scheduled.asked)[0].pins[0], /^no-such-computer-/);
});

test('a --pin the engine would refuse, or more than 64 of them, is refused before anything is sent', async () => {
  const refusals = [
    [...WRITE, '--pin', 'bad id'],
    [...WRITE, '--pin', 'mac-a,mac.b'],
    [...WRITE, '--pin='],
    [...WRITE, '--pin', 'a'.repeat(129)],
    [...SWITCH, '--pin', 'mac/a'],
    [...WRITE, ...Array.from({ length: 65 }, (_, at) => ['--pin', `mac-${at}`]).flat()],
  ];
  for (const argv of refusals) {
    const { asked, result } = run(argv);
    await assert.rejects(result, error => error instanceof CommandError && error.status === 2, argv.join(' '));
    assert.equal(asked.length, 0, argv.join(' '));
  }
  await assert.rejects(run([...WRITE, '--pin', 'bad id']).result, /--pin names a computer by its id/);
  await assert.rejects(run([...WRITE, ...Array.from({ length: 65 }, (_, at) => ['--pin', `mac-${at}`]).flat()]).result, /at most 64 computers; this names 65/);
});

test('64 pins and a 128-character id are the most the engine takes, and both are sent', async () => {
  const most = Array.from({ length: settings.engine.pins.most }, (_, at) => `mac-${at}`);
  const full = run([...READ, '--pin', most.join(','), '--request-key', 'k-5']);
  await full.result;
  assert.deepEqual(envelopes(full.asked)[0].pins, most);

  const longest = 'a'.repeat(128);
  const named = run([...READ, '--pin', longest, '--request-key', 'k-6']);
  await named.result;
  assert.deepEqual(envelopes(named.asked)[0].pins, [longest]);
});

test('call TOOL JSON --pin A sends pins ["A"] with the tools:run call, as op does, and a refused pin sends nothing', async () => {
  const { asked, result } = run(['run-a-tool', 'tool:x', '{"text":"hi"}', '--pin', 'mac-a', '--request-key', 'k-call']);
  await result;
  const runs = envelopes(asked).filter(sent => sent.method === settings.engine.tools_run);
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].pins, ['mac-a']);
  assert.equal(runs[0].input.tool, 'tool:x');
  const discoveries = envelopes(asked).filter(sent => sent.method === settings.engine.tools_list);
  assert.deepEqual(discoveries.map(sent => [sent.input.tool, sent.pins]), [['tool:x', ['mac-a']]], 'discovery uses the same named computer as execution');

  const unpinned = run(['run-a-tool', 'tool:x', '{"text":"hi"}', '--request-key', 'k-call-2']);
  await unpinned.result;
  const plain = envelopes(unpinned.asked).filter(sent => sent.method === settings.engine.tools_run);
  assert.equal(plain[0].pins, undefined, 'a call with no --pin carries no pins');
  assert.equal(envelopes(unpinned.asked).find(sent => sent.method === settings.engine.tools_list).pins, undefined, 'unpinned discovery stays unpinned');

  const refused = run(['run-a-tool', 'tool:x', '{}', '--pin', 'bad id']);
  await assert.rejects(refused.result, CommandError);
  assert.equal(refused.asked.length, 0, 'nothing was sent');
});

test('a copied tool is discovered on its selected computer before its declared need is used', async () => {
  const tool = 'customer-copy/tool:merge-changes-from-branches';
  const pins = ['mac-a', 'mac_b'];
  const need = { local_doors: [{ name: 'owner-records', required: true }], capabilities: ['read-a-folder'] };
  const { asked, result } = run(['run-a-tool', tool, '{"op":"history"}', '--pin', pins.join(',')], {
    resultFor: args => {
      if (args.method !== settings.engine.tools_list) return { structuredContent: { ran: true }, content: [] };
      if (JSON.stringify(args.pins) !== JSON.stringify(pins)) return { isError: true, structuredContent: { code: 'tools_tool_unknown' }, content: [] };
      return { structuredContent: { id: tool, run: { need } }, content: [] };
    },
  });
  await result;
  const sent = envelopes(asked);
  assert.deepEqual(sent.map(row => [row.method, row.pins]), [[settings.engine.tools_list, pins], [settings.engine.tools_run, pins]]);
  assert.equal(sent[1].input.tool, tool, 'the source-qualified key is unchanged');
  assert.deepEqual(sent[1].need, need, 'the selected tool still supplies its complete declared need');
});

test('a refused discovery on the selected computer never runs the tool elsewhere', async () => {
  const { asked, result } = run(['run-a-tool', 'customer-copy/tool:missing', '{}', '--pin', 'missing-mac'], {
    resultFor: args => args.method === settings.engine.tools_list
      ? { isError: true, structuredContent: { code: 'tools_tool_unknown' }, content: [] }
      : { structuredContent: { ran: true }, content: [] },
  });
  await assert.rejects(result, error => error.code === 'tools_tool_unknown');
  assert.deepEqual(envelopes(asked).map(row => [row.method, row.pins]), [[settings.engine.tools_list, ['missing-mac']]]);
});
