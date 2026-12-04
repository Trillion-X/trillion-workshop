// tool:open-in-ai (read-data/open-in-ai.mjs): a prompt opened in an allowlisted local AI app, through argv lists only.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { openInAi, launchOf } from '../read-data/open-in-ai.mjs';

const home = tempFolder(join(tmpdir(), 'open-in-ai-'));
mkdirSync(join(home, 'Applications/Claude.app'), { recursive: true });
const spawned = [];
const pretend = (command, args, options) => {
  spawned.push({ command, args, options });
  const child = new EventEmitter();
  child.unref = () => {};
  setImmediate(() => {
    if (command === '/missing') child.emit('error', Object.assign(new Error('x'), { code: 'ENOENT' }));
    else { child.emit('spawn'); child.emit('exit', 0, null); }
  });
  return child;
};
const PROMPT = 'Fix "the bug" & $(rm -rf ~) `x`; then stop';

test('a URL launch passes the prompt as one percent-encoded argument to the opener, never through a shell', async () => {
  const done = await openInAi({ app: 'claude-code', prompt: PROMPT }, { spawnImpl: pretend, home });
  assert.equal(done.outcome, 'launched');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].command, '/usr/bin/open');
  assert.deepEqual(spawned[0].args, [`claude://code/new?q=${encodeURIComponent(PROMPT)}`]);
  assert.equal(JSON.stringify(done).includes('rm -rf'), false, 'the prompt is not echoed');
  assert.equal(done.prompt_chars, PROMPT.length);
});

test('a URL launch remains pending after spawn until its opener exits successfully', async () => {
  const child = new EventEmitter();
  let unrefs = 0, settled = false;
  child.unref = () => { unrefs += 1; };
  const pending = openInAi({ app: 'claude-code', prompt: PROMPT }, { spawnImpl: () => child, home }).then(answer => { settled = true; return answer; });
  child.emit('spawn');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, 'starting the opener does not prove that it accepted the URL');
  assert.equal(unrefs, 0, 'the tool keeps its opener alive while awaiting the handoff');
  child.emit('exit', 0, null);
  assert.equal((await pending).outcome, 'launched');
});

for (const [name, code, signal, message] of [
  ['nonzero exit after spawn', 7, null, /status 7/],
  ['signal after spawn', null, 'SIGTERM', /SIGTERM/],
]) test(`a URL launch refuses ${name} without exposing the prompt`, async () => {
  const child = new EventEmitter();
  child.unref = () => {};
  const pending = openInAi({ app: 'claude-code', prompt: PROMPT }, { spawnImpl: () => child, home });
  child.emit('spawn');
  await new Promise(resolve => setImmediate(resolve));
  child.emit('exit', code, signal);
  const answer = await pending;
  assert.equal(answer.outcome, 'refused');
  assert.match(answer.said, message);
  assert.equal(JSON.stringify(answer).includes(PROMPT), false);
  assert.equal(JSON.stringify(answer).includes(encodeURIComponent(PROMPT)), false);
});

test('a URL launch refuses a spawn failure and does not turn a later exit into success', async () => {
  const child = new EventEmitter();
  child.unref = () => {};
  const pending = openInAi({ app: 'claude-code', prompt: PROMPT }, { spawnImpl: () => child, home });
  child.emit('error', Object.assign(new Error(PROMPT), { code: 'EACCES' }));
  child.emit('exit', 0, null);
  const answer = await pending;
  assert.equal(answer.outcome, 'refused');
  assert.match(answer.said, /EACCES/);
  assert.equal(JSON.stringify(answer).includes(PROMPT), false);
});

test('real URL opener processes distinguish accepted handoff, nonzero exit, signal and missing executable', async () => {
  const words = (await import('../read-data/open-in-ai.json', { with: { type: 'json' } })).default.words;
  for (const [name, source, wanted, said] of [
    ['accepted', 'process.exit(0);', 'launched', null],
    ['refused', 'process.exit(7);', 'refused', /status 7/],
    ['terminated', "process.kill(process.pid, 'SIGTERM');", 'refused', /SIGTERM/],
    ['missing', '', 'refused', /ENOENT/],
  ]) {
    const openerScript = join(home, `opener-${name}.mjs`);
    writeFileSync(openerScript, source);
    const rules = { opener: name === 'missing' ? join(home, 'missing-opener') : process.execPath, max_prompt_chars: 20000, words,
      apps: [{ id: 'fixture', label: 'Fixture', installed: [home], launch: { kind: 'url', url: openerScript } }] };
    const answer = await openInAi({ app: 'fixture', prompt: PROMPT }, { home, rules });
    assert.equal(answer.outcome, wanted, name);
    if (said) assert.match(answer.said, said, name);
    assert.equal(JSON.stringify(answer).includes(PROMPT), false, name);
  }
});

test('an app that is not installed, not in the rows, or given a bad prompt or folder is typed, and nothing runs', async () => {
  spawned.length = 0;
  assert.equal((await openInAi({ app: 'codex', prompt: 'hi' }, { spawnImpl: pretend, home })).outcome, 'app_missing');
  const unknown = await openInAi({ app: 'bash', prompt: 'hi' }, { spawnImpl: pretend, home });
  assert.equal(unknown.outcome, 'refused'); assert.match(unknown.said, /opens: claude-code, codex/);
  assert.equal((await openInAi({ app: 'claude-code', prompt: '  ' }, { spawnImpl: pretend, home })).outcome, 'refused');
  assert.equal((await openInAi({ app: 'claude-code', prompt: 'x'.repeat(20001) }, { spawnImpl: pretend, home })).outcome, 'refused');
  assert.match((await openInAi({ app: 'claude-code', prompt: 'hi', folder: join(home, 'nope') }, { spawnImpl: pretend, home })).said, /not a folder that exists/);
  assert.equal(spawned.length, 0);
});

test('an argv row runs its list as it is in the folder the person named, the prompt standing for one argument', async () => {
  spawned.length = 0;
  const rules = { opener: '/usr/bin/open', max_prompt_chars: 100, words: JSON.parse(JSON.stringify((await import('../read-data/open-in-ai.json', { with: { type: 'json' } })).default.words)),
    apps: [{ id: 'tool', label: 'Tool', installed: [home], needs_folder: true, launch: { kind: 'argv', argv: ['/usr/local/bin/tool', '--prompt', '{prompt}'] } }] };
  const folder = join(home, 'work'); mkdirSync(folder);
  assert.equal((await openInAi({ app: 'tool', prompt: 'go' }, { spawnImpl: pretend, home, rules })).outcome, 'refused', 'a required folder must be named');
  const done = await openInAi({ app: 'tool', prompt: PROMPT.slice(0, 40), folder }, { spawnImpl: pretend, home, rules });
  assert.equal(done.outcome, 'launched');
  assert.deepEqual(spawned[0].args, ['--prompt', PROMPT.slice(0, 40)]);
  assert.equal(spawned[0].options.cwd, realpathSync(folder));
  const failing = { ...rules, apps: [{ ...rules.apps[0], launch: { kind: 'argv', argv: ['/missing', '{prompt}'] } }] };
  const lost = await openInAi({ app: 'tool', prompt: 'go', folder }, { spawnImpl: pretend, home, rules: failing });
  assert.equal(lost.outcome, 'refused'); assert.match(lost.said, /ENOENT/);
});

test('an argv app still returns after spawn without waiting for the app to close', async () => {
  const child = new EventEmitter();
  let unrefs = 0;
  child.unref = () => { unrefs += 1; };
  const words = (await import('../read-data/open-in-ai.json', { with: { type: 'json' } })).default.words;
  const rules = { max_prompt_chars: 20000, words,
    apps: [{ id: 'fixture', label: 'Fixture', installed: [home], launch: { kind: 'argv', argv: ['/app', '{prompt}'] } }] };
  const pending = openInAi({ app: 'fixture', prompt: PROMPT }, { spawnImpl: () => child, home, rules });
  child.emit('spawn');
  assert.equal((await pending).outcome, 'launched');
  assert.equal(unrefs, 1);
});

test('dry_run shows the argv without running it', async () => {
  spawned.length = 0;
  const shown = await openInAi({ app: 'claude-code', prompt: 'hello', dry_run: true }, { spawnImpl: pretend, home });
  assert.equal(spawned.length, 0);
  assert.deepEqual(shown.argv, ['/usr/bin/open', 'claude://code/new?q=<prompt>']);
  assert.equal(launchOf({ launch: { kind: 'url', url: 'codex://new?prompt={prompt}' } }, { prompt: 'a b' }).args[0], 'codex://new?prompt=a%20b');
});

test('the Workshop row runs openInAi through the run-a-function command, on the person\'s computer', async () => {
  const rows = (await import('../what-this-tool-does-and-how-to-run-it.json', { with: { type: 'json' } })).default.records.map(row => row.payload);
  const row = rows.find(each => each.id === 'tool:open-in-ai');
  assert.equal(row.invoke.kind, 'computer');
  assert.deepEqual(row.invoke.run.slice(-2), ['/opt/open-a-prompt-in-a-local-ai-app/read-data/open-in-ai.mjs', 'openInAi']);
  assert.deepEqual(row.input_schema.required, ['app', 'prompt']);
});
