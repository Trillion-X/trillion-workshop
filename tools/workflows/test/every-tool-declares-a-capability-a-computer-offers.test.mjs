// A tool row of invoke kind `computer` names the capabilities it needs (invoke.capabilities). A capability no computer reports
// refuses the run before it starts ("This computer does not offer ..."), so a row may only name an id the engine's capability
// list holds (crates/computer-sandbox-sbpl/computer-capabilities.json in the engine's repository, the owner of the list). Nov 21 2026,
// 6:08 AM CST: tool:send-a-message-on-this-mac named use-the-messages-app, which no computer offers, and the one text it was
// to send went nowhere; four hold-a-computer-quiet rows named close-apps-and-switch-focus, which the engine renamed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { missingFromComputerInput } from '../../../test-helpers/computer-input.mjs';

// The engine's list lives in the engine's own repository, and a push gate runs in a temporary checkout, so the list is found
// by ENGINE_CAPABILITIES_FILE, else in whichever checkout under this Mac's dev folder holds it. Where none does (a clone of this
// repository alone) the test is skipped, and says so.
const LISTED = 'crates/computer-sandbox-sbpl/computer-capabilities.json';
const DEV = join(homedir(), 'dev');
const beside = () => (existsSync(DEV) ? readdirSync(DEV).map(folder => join(DEV, folder, LISTED)) : []);
const LIST = [process.env.ENGINE_CAPABILITIES_FILE, ...beside()].find(path => path && existsSync(path));
const TOOLS = new URL('../../', import.meta.url);

test('every capability a tool row declares is one the engine reports', { skip: LIST ? false : "the engine's computer-capabilities.json is not here; set ENGINE_CAPABILITIES_FILE to it" }, () => {
  const offered = new Set(JSON.parse(readFileSync(LIST, 'utf8')).capabilities.map(capability => capability.id));
  const refused = [];
  for (const folder of readdirSync(TOOLS, { withFileTypes: true }).filter(entry => entry.isDirectory())) {
    const file = new URL(`${folder.name}/what-this-tool-does-and-how-to-run-it.json`, TOOLS);
    if (!existsSync(file)) continue;
    for (const { payload } of JSON.parse(readFileSync(file, 'utf8')).records ?? []) {
      for (const capability of payload?.invoke?.capabilities ?? []) {
        if (!offered.has(capability)) refused.push(`${payload.id} declares ${capability}`);
      }
    }
  }
  assert.deepEqual(refused, [], `No computer offers these capabilities, so these tools cannot run:\n${refused.join('\n')}`);
});

// The engine grants a computer tool only when the person's own run names every capability its card declares under
// input.computer.<capability>, with what each takes (that list's _what). A card whose input_schema does not say so leaves a
// caller guessing: Dec 9 2026, 9:26 PM CST, the ethos session named only drive-the-screen for tool:click-on-this-macs-screen,
// which declares four, and was refused with no way to learn which. test-helpers/write-computer-inputs.mjs writes the property.
test('every computer tool card says, in its input_schema, the capabilities a run must name and what each takes', { skip: LIST ? false : "the engine's computer-capabilities.json is not here; set ENGINE_CAPABILITIES_FILE to it" }, () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  const unsaid = [];
  for (const folder of readdirSync(TOOLS, { withFileTypes: true }).filter(entry => entry.isDirectory())) {
    const file = new URL(`${folder.name}/what-this-tool-does-and-how-to-run-it.json`, TOOLS);
    if (!existsSync(file)) continue;
    for (const { payload } of JSON.parse(readFileSync(file, 'utf8')).records ?? []) {
      if (payload?.invoke?.kind === 'computer') unsaid.push(...missingFromComputerInput(payload, list));
    }
  }
  assert.deepEqual(unsaid, [], `These computer tool cards leave out what a run must name (node test-helpers/write-computer-inputs.mjs writes it):\n${unsaid.join('\n')}`);
});

test('a card whose run names only the capabilities it uses (capabilities_named_by_input) may leave the others optional, never undeclared', () => {
  const list = { capabilities: [{ id: 'start-a-program', parameters: {} }, { id: 'read-a-folder', parameters: { folder: 'folder' } }] };
  const folder = { type: 'object', required: ['folder'], properties: { folder: { type: 'string' } } };
  const card = computer => ({ id: 'tool:made-up', invoke: { kind: 'computer', capabilities: ['start-a-program', 'read-a-folder'], capabilities_named_by_input: true }, input_schema: { properties: { computer } } });
  assert.deepEqual(missingFromComputerInput(card({ required: ['start-a-program'], properties: { 'start-a-program': { type: 'object' }, 'read-a-folder': folder } }), list), []);
  assert.deepEqual(missingFromComputerInput(card({ required: ['start-a-program'], properties: { 'start-a-program': { type: 'object' } } }), list),
    ['tool:made-up: input_schema.properties.computer does not require read-a-folder']);
  const everyOne = card({ required: ['start-a-program'], properties: { 'start-a-program': { type: 'object' }, 'read-a-folder': folder } });
  delete everyOne.invoke.capabilities_named_by_input;
  assert.deepEqual(missingFromComputerInput(everyOne, list), ['tool:made-up: input_schema.properties.computer does not require read-a-folder']);
});
