// tools/talk-to-my-ais-by-voice/test/talk.test.mjs
//
// The turn's pure parts (who is addressed, the route's program, the answer read from what it printed) and one whole
// turn against stand-in hear and speak services on 127.0.0.1 with a stand-in AI program, so nothing here needs a model,
// an account or another computer.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SETTINGS, actorRows, addressed, answerOf, routeCall, talk } from '../do-work/talk.mjs';

const AIS = [
  { name: 'Clive', voice: 'record:voice:clive', route: 'claude-code-session', values: { session: 's-1' } },
  { name: 'Lewis', aliases: ['Lew'], route: 'account-chat', route_on: 'account-turn', values: { chat: 'claude-code:new', to: 'ai:runner' }, default: true },
];

test('a name said first, after a call word, is the AI addressed, and is taken off the words', () => {
  const found = addressed('Hey Clive, what is the capital of France?', AIS);
  assert.equal(found.ai.name, 'Clive');
  assert.equal(found.by, 'name');
  assert.equal(found.words, 'what is the capital of France?');
  assert.equal(addressed('lew: book the court', AIS).ai.name, 'Lewis');
});

test('words that name nobody go to the AI talked to last, else the default, else they are refused', () => {
  assert.equal(addressed('and of Germany', AIS, { name: 'Clive' }).ai.name, 'Clive');
  assert.equal(addressed('and of Germany', AIS, { name: 'Clive' }).words, 'and of Germany');
  assert.equal(addressed('and of Germany', AIS).by, 'default');
  assert.throws(() => addressed('and of Germany', [AIS[0]]), /names none of Clive/);
});

test('a route is filled from the AI row and the words, and goes on in the same chat after a turn', () => {
  const first = routeCall(AIS[1], 'book it', { wait: 60 });
  assert.deepEqual(first.argv, ['trillion', 'say-words-to-an-ai-chat', 'book it', '--in', 'claude-code:new', '--to', 'ai:runner', '--priority', 'urgent', '--wait', '60', '--json']);
  const again = routeCall(AIS[1], 'and Friday', { wait: 60, last: { name: 'Lewis', after: 'record:calendar-task:t-1' } });
  assert.equal(again.route, 'account-turn');
  assert.ok(again.argv.includes('record:calendar-task:t-1'));
  assert.throws(() => routeCall({ name: 'X', route: 'claude-code-session', values: {} }, 'hi', { wait: 1 }), /needs session/);
  assert.throws(() => routeCall({ name: 'X', route: 'nowhere' }, 'hi', { wait: 1 }), /route nowhere, which is none of/);
});

test('the answer is read where the route says it is', () => {
  assert.deepEqual(answerOf(' Paris. \n', { from: 'stdout' }), { reply: 'Paris.', next: {} });
  const printed = JSON.stringify({ tasks: [{ id: 'record:calendar-task:t-2', result: JSON.stringify({ reply: 'Booked.', ai: 'a', on: 'b' }) }] });
  const read = answerOf(printed, SETTINGS.routes['account-chat'].answer);
  assert.equal(read.reply, 'Booked.');
  assert.deepEqual(read.next, { after: 'record:calendar-task:t-2' });
  const waiting = answerOf(JSON.stringify({ task_id: 'record:calendar-task:t-3', note: 'not finished' }), SETTINGS.routes['account-chat'].answer);
  assert.equal(waiting.reply, '');
  assert.equal(waiting.given, 'record:calendar-task:t-3');
});

const serve = handler => new Promise(resolve => {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1', () => resolve(server));
});

test('one whole turn: heard, given to the named AI by its program, said back and kept by identity', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'talk-'));
  const audio = join(folder, 'piece.wav');
  writeFileSync(audio, 'RIFF-stand-in');
  const hearing = await serve((request, response) => { request.resume(); request.on('end', () => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ text: 'Hey Clive, say hello.' })); }); });
  const asked = [];
  const speaking = await serve((request, response) => { let body = ''; request.on('data', chunk => { body += chunk; }); request.on('end', () => { asked.push(JSON.parse(body)); response.end(Buffer.from('WAVE-stand-in')); }); });
  const settings = { ...SETTINGS, routes: { ...SETTINGS.routes, 'stand-in': { argv: ['node', '-e', 'process.stdout.write("Hello from {name}.")'], needs: ['name'], answer: { from: 'stdout' } } } };
  try {
    const result = await talk({
      audio, output: join(folder, 'answers'),
      ais: [{ name: 'Clive', voice: 'record:voice:clive', route: 'stand-in', values: { name: 'Clive' } }],
      hear_url: `http://127.0.0.1:${hearing.address().port}/v1/audio/transcriptions`,
      speak_url: `http://127.0.0.1:${speaking.address().port}/v1/audio/speech`,
    }, settings);
    assert.equal(result.to, 'Clive');
    assert.equal(result.words, 'say hello.');
    assert.equal(result.reply, 'Hello from Clive.');
    assert.deepEqual(asked, [{ input: 'Hello from Clive.', voice: 'record:voice:clive', response_format: 'wav' }]);
    assert.equal(readFileSync(result.sound, 'utf8'), 'WAVE-stand-in');
    assert.match(readdirSync(join(folder, 'answers'))[0], /^1f-[0-9a-f]{64}\.wav$/);
    for (const stage of ['hear_ms', 'answer_ms', 'speak_ms', 'whole_ms']) assert.equal(typeof result.times[stage], 'number');
  } finally {
    hearing.close();
    speaking.close();
  }
});

test('with no ais in the request, the actor rows are read, and each actor answers in the voice its own row names', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'talk-'));
  const audio = join(folder, 'piece.wav');
  writeFileSync(audio, 'RIFF-stand-in');
  const rows = join(folder, 'actors.json');
  const row = (name, voice) => ({ id: `ai:${name.toLowerCase()}`, name, voice, route: 'stand-in', values: { name } });
  writeFileSync(rows, JSON.stringify([row('Ada', 'record:voice:clive'), row('Theo', 'record:voice:daniel'), { voice: 'record:voice:x' }]));
  let line = 'Hey Ada, say hello.';
  const hearing = await serve((request, response) => { request.resume(); request.on('end', () => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ text: line })); }); });
  const asked = [];
  const speaking = await serve((request, response) => { let body = ''; request.on('data', chunk => { body += chunk; }); request.on('end', () => { asked.push(JSON.parse(body)); response.end(Buffer.from(`WAVE-${asked.length}`)); }); });
  const settings = {
    ...SETTINGS,
    actors: { argv: ['cat', rows], timeout_ms: 10000 },
    routes: { ...SETTINGS.routes, 'stand-in': { argv: ['node', '-e', 'process.stdout.write("Hello from {name}.")'], needs: ['name'], answer: { from: 'stdout' } } },
  };
  const urls = { hear_url: `http://127.0.0.1:${hearing.address().port}/x`, speak_url: `http://127.0.0.1:${speaking.address().port}/x` };
  try {
    assert.deepEqual((await actorRows(settings)).map(r => r.name), ['Ada', 'Theo']);  // a row with no name is left out
    const ada = await talk({ audio, output: join(folder, 'answers'), ...urls }, settings);
    line = 'Hey Theo, say hello.';
    const theo = await talk({ audio, output: join(folder, 'answers'), ...urls }, settings);
    assert.deepEqual([ada.to, ada.voice, theo.to, theo.voice], ['Ada', 'record:voice:clive', 'Theo', 'record:voice:daniel']);
    assert.deepEqual(asked.map(a => [a.input, a.voice]), [['Hello from Ada.', 'record:voice:clive'], ['Hello from Theo.', 'record:voice:daniel']]);
    writeFileSync(rows, JSON.stringify([row('Ada', 'record:voice:lewis')]));  // a changed row speaks on the next turn
    line = 'Hey Ada, again.';
    assert.equal((await talk({ audio, output: join(folder, 'answers'), ...urls }, settings)).voice, 'record:voice:lewis');
    await assert.rejects(actorRows({ ...settings, actors: { argv: ['node', '-e', 'process.exit(4)'], timeout_ms: 10000 } }), /The actor rows could not be read: node ended with 4/);
    await assert.rejects(talk({ audio, output: folder, ...urls }, { ...settings, actors: { argv: [], timeout_ms: 10000 } }), /Name the AIs that may be talked to/);
  } finally {
    hearing.close();
    speaking.close();
  }
});

test('--actors names the person\'s own reader on the command line, and each actor answers in its own row\'s voice', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'talk-'));
  const audio = join(folder, 'piece.wav');
  writeFileSync(audio, 'RIFF-stand-in');
  // The stand-in actor answers through a route of the person's own; the shared talk.json is not changed.
  writeFileSync(join(folder, 'actors.json'), JSON.stringify([
    { name: 'Ada', voice: 'record:voice:clive', route: 'account-chat', values: { chat: 'claude-code:new', to: 'ai:ada' } },
  ]));
  const hearing = await serve((request, response) => { request.resume(); request.on('end', () => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ text: 'Hey Ada, hello.' })); }); });
  const asked = [];
  const speaking = await serve((request, response) => { let body = ''; request.on('data', chunk => { body += chunk; }); request.on('end', () => { asked.push(JSON.parse(body)); response.end(Buffer.from('WAVE')); }); });
  const request = join(folder, 'request.json');
  writeFileSync(request, JSON.stringify({ audio, output: join(folder, 'answers'), hear_url: `http://127.0.0.1:${hearing.address().port}/x`, speak_url: `http://127.0.0.1:${speaking.address().port}/x` }));
  // A stand-in `trillion` on PATH answers the account-chat route the way say-words-to-an-ai-chat --json does.
  const bin = join(folder, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'trillion'), `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify({ tasks: [{ id: 'record:calendar-task:t-1', result: JSON.stringify({ reply: 'Hello from Ada.' }) }] })}\nEOF\n`, { mode: 0o755 });
  const talkFile = new URL('../do-work/talk.mjs', import.meta.url).pathname;
  try {
    const printed = await new Promise((resolve, reject) => execFile('node', [talkFile, request, '--actors', `cat '${join(folder, 'actors.json')}'`], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }, (error, stdout, stderr) => (error ? reject(new Error(stderr || stdout || error.message)) : resolve(stdout))));
    const { result } = JSON.parse(printed.trim().split('\n').pop());
    assert.deepEqual([result.to, result.voice], ['Ada', 'record:voice:clive']);
    assert.deepEqual(asked.map(a => a.voice), ['record:voice:clive']);
  } finally {
    hearing.close();
    speaking.close();
  }
});

test('a piece with no words, a missing file and an AI that fails are errors that say which', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'talk-'));
  const audio = join(folder, 'piece.wav');
  writeFileSync(audio, 'RIFF-stand-in');
  await assert.rejects(talk({ audio: join(folder, 'none.wav'), output: folder, ais: AIS }), /is not a file/);
  const silent = await serve((request, response) => { request.resume(); request.on('end', () => response.end(JSON.stringify({ text: ' ' }))); });
  const url = `http://127.0.0.1:${silent.address().port}/v1/audio/transcriptions`;
  try {
    await assert.rejects(talk({ audio, output: folder, ais: AIS, hear_url: url }), /Nothing was heard/);
  } finally { silent.close(); }
  const hearing = await serve((request, response) => { request.resume(); request.on('end', () => response.end(JSON.stringify({ text: 'Clive, hi' }))); });
  const settings = { ...SETTINGS, routes: { ...SETTINGS.routes, failing: { argv: ['node', '-e', 'process.stderr.write("no session");process.exit(3)'], needs: [], answer: { from: 'stdout' } } } };
  try {
    await assert.rejects(talk({ audio, output: folder, ais: [{ name: 'Clive', route: 'failing' }], hear_url: `http://127.0.0.1:${hearing.address().port}/x` }, settings),
      error => /Clive did not answer: node ended with 3: no session/.test(error.message) && error.heard === 'Clive, hi');
  } finally { hearing.close(); }
});
