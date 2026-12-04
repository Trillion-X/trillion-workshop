// tools/choose-an-answerer/test/models-are-reached-only-by-the-one-road.test.mjs
//
// A model is reached through tool:ask-a-model and the chooser over answerer rows (a provider is a row, a refusal moves to the next), never
// by a tool fetching a model's door itself. This test reads every tool's source and fails on a file that names a chat-completions or
// embeddings address, the Claude proxy's port, codex-lb or the local model server's port, unless it is in the road's own folders or in the
// allowed list of today's callers, each with its owner. A caller on the list that no longer names a door must leave the list, so the list
// only shrinks.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import test from 'node:test';

const tools = new URL('../../', import.meta.url).pathname;
const allowed = JSON.parse(readFileSync(new URL('./models-are-reached-only-by-the-one-road.allowed.json', import.meta.url), 'utf8'));
const DOOR = /chat\/completions|:8317\b|:11434\b|codex-lb|api\/embed\b|\/v1\/embeddings|['"`]\/embeddings['"`]/;
const SOURCE = /\.(mjs|js|ts|py)$/;
const skipped = name => name === 'node_modules' || name === 'test' || name === 'tests' || name === '.git' || name === 'trees';

function* files(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) { if (!skipped(entry.name)) yield* files(join(dir, entry.name)); }
    else if (SOURCE.test(entry.name) && !/^test[_-]|[_.-]test\.\w+$/.test(entry.name)) yield join(dir, entry.name);
  }
}

const naming = [...files(tools)]
  .map(file => 'tools/' + relative(tools, file).split(sep).join('/'))
  .filter(path => !allowed.road.some(prefix => path.startsWith(prefix)))
  .filter(path => DOOR.test(readFileSync(join(tools, '..', path), 'utf8')));

test('no tool outside the road and the list of callers to move fetches a model door itself', () => {
  const fresh = naming.filter(path => !allowed.callers_to_move[path]);
  assert.deepEqual(fresh, [], `these files reach a model's door themselves; ask through tool:ask-a-model and the chooser instead: ${fresh.join(', ')}`);
});

test('every caller on the list still names a door, has an owner, and the list only shrinks', () => {
  for (const [path, row] of Object.entries(allowed.callers_to_move)) {
    assert.ok(row.owner && row.why, `${path} needs an owner and a why`);
    assert.ok(naming.includes(path), `${path} no longer names a model door: delete it from the list`);
  }
});
