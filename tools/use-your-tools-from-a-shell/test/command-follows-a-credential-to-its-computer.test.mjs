// tools/use-your-tools-from-a-shell/test/command-follows-a-credential-to-its-computer.test.mjs
//
// An unpinned `call` or `op` refused because the credential it needs is kept only on another computer (the engine's
// tools_tool_credential_needs_computer, its detail naming that computer in `needs_computer`) is sent once more, pinned to
// that computer, and says which computer answered. Exactly one hop: a pinned call is never sent on, the hop's own refusal
// is said as it is, and a refusal whose detail names no computer (only words) is never read for one. Nov 28 2026, 11:02 PM
// CST: unpinned Mac calls moved from the gateway (answered by Elestio) to the Mac's own engine, and every credential the
// Nov 25 database moves had left only on Elestio was refused on the Mac as not held.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import settings from '../do-work/command.json' with { type: 'json' };
import { main, stateOf, speakFor, needsComputerOf } from '../do-work/command.mjs';

speakFor({ cli: 'example', site_name: 'Example' });

const KEY = `nm_${'ef'.repeat(16)}`;
const noGrants = { where: 'test sign-in', read: () => null, write: () => {}, forget: () => {} };
const CODE = settings.engine.needs_computer.code;
const words = computer => `The credential this tool needs is kept only on "${computer}", which a run on this computer cannot reach.`;
const keptOn = computer => ({ code: CODE, cause: 'secrets::copies@src/secrets/copies.rs:198:70:refusal#abc',
  detail: { why: CODE, needs_computer: computer, words: words(computer) } });

/** A door that answers each call tool request by `answer(envelope)`: an object is the call's structured answer, and
 *  `{ refused }` refuses it with that structured answer. Every envelope sent is kept, and every line said. */
const run = (argv, answer) => {
  const sent = [];
  const said = [];
  const result = main([...argv, '--origin', 'http://127.0.0.1:8788'], {
    env: { EXAMPLE_KEY: KEY }, store: { read: () => KEY, where: 'test key' }, grants: noGrants,
    state: stateOf({ home: tempFolder(join(tmpdir(), 'example-follows-credential-')) }),
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: { _meta: { [settings.engine.account_meta]: { account_id: 'acct' } }, serverInfo: {}, capabilities: { tools: {} } } });
      const envelope = body.params?.arguments;
      if (envelope?.method !== settings.engine.tools_run && envelope?.method !== 'secrets:names') {
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { structuredContent: {}, content: [] } });
      }
      sent.push(envelope);
      const given = answer(envelope);
      if (given.refused) return Response.json({ jsonrpc: '2.0', id: body.id, result: { isError: true, structuredContent: given.refused, content: [] } });
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { structuredContent: given, content: [] } });
    },
    wait: async () => {}, localDoor: () => null, computerName: 'Mac', model: null, place: () => ({}), say: line => said.push(line),
  });
  return { sent, said, result };
};

const CALL = ['run-a-tool', 'tool:run-sql-in-my-database', '{"database":"ethos_for_who_runs_it","sql":"select 1"}'];
const runs = sent => sent.filter(envelope => envelope.method === settings.engine.tools_run);

test('an unpinned call refused as kept only on another computer is sent once there, pinned, and says it answered there', async () => {
  const { sent, said, result } = run(CALL, envelope => (envelope.pins?.includes('always-on') ? { rows: [{ one: 1 }] } : { refused: keptOn('always-on') }));
  const answer = JSON.parse(await result);
  assert.deepEqual(answer.rows, [{ one: 1 }]);
  assert.deepEqual(runs(sent).map(envelope => envelope.pins ?? null), [null, ['always-on']], 'the first unpinned, the second pinned to the named computer');
  assert.deepEqual(runs(sent)[1].input, runs(sent)[0].input, 'the same call, unchanged');
  assert.ok(said.some(line => line.includes('only on computer always-on')), said.join('\n'));
  assert.ok(said.some(line => line.includes('Pinned to computer always-on.')), said.join('\n'));
});

test('an op is followed the same way', async () => {
  const { sent, result } = run(['run-an-engine-operation', 'tools:run', '{"tool":"tool:x","input":{}}'], envelope => (envelope.pins?.length ? { done: true } : { refused: keptOn('always-on') }));
  assert.deepEqual(JSON.parse(await result), { done: true });
  assert.deepEqual(runs(sent).map(envelope => envelope.pins ?? null), [null, ['always-on']]);
});

test('one hop only: the hop refused again is said as it is, with no third send', async () => {
  const { sent, result } = run(CALL, envelope => ({ refused: keptOn(envelope.pins?.length ? 'third-computer' : 'always-on') }));
  await assert.rejects(result, error => error.message.startsWith(words('third-computer')));
  assert.equal(runs(sent).length, 2);
});

test('a pinned call is never sent on: the person chose its computer', async () => {
  const { sent, result } = run([...CALL, '--pin', 'this-mac'], () => ({ refused: keptOn('always-on') }));
  await assert.rejects(result, error => error.message.startsWith(words('always-on')));
  assert.equal(runs(sent).length, 1);
});

test('a refusal that names no computer as a field (words only, or not held) is said as it is and sent nowhere', async () => {
  const wordsOnly = run(CALL, () => ({ refused: { code: CODE, detail: words('always-on') } }));
  await assert.rejects(wordsOnly.result, error => error.message.startsWith(words('always-on')));
  assert.equal(runs(wordsOnly.sent).length, 1, 'the words are never read for a computer');
  const notHeld = run(CALL, () => ({ refused: { code: 'tools_tool_credential_unavailable', detail: 'A credential the tool names is not held.' } }));
  await assert.rejects(notHeld.result, error => error.message.startsWith('A credential the tool names is not held.'));
  assert.equal(runs(notHeld.sent).length, 1);
});

test('needsComputerOf reads only the field, and only an id the pin rule accepts', () => {
  const refused = computer => ({ code: CODE, answer: { detail: { needs_computer: computer } } });
  assert.equal(needsComputerOf(refused('always-on'), []), 'always-on');
  assert.equal(needsComputerOf(refused('always-on'), ['this-mac']), null);
  assert.equal(needsComputerOf(refused('not a computer/../x'), []), null);
  assert.equal(needsComputerOf({ code: 'tools_tool_credential_unavailable', answer: { detail: { needs_computer: 'always-on' } } }, []), null);
});

// The one helper every caller of a door goes through (main's op and call, and door-op.mjs for programs such as wf).
test('sendFollowingTheCopy: an unpinned refusal naming a computer is sent there once, with that pin, through the client for it', async () => {
  const { sendFollowingTheCopy } = await import('../do-work/command.mjs');
  const sends = [];
  const said = [];
  const send = async (client, pins) => {
    sends.push([client, pins]);
    if (pins.length === 0) throw Object.assign(new Error('kept elsewhere'), { code: CODE, answer: { detail: { needs_computer: 'always-on' } } });
    return 'rows';
  };
  const sent = await sendFollowingTheCopy({ client: 'here', send, clientFor: computer => `door-for-${computer}`, said: words => said.push(words) });
  assert.deepEqual(sent, { answer: 'rows', client: 'door-for-always-on', pins: ['always-on'] });
  assert.deepEqual(sends, [['here', []], ['door-for-always-on', ['always-on']]]);
  assert.ok(said[0].includes('always-on'));
});

test('sendFollowingTheCopy: a pinned send, and a refusal with no computer field, are thrown as they are with one send', async () => {
  const { sendFollowingTheCopy } = await import('../do-work/command.mjs');
  for (const [pins, refusal] of [[['this-mac'], { code: CODE, answer: { detail: { needs_computer: 'always-on' } } }], [[], { code: 'tools_tool_credential_unavailable' }]]) {
    let count = 0;
    const send = async () => { count += 1; throw Object.assign(new Error('refused'), refusal); };
    await assert.rejects(sendFollowingTheCopy({ client: 'here', pins, send, clientFor: () => 'there' }), /refused/);
    assert.equal(count, 1);
  }
});

test('a program request and a typed op take the same door: unpinned to the local door for this site, pinned to the gateway', async () => {
  const { doorOfThisCommand } = await import('../do-work/command.mjs');
  const site = 'https://site.example';
  const localMcp = 'http://127.0.0.1:9/mcp';
  const credential = { kind: 'sign-in', origin: site, resource: `${site}/mcp` };
  const state = { site: () => site };
  const unpinned = doorOfThisCommand({ credential, pinned: false, env: {}, state, localMcp });
  assert.equal(unpinned.mcp, localMcp);
  assert.equal(unpinned.local, true);
  const pinned = doorOfThisCommand({ credential, pinned: true, env: {}, state, localMcp });
  assert.equal(pinned.mcp, `${site}/mcp`);
  assert.equal(pinned.local, false);
  // A sign-in made for another site never goes to this computer's door, pinned or not.
  const elsewhere = doorOfThisCommand({ credential: { ...credential, resource: 'https://other.example/mcp' }, env: {}, state, localMcp });
  assert.equal(elsewhere.local, false);
  // No site file: the sign-in's own site, as before.
  const noSite = doorOfThisCommand({ credential, env: {}, state: { site: () => null }, localMcp });
  assert.equal(noSite.mcp, `${site}/mcp`);
});
