// The model on the person's own computer answers model calls: the first local server that answers takes a
// conversation or a yes-or-no question, a server that is not running is skipped, and none running is said in words.
// Moved from old trillion test/local-models.test.mjs (and the streaming case from test/keyed-parts.test.mjs).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { askLocal } from '../read-data/models-on-this-computer.mjs';
import rows from '../what-this-tool-does-and-how-to-run-it.json' with { type: 'json' };

const serve = answer => new Promise(resolve => {
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(answer(JSON.parse(body)))); });
  });
  server.listen(0, '127.0.0.1', () => resolve(server));
});
const words = { none: 'No model on this computer answered.', needs_input: 'Give messages or state and questions.' };

test('a job selects its model, structured output and output limit from data', async () => {
  const asked = [];
  const server = await serve(body => { asked.push(body); return { choices: [{ message: { content: '{}' } }] }; });
  const url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  const settings = { most_tokens: 4000, words, classify: [], chat: [
    { id: 'large', url, model: 'large', timeout_seconds: 5 },
    { id: 'small', url, model: 'small', timeout_seconds: 5 },
  ], jobs: { awareness: { models: ['small'], most_tokens: 1200, response_format: { type: 'json_object' } } } };
  try {
    const reply = await askLocal({ job: 'awareness', messages: [{ role: 'user', content: 'Read this' }], max_tokens: 8000 }, settings);
    assert.equal(reply.served_by, 'small');
    assert.equal(asked.length, 1);
    assert.equal(asked[0].max_tokens, 1200);
    assert.deepEqual(asked[0].response_format, { type: 'json_object' });
  } finally { server.close(); }
});

test('a chat row that names a reasoning effort sends it, so a thinking model answers without thinking; a row that names none sends none', async () => {
  const asked = [];
  const server = await serve(body => { asked.push(body); return { choices: [{ message: { content: 'yes' } }] }; });
  const url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  const settings = { most_tokens: 400, words, classify: [], chat: [
    { id: 'thinker', url, model: 'thinker', timeout_seconds: 5, reasoning_effort: 'none' },
    { id: 'plain', url, model: 'plain', timeout_seconds: 5 },
  ], jobs: { say: { models: ['thinker'] }, other: { models: ['plain'] } } };
  try {
    await askLocal({ job: 'say', messages: [{ role: 'user', content: 'hi' }] }, settings);
    await askLocal({ job: 'other', messages: [{ role: 'user', content: 'hi' }] }, settings);
    assert.equal(asked[0].reasoning_effort, 'none');
    assert.equal('reasoning_effort' in asked[1], false);
  } finally { server.close(); }
});

test('an answer lacking the fields its job names is that model\'s failure: the next model is asked, and none means no answer', async () => {
  const asked = [];
  const answers = { small: '{}', large: '{"subject":"Our call","text":"See you Saturday."}' };
  const server = await serve(body => { asked.push(body.model); return { choices: [{ message: { content: answers[body.model] } }] }; });
  const url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  const settings = { most_tokens: 600, retry_after_seconds: 60, words, classify: [], chat: [
    { id: 'small', url, model: 'small', timeout_seconds: 5 },
    { id: 'large', url, model: 'large', timeout_seconds: 5 },
  ], jobs: { reply: { models: ['small', 'large'], response_format: { type: 'json_object' }, answer_has: ['subject', 'text'] } } };
  try {
    const reply = await askLocal({ job: 'reply', messages: [{ role: 'user', content: 'Write it' }] }, settings);
    assert.equal(reply.served_by, 'large');
    assert.deepEqual(asked, ['small', 'large']);
    answers.large = '{"subject":"","text":"Hi"}';
    const none = await askLocal({ job: 'reply', messages: [{ role: 'user', content: 'Write it' }] }, settings);
    assert.equal(none.error, words.none);
    assert.deepEqual(none.tried, [{ id: 'small', why: 'answered without subject, text' }, { id: 'large', why: 'answered without subject' }]);
    assert.deepEqual(asked, ['small', 'large', 'small', 'large'], 'a model that answered is not rested');
  } finally { server.close(); }
});

test('a conversation goes to the first local server that answers; one not running is skipped', async () => {
  const asked = [];
  const server = await serve(body => { asked.push(body); return { choices: [{ message: { content: '{"verdicts":[]}' } }], usage: { prompt_tokens: 12, completion_tokens: 3 } }; });
  const settings = { most_tokens: 512, words, classify: [], chat: [
    { id: 'not-running', url: 'http://127.0.0.1:9/v1/chat/completions', model: 'absent', timeout_seconds: 2 },
    { id: 'here', url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, model: 'small-local', timeout_seconds: 5 },
  ] };
  const reply = await askLocal({ messages: [{ role: 'user', content: 'judge this' }], max_tokens: 4000, temperature: 0 }, settings);
  server.close();
  assert.equal(reply.served_by, 'here');
  assert.equal(reply.model, 'small-local');
  assert.equal(reply.choices[0].message.content, '{"verdicts":[]}');
  assert.deepEqual({ model: asked[0].model, max_tokens: asked[0].max_tokens, temperature: asked[0].temperature, stream: asked[0].stream }, { model: 'small-local', max_tokens: 512, temperature: 0, stream: false });
});

test('the local owner forwards the judge seed to the server and leaves unspecified seeds absent', async () => {
  const asked = [];
  const server = await serve(body => { asked.push(body); return { choices: [{ message: { content: 'ok' } }] }; });
  const settings = { most_tokens: 4, words, chat: [{ id: 'local', model: 'model', url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, timeout_seconds: 2 }] };
  try {
    for (const seed of [1, 2, 3, undefined]) await askLocal({ messages: [], seed, temperature: 0 }, settings);
    assert.deepEqual(asked.map(body => body.seed), [1, 2, 3, undefined]);
    assert.equal(Object.hasOwn(asked[3], 'seed'), false);
  } finally { server.close(); }
});

test('an unresponsive local model is skipped while its retry pause is active', async () => {
  let failedCalls = 0;
  const unavailable = createServer((_request, response) => { failedCalls += 1; response.statusCode = 503; response.end(); });
  await new Promise(resolve => unavailable.listen(0, '127.0.0.1', resolve));
  const fallback = await serve(() => ({ choices: [{ message: { content: 'OK' } }] }));
  const settings = { most_tokens: 2, words, classify: [], retry_after_seconds: 60, chat: [
    { id: 'busy', url: `http://127.0.0.1:${unavailable.address().port}/v1/chat/completions`, model: 'busy', timeout_seconds: 1 },
    { id: 'free', url: `http://127.0.0.1:${fallback.address().port}/v1/chat/completions`, model: 'free', timeout_seconds: 1 },
  ] };
  try {
    assert.equal((await askLocal({ messages: [{ role: 'user', content: 'x' }] }, settings)).served_by, 'free');
    assert.equal((await askLocal({ messages: [{ role: 'user', content: 'x' }] }, settings)).served_by, 'free');
    assert.equal(failedCalls, 1, 'waiting Mac jobs do not each wait on the same known failure');
  } finally { unavailable.close(); fallback.close(); }
});

test('tool definitions and returned calls survive a fallback to another local model', async () => {
  const tools = [{ type: 'function', function: { name: 'read_task', description: 'Read a task', parameters: { type: 'object' } } }];
  const calls = [{ id: 'read-proof', type: 'function', function: { name: 'read_task', arguments: '{"task_id":"proof"}' } }];
  const asked = [];
  const server = await serve(body => { asked.push(body); return { choices: [{ message: { content: '', tool_calls: calls } }] }; });
  const settings = { most_tokens: 512, words, classify: [], chat: [
    { id: 'not-here', url: 'http://127.0.0.1:9/v1/chat/completions', model: 'absent', timeout_seconds: 1 },
    { id: 'local-tools', url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, model: 'local-tools', timeout_seconds: 2 },
  ] };
  try {
    const answer = await askLocal({ messages: [{ role: 'user', content: 'Read the proof task.' }], tools }, settings);
    assert.deepEqual(asked[0].tools, tools);
    assert.deepEqual(answer.choices[0].message.tool_calls, calls);
    assert.equal(answer.served_by, 'local-tools');
  } finally { server.close(); }
});

test('a model that refuses a request it cannot take is not rested, so its other asks still reach it', async () => {
  const noTools = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      if (JSON.parse(body).tools) { response.statusCode = 400; return response.end('{"error":"does not support tools"}'); }
      response.end(JSON.stringify({ choices: [{ message: { content: 'plain answer' } }] }));
    });
  });
  await new Promise(resolve => noTools.listen(0, '127.0.0.1', resolve));
  const withTools = await serve(() => ({ choices: [{ message: { content: '', tool_calls: [{ id: 'a', type: 'function', function: { name: 'f', arguments: '{}' } }] } }] }));
  const settings = { most_tokens: 64, words, classify: [], retry_after_seconds: 60, chat: [
    { id: 'plain', url: `http://127.0.0.1:${noTools.address().port}/v1/chat/completions`, model: 'plain', timeout_seconds: 2 },
    { id: 'tools', url: `http://127.0.0.1:${withTools.address().port}/v1/chat/completions`, model: 'tools', timeout_seconds: 2 },
  ] };
  const tools = [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }];
  try {
    assert.equal((await askLocal({ messages: [{ role: 'user', content: 'x' }], tools }, settings)).served_by, 'tools');
    assert.equal((await askLocal({ messages: [{ role: 'user', content: 'x' }], tools }, settings)).served_by, 'tools');
    assert.equal((await askLocal({ messages: [{ role: 'user', content: 'x' }] }, settings)).served_by, 'plain', 'asked without tools it answers at once');
  } finally { noTools.close(); withTools.close(); }
});

test('when no local model answers, the error says for each model why it did not', async () => {
  const slow = createServer(() => {});
  const failing = createServer((_request, response) => { response.statusCode = 503; response.end(); });
  await Promise.all([slow, failing].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
  const at = server => `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  const settings = { most_tokens: 8, words, classify: [], retry_after_seconds: 60, chat: [
    { id: 'slow', url: at(slow), model: 'slow-why', timeout_seconds: 0.3 },
    { id: 'failing', url: at(failing), model: 'failing-why', timeout_seconds: 1 },
    { id: 'gone', url: 'http://127.0.0.1:9/v1/chat/completions', model: 'gone-why', timeout_seconds: 1 },
  ] };
  try {
    const first = await askLocal({ messages: [{ role: 'user', content: 'x' }] }, settings);
    assert.equal(first.error, words.none);
    assert.deepEqual(first.tried, [{ id: 'slow', why: 'did not answer in time' }, { id: 'failing', why: 'answered 503' }, { id: 'gone', why: 'is not running' }]);
    const second = await askLocal({ messages: [{ role: 'user', content: 'x' }] }, settings);
    assert.deepEqual(second.tried.map(row => row.why), ['is resting after a failure', 'is resting after a failure', 'is resting after a failure']);
  } finally { slow.closeAllConnections(); slow.close(); failing.close(); }
});

test('a background ask timing out does not rest the model for the person\'s work, which tries it and rests it only for what is beneath it', async () => {
  let slow = true;
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => { if (slow) return; response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const settings = { most_tokens: 8, words, classify: [], retry_after_seconds: 60, chat: [
    { id: 'only', url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, model: 'rest-by-priority', timeout_seconds: 0.2 },
  ] };
  const ask = { messages: [{ role: 'user', content: 'x' }] };
  try {
    assert.deepEqual((await askLocal(ask, settings, { priority: 0 })).tried, [{ id: 'only', why: 'did not answer in time' }]);
    assert.deepEqual((await askLocal(ask, settings)).tried.map(({ id, why }) => ({ id, why })), [{ id: 'only', why: 'is resting after a failure' }], 'another background ask is held off');
    slow = false;
    assert.equal((await askLocal(ask, settings, { priority: 5 })).served_by, 'only', 'the person\'s work is not told the model is resting');
    slow = true;
    assert.deepEqual((await askLocal(ask, settings, { priority: 5 })).tried, [{ id: 'only', why: 'did not answer in time' }]);
    assert.deepEqual((await askLocal(ask, settings, { priority: 5 })).tried.map(({ id, why }) => ({ id, why })), [{ id: 'only', why: 'is resting after a failure' }], 'its own failure rests it for equal work');
    assert.deepEqual((await askLocal(ask, settings, { priority: 2 })).tried.map(({ id, why }) => ({ id, why })), [{ id: 'only', why: 'is resting after a failure' }], 'and for work beneath it');
  } finally { server.closeAllConnections(); server.close(); }
});

test('a yes-or-no question goes to the local classifier; nothing running answers in words', async () => {
  const server = await serve(body => ({ answers: { verdict: { type: 'noul', noul: body.state.includes('dentist') ? 0.86 : 0.03 } } }));
  const settings = { most_tokens: 512, words, chat: [], classify: [{ id: 'classifier', url: `http://127.0.0.1:${server.address().port}/v1/systemone`, timeout_seconds: 5 }] };
  const yes = await askLocal({ state: 'remind me to call the dentist', questions: { verdict: { type: 'noul', instructions: 'Does this call for action?' } } }, settings);
  server.close();
  assert.equal(yes.answers.verdict.noul, 0.86);
  assert.deepEqual(await askLocal({ state: 'x', questions: { verdict: {} } }, { ...settings, classify: [] }), { error: words.none, tried: [] });
  assert.deepEqual(await askLocal({}, settings), { error: words.needs_input });
});

test('a classify row asked as a chat answers the probability of yes from the model\'s own word probabilities', async () => {
  const asked = [];
  const server = await serve(body => {
    asked.push(body);
    const yes = body.messages[1].content.includes('Text Morgan') ? -0.01 : -6;
    return { choices: [{ message: { content: yes > -1 ? 'yes' : 'no' }, logprobs: { content: [{ token: yes > -1 ? 'yes' : 'no', logprob: -0.01, top_logprobs: [{ token: 'yes', logprob: yes }, { token: ' Yes', logprob: yes - 3 }, { token: 'no', logprob: yes > -1 ? -5 : -0.01 }] }] } }] };
  });
  const settings = { most_tokens: 512, words, chat: [], classify: [
    { id: 'chat-yes-no', ask: 'chat', url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, model: 'local-chat', prompt: 'Answer with one word: yes or no.', timeout_seconds: 5 },
    { id: 'classifier', url: 'http://127.0.0.1:9/v1/systemone', timeout_seconds: 2 },
  ] };
  const question = { verdict: { type: 'noul', instructions: 'Is there a task to do?', criteria: { true: 'a task to do', false: 'no task' } } };
  const request = await askLocal({ state: "Heard: \"Text Morgan that I'm running late.\"", questions: question }, settings);
  const chatter = await askLocal({ state: 'Heard: "So, let\'s go."', questions: question }, settings);
  server.close();
  assert.equal(request.served_by, 'chat-yes-no');
  assert.ok(request.answers.verdict.noul > 0.99, 'yes and Yes both count as yes');
  assert.ok(chatter.answers.verdict.noul < 0.01);
  assert.deepEqual({ model: asked[0].model, logprobs: asked[0].logprobs, temperature: asked[0].temperature, system: asked[0].messages[0].content }, { model: 'local-chat', logprobs: true, temperature: 0, system: 'Answer with one word: yes or no.' });
  assert.match(asked[0].messages[1].content, /Is there a task to do\? \(yes: a task to do; no: no task\)/);
});

test('yesShare reads the words a model said when it gives no probabilities, and nothing from neither', async () => {
  const { yesShare } = await import('../read-data/models-on-this-computer.mjs');
  assert.equal(yesShare({ message: { content: 'Yes.' } }), 1);
  assert.equal(yesShare({ message: { content: 'no' } }), 0);
  assert.equal(yesShare({ message: { content: 'maybe' } }), null);
});

test('models for this Mac: only models that fit are got, each through the server, and one it has is not got again', async () => {
  const { modelsForThisMac, localModelSettings } = await import('../read-data/models-on-this-computer.mjs');
  const have = new Set(['gemma3:4b']);
  const pulled = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/api/tags') return response.end(JSON.stringify({ models: [...have].map(name => ({ name })) }));
      const { model } = JSON.parse(body);
      pulled.push(model); have.add(model);
      response.end(JSON.stringify({ status: 'success' }));
    });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const at = `http://127.0.0.1:${server.address().port}`;
  const real = localModelSettings();
  const settings = { ...real, disk_spare_gb: -1e9, server: { ...real.server, models: `${at}/api/tags`, pull: `${at}/api/pull` },
    offer: [{ id: 'small', model: 'gemma3:4b', job: 'a', min_memory_gb: 0, size_gb: 1 }, { id: 'mid', model: 'mid:1b', job: 'b', min_memory_gb: 0, size_gb: 1 }, { id: 'huge', model: 'huge:999b', job: 'c', min_memory_gb: 1e9, size_gb: 1 }] };
  try {
    const looked = await modelsForThisMac({}, settings);
    assert.equal(looked.server.running, true);
    assert.deepEqual(looked.models.map(model => [model.id, model.fits, model.have]), [['small', true, true], ['mid', true, false], ['huge', false, false]]);
    assert.ok(looked.mac.memory_gb > 0, 'the Mac says how much memory it has');
    const got = await modelsForThisMac({ get: 'fitting' }, settings);
    assert.deepEqual(pulled, ['mid:1b'], 'only the missing model that fits is downloaded');
    assert.deepEqual(got.got, [{ id: 'mid', done: true }]);
    const refused = await modelsForThisMac({ get: ['huge', 'nope'] }, settings);
    assert.deepEqual(refused.got.map(row => row.error), [settings.words.too_big, settings.words.not_offered]);
  } finally { server.close(); }
});


test('classifier receives its caller deadline while chat requests retain their protocol', async () => {
  const received = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      const deadline = request.headers['x-answer-within-seconds'];
      received.push({ body, deadline });
      response.setHeader('content-type', 'application/json');
      if (body.messages) return response.end(JSON.stringify({ choices: [{ message: { content: 'yes' } }] }));
      // The real classifier refuses a request when its own deadline elapses.
      // This bounded server uses milliseconds to exercise that HTTP contract.
      const patience = Number(deadline ?? 0.005);
      setTimeout(() => {
        response.statusCode = patience >= 0.025 ? 200 : 503;
        response.end(JSON.stringify(patience >= 0.025
          ? { answers: { reuse: { type: 'noul', noul: 0.9 } } }
          : { detail: 'decision did not answer within caller deadline' }));
      }, Math.min(patience * 1000, 25));
    });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const url = 'http://127.0.0.1:' + server.address().port;
  const settings = { most_tokens: 10, words,
    classify: [{ id: 'deadline-classifier', url, timeout_seconds: 0.5 }],
    chat: [{ id: 'deadline-chat', url, model: 'chat', timeout_seconds: 0.5 }],
  };
  const input = { state: 'Existing shared owner is used.', questions: { reuse: { type: 'noul', instructions: 'Is the shared owner used?' } } };
  try {
    const classified = await askLocal(input, settings);
    assert.equal(classified.served_by, 'deadline-classifier');
    assert.equal(classified.answers.reuse.noul, 0.9);
    assert.equal(received[0].deadline, '0.5');
    assert.deepEqual(received[0].body, input);
    const chatted = await askLocal({ messages: [{ role: 'user', content: 'hello' }] }, settings);
    assert.equal(chatted.served_by, 'deadline-chat');
    assert.equal(received[1].deadline, undefined, 'the classifier header is not added to chat');
  } finally { server.closeAllConnections(); await new Promise(done => server.close(done)); }
});

// A yes-or-no question for a decision that was measured and wired to one judge (read-data/models-on-this-computer.json `wired`) is
// asked of that judge alone, so the judge that separated the cases is the one that answers; any other question keeps
// the first classifier that answers. 
test('a wired decision is asked of its own measured judge only', async () => {
  const asked = [];
  const judge = id => serve(() => { asked.push(id); return { answers: { verdict: { type: 'noul', noul: id === 'second' ? 0.9 : 0.1 } } }; });
  const [first, second] = await Promise.all([judge('first'), judge('second')]);
  const row = (id, server) => ({ id, url: `http://127.0.0.1:${server.address().port}/v1/systemone`, timeout_seconds: 2 });
  const settings = { words, chat: [], classify: [row('first', first), row('second', second)], wired: { 'a-decision': 'second' } };
  const question = { state: 'The words', questions: { verdict: { type: 'noul', instructions: 'Is it so?' } } };
  try {
    assert.equal((await askLocal({ job: 'a-decision', ...question }, settings)).served_by, 'second');
    assert.equal((await askLocal(question, settings)).served_by, 'first', 'an unwired question keeps the first classifier');
    assert.deepEqual(asked, ['second', 'first']);
    assert.match((await askLocal({ job: 'a-decision', ...question }, { ...settings, classify: [row('first', first)] })).error, /No model/, 'a wired judge that is not served answers nothing rather than another judge');
  } finally { first.close(); second.close(); }
});

test('the local model chat builds its streamed answer as keyed parts through askLocal', async () => {
  const { createServer } = await import('node:http');
  const { askLocal, localModelSettings } = await import('../read-data/models-on-this-computer.mjs');
  const server = createServer((request, response) => {
    request.resume();
    response.setHeader('content-type', 'text/event-stream');
    for (const piece of ['Trillion ', 'keeps ', 'records.']) response.write(`data: ${JSON.stringify({ model: 'm', choices: [{ delta: { content: piece } }] })}\n\n`);
    response.end('data: [DONE]\n\n');
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try {
    const settings = { ...localModelSettings(), chat: [{ id: 'stand-in', model: 'm', url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, timeout_seconds: 5 }], jobs: {} };
    const reply = await askLocal({ messages: [{ role: 'user', content: 'hi' }], parts: true }, settings);
    assert.equal(reply.choices[0].message.content, 'Trillion keeps records.');
    assert.equal(reply.parts.answer.text, 'Trillion keeps records.');
    assert.equal(reply.seq, 3);
  } finally { server.close(); }
});

test('every row runs on the person\'s computer through run-a-function with no internet; none asks a capability (the restart of the server check is a /bin program the base sandbox starts)', async () => {
  const { readFileSync } = await import('node:fs');
  const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records.map(record => record.payload);
  assert.deepEqual(rows.map(row => [row.id, row.invoke.run.at(-1)]), [['tool:ask-a-model', 'ask'], ['tool:get-free-models', 'fit'], ['tool:check-the-model-server-and-restart-it-if-stuck', 'check'],
    ['tool:turn-texts-into-meaning-vectors', 'ask']]); // the embedding row fab7f76e1 added (Dec 7 2026)
  for (const row of rows) {
    const file = row.invoke.run.at(-1) === 'check' ? 'check-the-model-server.mjs' : 'models-on-this-computer.mjs';
    const module = await import(`../read-data/${file}`);
    assert.equal(row.invoke.kind, 'computer');
    assert.deepEqual(row.invoke.capabilities, []);
    assert.equal(row.invoke.may_reach, undefined);
    assert.deepEqual(row.placements, ['placement:your-computer']);
    assert.equal(row.result_selector, '$.result');
    assert.equal(row.invoke.run[2], `/opt/models-on-this-computer/read-data/${file}`);
    assert.equal(typeof module[row.invoke.run[3]], 'function');
  }
});

test('the shipped settings name every job\'s models, every wired judge and every offered model among the rows', async () => {
  const { localModelSettings } = await import('../read-data/models-on-this-computer.mjs');
  const settings = localModelSettings();
  const chat = new Set(settings.chat.map(row => row.id));
  const embed = new Set(settings.embed.map(row => row.id));
  for (const [id, job] of Object.entries(settings.jobs)) {
    if (job.choose) continue; // a job that chooses lists no model: the answerer rows are ranked
    // A job names chat rows or embedding rows, never both: vectors and words are not one answer.
    const kinds = new Set(job.models.map(model => chat.has(model) ? 'chat' : embed.has(model) ? 'embed' : 'none'));
    assert.ok(!kinds.has('none') && kinds.size === 1, `${id} names ${job.models.join(', ')}`);
  }
  assert.ok(settings.jobs.meaning?.models.every(model => embed.has(model)), 'texts with no job have an embedding job');
  for (const judge of Object.values(settings.wired)) assert.ok(settings.classify.some(row => row.id === judge), judge);
  const served = new Set([...settings.chat, ...settings.classify].map(row => row.model).filter(Boolean));
  for (const offer of settings.offer) assert.ok(served.has(offer.model), `${offer.id} answers at once once got`);
  assert.ok(settings.jobs.default, 'a conversation with no job has a default row');
});

test('a server is named by its door: the port is the one the computer reports, and a door it does not report is passed over in words', async () => {
  const { placed, ask } = await import('../read-data/models-on-this-computer.mjs');
  const shipped = JSON.parse(readFileSync(new URL('../read-data/models-on-this-computer.json', import.meta.url), 'utf8'));
  assert.doesNotMatch(JSON.stringify(shipped), /127\.0\.0\.1|localhost|:\d{4,5}\//, 'no address or port is written in the shared settings');
  const asked = [];
  const server = await serve(body => { asked.push(body); return { choices: [{ message: { content: 'here' } }] }; });
  try {
    const settings = { most_tokens: 8, words: { ...words, not_reported: 'This computer does not report a port named {door}.' },
      chat: [{ id: 'far', door: 'unreported-door', path: '/v1/chat/completions', model: 'far', timeout_seconds: 1 },
        { id: 'near', door: 'model-door', path: '/v1/chat/completions', model: 'near', timeout_seconds: 2 }] };
    const at = placed(settings, { 'model-door': server.address().port, 'bad-door': 80 });
    assert.equal(at.chat[0].url, null);
    assert.equal(at.chat[0].not_reported, 'This computer does not report a port named unreported-door.');
    assert.equal(at.chat[1].url, `http://127.0.0.1:${server.address().port}/v1/chat/completions`);
    assert.equal(placed({ ...settings, chat: [{ ...settings.chat[1], door: 'bad-door' }] }, { 'bad-door': 80 }).chat[0].url, null, 'a port outside 1024-65535 is never used');
    for (const row of rows.records.filter(row => row.payload.invoke?.local_doors))
      assert.deepEqual(row.payload.invoke.stdin, { input: { fill: { from: 'input' } }, local_ports: { fill: { from: 'computer', field: 'local_ports' } } });
    for (const row of rows.records.filter(row => row.payload.invoke?.local_doors)) {
      const doors = row.payload.invoke.local_doors;
      assert.deepEqual(doors.filter(door => typeof door === 'string'), [row.payload.id === 'tool:ask-a-model' ? 'codex-lb' : 'local-model-server'], 'only the door the tool cannot answer without is required');
      const named = new Set(shipped.chat.concat(shipped.classify, shipped.embed).map(item => item.door).concat(shipped.server.door));
      if (row.payload.id === 'tool:turn-texts-into-meaning-vectors') {
        assert.deepEqual(doors, ['local-model-server']);
        assert.equal(row.payload.invoke.key, undefined);
        assert.deepEqual(Object.keys(row.payload.input_schema.properties), ['texts']);
        assert.equal(row.payload.input_schema.additionalProperties, false);
      } else {
        for (const door of named) assert.ok(doors.some(entry => entry === door || entry?.name === door), `${door} is listed`);
      }
    }
    const none = await ask({ input: { messages: [{ role: 'user', content: 'hi' }] }, local_ports: {} });
    assert.ok(none.error, 'with no reported door nothing is asked and the answer says so');
    assert.equal(asked.length, 0);
  } finally { server.close(); }
});

test('texts become one vector each from the embedding row its job names, with the model named; a short answer is that model\'s failure', async () => {
  const asked = [];
  const answers = { first: n => ({ embeddings: [[0.1, 0.2]] }), second: n => ({ embeddings: Array.from({ length: n }, (_, i) => [i, 1, 0]) }) };
  const server = await serve(body => { asked.push(body); return answers[body.model](body.input.length); });
  const url = `http://127.0.0.1:${server.address().port}/api/embed`;
  const settings = { words, retry_after_seconds: 0, chat: [], classify: [], embed: [
    { id: 'first', url, model: 'first', timeout_seconds: 5 }, { id: 'second', url, model: 'second', timeout_seconds: 5 },
  ], jobs: { meaning: { models: ['second'] }, both: { models: ['first', 'second'] } } };
  try {
    const reply = await askLocal({ texts: ['a forehand', 'a backhand'] }, settings);
    assert.deepEqual(reply, { vectors: [[0, 1, 0], [1, 1, 0]], model: 'second', dimensions: 3, served_by: 'second' });
    assert.deepEqual(asked[0], { model: 'second', input: ['a forehand', 'a backhand'] });
    const fell = await askLocal({ job: 'both', texts: ['one', 'two'] }, settings);
    assert.equal(fell.model, 'second', 'one vector for two texts is the first row failing');
    assert.equal((await askLocal({ texts: [] }, settings)).error, words.needs_input);
    assert.equal((await askLocal({ texts: [3] }, settings)).error, words.needs_input);
  } finally { server.close(); }
});

test('a responses-shaped row is asked in the Responses shape and its answer reads as a chat answer', async () => {
  const asked = [];
  const server = await serve(body => { asked.push(body); return { id: 'resp_1', model: 'gpt-x', status: 'completed', output: [{ type: 'reasoning', content: [] }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello ' }, { type: 'output_text', text: 'there' }] }], usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 } }; });
  const url = `http://127.0.0.1:${server.address().port}/v1/responses`;
  const settings = { most_tokens: 4000, words, classify: [], chat: [{ id: 'codex', url, model: 'gpt-x', api_shape: 'responses', timeout_seconds: 5 }], jobs: {} };
  try {
    const reply = await askLocal({ messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Say hi' }], max_tokens: 50 }, settings);
    assert.equal(reply.served_by, 'codex');
    assert.equal(reply.choices[0].message.content, 'Hello there');
    assert.equal(reply.choices[0].finish_reason, 'stop');
    assert.deepEqual(reply.usage, { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 });
    assert.deepEqual(asked[0], { model: 'gpt-x', store: false, stream: false, instructions: 'Be brief.', input: [{ role: 'user', content: 'Say hi' }], max_output_tokens: 50 });
  } finally { server.close(); }
});

test('a responses-shaped row that takes no tools is passed over for that request, and a chat row answers', async () => {
  const chatAsked = [];
  const responses = await serve(() => { throw new Error('not asked'); });
  const chat = await serve(body => { chatAsked.push(body); return { choices: [{ message: { content: 'chat answer' } }] }; });
  const settings = { most_tokens: 4000, words, classify: [], retry_after_seconds: 60, chat: [
    { id: 'codex', url: `http://127.0.0.1:${responses.address().port}/v1/responses`, model: 'gpt-x', api_shape: 'responses', timeout_seconds: 5 },
    { id: 'local', url: `http://127.0.0.1:${chat.address().port}/v1/chat/completions`, model: 'small', timeout_seconds: 5 },
  ], jobs: {} };
  try {
    const reply = await askLocal({ messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: { name: 'f' } }] }, settings);
    assert.equal(reply.served_by, 'local');
    assert.equal(chatAsked.length, 1);
  } finally { responses.close(); chat.close(); }
});

test('a row with a shape the code does not know is passed over with the reason in words', async () => {
  const settings = { most_tokens: 4000, words, classify: [], chat: [{ id: 'odd', url: 'http://127.0.0.1:9/v1/x', model: 'm', api_shape: 'embeddings', timeout_seconds: 1 }], jobs: {} };
  const reply = await askLocal({ messages: [{ role: 'user', content: 'x' }] }, settings);
  assert.equal(reply.error, words.none);
  assert.match(reply.tried[0].why, /no known wire shape/);
});

test('the codex-lb row is DATA: responses shape on its own door, and the ask-a-model tool may read that door', () => {
  const data = JSON.parse(readFileSync(new URL('../read-data/models-on-this-computer.json', import.meta.url), 'utf8'));
  const row = data.chat.find(item => item.id === 'codex-lb-responses');
  assert.deepEqual({ door: row.door, path: row.path, api_shape: row.api_shape }, { door: 'codex-lb', path: '/v1/responses', api_shape: 'responses' });
  assert.ok(data.chat.filter(item => item.id !== row.id).every(item => item.api_shape === 'chat'));
  const ask = rows.records.find(row => row.payload.id === 'tool:ask-a-model');
  assert.ok(ask.payload.invoke.local_doors.includes('codex-lb'));
});

test('a job with its own system words and frame is asked with fill: its last thread lines, braces kept, other channels refused', async () => {
  const asked = [];
  const server = await serve(body => { asked.push(body); return { choices: [{ message: { content: 'ok' } }] }; });
  const url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  const settings = { most_tokens: 300, words: { ...words, not_for_channel: 'The job {job} was made only for its listed channels, not {channel}.' }, classify: [],
    chat: [{ id: 'voice', url, model: 'voice', timeout_seconds: 5 }],
    jobs: { voice: { models: ['voice'], system: 'Write this message as me, in {channel}.', frame: 'Thread so far:\n{thread}\n\nWhat I want to say:\n{draft}', context_lines: 2, channels: ['imessage'] } } };
  try {
    const reply = await askLocal({ job: 'voice', fill: { channel: 'imessage', thread: 'them: one\nme: two\n\nthem: three', draft: 'See you at {6} pm.' } }, settings);
    assert.equal(reply.served_by, 'voice');
    assert.deepEqual(asked[0].messages, [
      { role: 'system', content: 'Write this message as me, in imessage.' },
      { role: 'user', content: 'Thread so far:\nme: two\nthem: three\n\nWhat I want to say:\nSee you at {6} pm.' },
    ]);
    const refused = await askLocal({ job: 'voice', fill: { channel: 'web', thread: '', draft: 'A lesson.' } }, settings);
    assert.equal(refused.error, 'The job voice was made only for its listed channels, not web.');
    assert.equal(asked.length, 1);
  } finally { server.close(); }
});


test('embedding-only entry uses the same local model without a chat door or key', async () => {
  const { ask } = await import('../read-data/models-on-this-computer.mjs');
  const card = rows.records.find(row => row.payload.id === 'tool:turn-texts-into-meaning-vectors').payload;
  assert.deepEqual(card.invoke.local_doors, ['local-model-server']);
  assert.equal(card.invoke.key, undefined);
  assert.deepEqual(card.input_schema.required, ['texts']);
  assert.deepEqual(Object.keys(card.input_schema.properties), ['texts']);
  assert.equal(card.input_schema.additionalProperties, false);
  const requests = [];
  const server = await serve(body => { requests.push(body); return { embeddings: body.input.map(() => Array.from({length:768}, (_, i) => i === 0 ? 1 : 0)) }; });
  try {
    const answer = await ask({ input: { texts: ['one', 'two'] }, local_ports: { 'local-model-server': server.address().port } });
    assert.equal(answer.model, 'embeddinggemma');
    assert.equal(answer.dimensions, 768);
    assert.equal(answer.vectors.length, 2);
    assert.deepEqual(requests[0].input, ['one', 'two']);
    assert.equal(requests.length, 1);
  } finally { server.close(); }
});
