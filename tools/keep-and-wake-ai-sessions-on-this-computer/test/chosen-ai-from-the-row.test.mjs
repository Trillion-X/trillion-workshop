// tools/keep-and-wake-ai-sessions-on-this-computer/test/chosen-ai-from-the-row.test.mjs
//
// Retired worker settings remain historical, not an authority for ordinary explicit harness settings.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { aiOrder, chooseAi, chosenAi, computerSettings } from '../harness/chosen-ai.mjs';

const computer = () => {
  const root = mkdtempSync(join(tmpdir(), 'chosen-ai-'));
  const rules = { folder: join(root, 'wake-sessions'), settings_file: 'settings.json', taker_state_folder: join(root, 'take-open-work') };
  const row = values => { mkdirSync(rules.taker_state_folder, { recursive: true }); writeFileSync(join(rules.taker_state_folder, 'take-open-work.computer.json'), JSON.stringify(values)); };
  return { rules, row, done: () => rmSync(root, { recursive: true, force: true }) };
};

it('nothing chosen anywhere is still nothing chosen', () => {
  const { rules, done } = computer();
  try {
    assert.equal(chosenAi(rules), null);
    assert.deepEqual(aiOrder(rules), []);
    assert.deepEqual(computerSettings(rules), {});
  } finally { done(); }
});

it('a retired row cannot supply AI choices or task store', () => {
  const { rules, row, done } = computer();
  try {
    row({ chosen_ai: 'claude', then_ai: ['codex'], tasks_store: 'some-store-connection' });
    assert.equal(chosenAi(rules), null);
    assert.deepEqual(aiOrder(rules), []);
    assert.deepEqual(computerSettings(rules), {});
  } finally { done(); }
});

it('an explicit local choice is preserved without inheriting old worker fields', () => {
  const { rules, row, done } = computer();
  try {
    row({ chosen_ai: 'claude', then_ai: ['codex'], tasks_store: 'some-store-connection' });
    chooseAi('codex', rules);
    assert.equal(chosenAi(rules), 'codex');
    assert.deepEqual(aiOrder(rules), ['codex']);
    assert.equal(computerSettings(rules).tasks_store, undefined, 'a retired row cannot supply settings');
  } finally { done(); }
});

it('a row file that is not an object, or unreadable, adds nothing', () => {
  const { rules, done } = computer();
  try {
    mkdirSync(rules.taker_state_folder, { recursive: true });
    writeFileSync(join(rules.taker_state_folder, 'take-open-work.computer.json'), '["claude"]');
    assert.equal(chosenAi(rules), null);
    writeFileSync(join(rules.taker_state_folder, 'take-open-work.computer.json'), '{not json');
    assert.equal(chosenAi(rules), null);
  } finally { done(); }
});
