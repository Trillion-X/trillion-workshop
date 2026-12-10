// Every field a task command sends to its Workshop task tool is a field that tool's card declares (t18-14, Dec 9 2026).
// The cards close their input (additionalProperties false), so a field the shell sends and the card does not name is refused by
// the engine before the tool runs: `finish-a-task` was refused for sending `action`, which tool:finish-a-task did not declare.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import settings from '../do-work/command.json' with { type: 'json' };
import { argumentsFor, parseArgs } from '../do-work/command.mjs';

const me = { agent_id: 'claude-code-on-mac', ai_id: 'ai:claude-code-on-mac', held_as: [], harness: 'Claude Code', app: 'Claude Code', model: null, provider: 'Anthropic', computer: 'Mac' };
const task = 'record:calendar-task:1';
const cardsFile = new URL('../../plan-tasks-and-todo-lists/what-this-tool-does-and-how-to-run-it.json', import.meta.url);

/** The tool card with this id, wherever the file nests it. */
function cardOf(id, node = JSON.parse(readFileSync(cardsFile, 'utf8'))) {
  if (node && typeof node === 'object') {
    if (node.id === id && node.input_schema) return node;
    for (const child of Object.values(node)) {
      const found = cardOf(id, child);
      if (found) return found;
    }
  }
  return null;
}

const lines = [
  ['give-a-task', 'fix', 'the', 'build'], ['list-tasks'], ['take-a-task'],
  ['finish-a-task', task, 'done.'], ['finish-a-task', task, 'done.', '--summary', 'One line'],
  ['mark-a-task-failed', task, 'it', 'failed'], ['say-what-blocks-a-task', task, 'a', 'sign-in'], ['say-nothing-blocks-a-task', task],
  ['give-a-task-back', task]];

test('every field a task command sends is declared by the card of the tool it sends it to', () => {
  for (const line of lines) {
    const { words, flags } = parseArgs(line.slice(1));
    const { call, input } = argumentsFor(line[0], { words, flags }, { me, requestKey: 'k1' });
    const card = cardOf(settings.tasks.tools[call]);
    assert.ok(card, `${line[0]} sends to ${call}, which has no card`);
    assert.equal(card.input_schema.additionalProperties, false, `${card.id} closes its input`);
    const declared = Object.keys(card.input_schema.properties);
    for (const field of Object.keys(input)) assert.ok(declared.includes(field), `${line[0]} sends ${field}, which ${card.id} does not declare`);
  }
});

test('the finish card takes the one move it makes and no other', () => {
  const { properties } = cardOf('tool:finish-a-task').input_schema;
  assert.deepEqual(properties.action, { type: 'string', const: 'finish', description: properties.action.description });
});
