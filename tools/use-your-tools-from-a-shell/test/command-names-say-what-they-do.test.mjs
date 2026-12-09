// tools/use-your-tools-from-a-shell/test/command-names-say-what-they-do.test.mjs
//
// Every command word is a plain sentence that says everything the command does (the finger-point test: independent readers point at the same concrete thing, and every claim in it is literally true):
// no abbreviation, no bare verb with no object, no one name over two jobs. The words are the rows of command.json
// `commands`; the refused words are `commands.refused_words` there, and the abbreviations, particles and the few whole phrases are DATA in refused-command-words.json.
// Dec 1 2026: `give` made a task with --to and said words into an AI's chat with --in, and take, finish and fail named no
// object; this check refuses that class, not those words.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import settings from '../do-work/command.json' with { type: 'json' };
import { COMMAND_WORDS, TASK_COMMANDS, WAKE_COMMANDS, helpText, main, speakFor } from '../do-work/command.mjs';

speakFor({ cli: 'example', site_name: 'Example' });

const refused = JSON.parse(readFileSync(new URL('./refused-command-words.json', import.meta.url), 'utf8'));
const { rows, refused_words: refusedWords } = settings.commands;
const whole = new Map(refused.whole_phrases.map(row => [row.word, row.why]));
const partsOf = word => word.split('-');

test('every command word is a row, once, with one operation no other word runs', () => {
  const words = rows.map(row => row.word);
  assert.equal(new Set(words).size, words.length, 'a word is one row');
  for (const row of rows) {
    assert.equal(typeof row.operation, 'string', `${row.word} names its one operation`);
    assert.ok(row.operation.trim() !== '' && !/\bor\b|\|/.test(row.operation), `${row.word} runs one operation, not a choice of two: ${row.operation}`);
    assert.ok(typeof row.says === 'string' && row.says.trim() !== '', `${row.word} says what it does`);
    assert.ok(['general', 'tasks'].includes(row.group), `${row.word} is in a help group`);
  }
  const operations = rows.map(row => row.operation);
  assert.equal(new Set(operations).size, operations.length, 'no two words run the same operation');
});

const abbreviations = new Set(refused.abbreviations), particles = new Set(refused.particles);
/** Why a word names no object or holds an abbreviation, or null when it passes the rule. */
const failsTheRule = word => {
  const parts = partsOf(word);
  const short = parts.find(part => abbreviations.has(part));
  if (short) return `holds the abbreviation "${short}"`;
  if (whole.has(word)) return null;
  if (parts.length === 1) return 'is one bare word: say what it acts on';
  if (parts.slice(1).every(part => particles.has(part))) return 'is a verb and particles only: say what it acts on';
  return null;
};

test('no command word is an abbreviation, a bare verb with no object, or a word that failed before', () => {
  const old = new Map(refusedWords.map(row => [row.name, row]));
  for (const { word } of rows) {
    assert.match(word, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${word} is plain lowercase words joined by dashes`);
    assert.ok(!old.has(word), `${word} failed the finger-point test before: use ${old.get(word)?.use_instead.join(' or ')}`);
    assert.equal(failsTheRule(word), null, word);
  }
});

test('the rule alone refuses the bare and short words that failed, not only the list of them', () => {
  const caught = refusedWords.map(row => row.name).filter(name => failsTheRule(name) !== null);
  assert.deepEqual(caught, ['setup', 'login', 'logout', 'connection', 'who', 'publish', 'tools', 'call', 'connect', 'op', 'schedule', 'update', 'records', 'tasks', 'give', 'take', 'finish', 'fail', 'hand-on', 'plan', 'stuck', 'release', 'wait', 'resume', 'edit', 'withdraw', 'remove', 'serve']);
});

test('the data holds itself to the same rule: every word to use instead is a row, and every whole phrase says why', () => {
  for (const row of refusedWords) for (const instead of row.use_instead) assert.ok(COMMAND_WORDS.has(instead), `${row.name} names ${instead}, which is no command`);
  for (const row of refused.whole_phrases) {
    assert.ok(COMMAND_WORDS.has(row.word), `${row.word} is a whole phrase but no command`);
    assert.ok(typeof row.why === 'string' && row.why.length > 20, `${row.word} says why every reader points at the same thing`);
  }
});

test('the code answers exactly the rows: every task, wake and direct-call word is a row, and every refused word is no command', async () => {
  for (const word of [...TASK_COMMANDS, ...Object.keys(WAKE_COMMANDS), ...Object.keys(settings.direct_calls.flags)]) assert.ok(COMMAND_WORDS.has(word), `${word} is answered but is no row`);
  for (const { name } of refusedWords) {
    await assert.rejects(main([name], { state: {}, env: {}, localDoor: () => null }), error => error.status === 2 && error.message.startsWith(`Unknown command ${name}.`), `${name} is refused`);
  }
});

test('a renamed word is refused loudly with the words to use instead, so a kept announcement that still names it is told what to change', async () => {
  // Dec 8 2026: a Linux carrier's kept announcement named `op` (renamed Dec 1 2026); the refusal said only "Unknown command op."
  // and the carrier threw it away, so the carrier looked as if the meeting point gave no answer.
  await assert.rejects(main(['op', '--origin', 'https://meeting.example.test', '--address', '@meeting', 'computers:announce', '{}'], { state: {}, env: { EXAMPLE_KEY: 'k' }, localDoor: () => null }), error => {
    assert.equal(error.status, 2);
    assert.match(error.message, /^Unknown command op\. It was renamed: use example run-an-engine-operation or example print-an-engine-request-without-sending-it\. /);
    return true;
  });
  await assert.rejects(main(['no-such-word'], { state: {}, env: {}, localDoor: () => null }), error => error.status === 2 && error.message === 'Unknown command no-such-word. Run example help.');
});

test('help prints every row once, and names no refused word as a command', () => {
  const text = helpText();
  for (const { word } of rows) assert.equal(text.split('\n').filter(line => line.startsWith(`  {cli} ${word} `) || line.trimEnd() === `  {cli} ${word}` || line.startsWith(`  {cli} ${word}  `)).length, 1, `help prints ${word} once`);
  for (const { name } of refusedWords) assert.ok(!text.split('\n').some(line => line.startsWith(`  {cli} ${name} `)), `help names ${name}`);
});
