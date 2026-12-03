// Only the local models the person allowed answer a chat or a yes-or-no decision on this computer (DATA
// allowed_local_models, with his own words in its _why). A chat, classify, jobs or wired entry naming any other local
// model fails here, so a banned model cannot come back by a row.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const settings = JSON.parse(readFileSync(new URL('../read-data/models-on-this-computer.json', import.meta.url), 'utf8'));
const allowed = settings.allowed_local_models;
// A row served on this computer is one whose door is a local door; codex-lb and the Claude proxy are the non-local routes the jobs take.
const local = row => !['codex-lb', 'claude-proxy'].includes(row.door);
const known = new Set([...allowed.classify, ...allowed.chat, ...allowed.undecided]);

test('the allowed list says why, in the person\'s own words', () => {
  assert.match(allowed._why, /decider 2b is ALL i want/);
  assert.match(allowed._why, /update all teh fuckign palces to use the deciddebr 2b model/);
  assert.deepEqual(allowed.classify, ['decider-2b']);
});

test('every local classify row is an allowed one', () => {
  for (const row of settings.classify.filter(local)) assert.ok(allowed.classify.includes(row.id), `classify row ${row.id} is not allowed`);
});

test('every local chat row is allowed or left for the person to decide', () => {
  for (const row of settings.chat.filter(local)) assert.ok(known.has(row.id), `chat row ${row.id} is not allowed`);
});

test('every decision is wired to an allowed classify row', () => {
  for (const [decision, row] of Object.entries(settings.wired)) assert.ok(allowed.classify.includes(row), `${decision} is wired to ${row}`);
});

test('no job names a local chat model but the ones left for the person, and a generative job chooses an answerer', () => {
  const chat = new Map(settings.chat.map(row => [row.id, row]));
  for (const [name, job] of Object.entries(settings.jobs)) {
    for (const id of job.models ?? []) {
      const row = chat.get(id);
      if (!row) continue; // an embed row
      assert.ok(!local(row) || known.has(id), `job ${name} names local chat row ${id}`);
    }
    if ((job.models ?? []).includes('codex-lb-responses') && !['check-words-against-copy-rules', 'codex-lb-answer'].includes(name)) assert.ok(job.choose, `job ${name} goes to the answerers`);
  }
});

test('the server check loads no chat model', () => {
  const health = settings.server.health;
  for (const model of [health.probe_model, health.standby_model]) assert.ok((settings.embed ?? []).some(row => row.model === model), `${model} is not an embed model`);
});
