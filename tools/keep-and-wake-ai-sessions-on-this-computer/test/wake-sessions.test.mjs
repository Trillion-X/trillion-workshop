// test/wake-sessions.test.mjs
// harness/wake-sessions.mjs: it starts each handler row that runs by itself, leaves out the rows --skip names, takes the
// account key from the credential it names, and no handler module imports the helper back.

import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadHandlers, settings, startHandlers } from '../harness/wake-sessions.mjs';

const HELPER = fileURLToPath(new URL('../harness/wake-sessions.mjs', import.meta.url));

test('every handler row is a module that runs by itself', async () => {
  const handlers = await loadHandlers();
  assert.deepEqual(handlers.map(handler => handler.path), settings.handlers);
  for (const handler of handlers) {
    assert.equal(typeof handler.start, 'function', `${handler.path} exports start`);
    for (const gone of ['wants', 'handle', 'answers_at_once']) assert.equal(handler[gone], undefined, `${handler.path} takes no events`);
  }
});

test('the helper starts each handler it is given with the key, and one that fails to start does not stop the rest', () => {
  const logged = [];
  const started = startHandlers({ handlers: [{ path: 'bad', start: () => { throw new Error('no'); } }, { path: 'no-start' }, { path: 'good', start: context => ({ key: context.key, origin: context.origin }) }], key: 'k', origin: 'https://app.example.com', log: line => logged.push(line) });
  assert.deepEqual(started, [{ key: 'k', origin: 'https://app.example.com' }]);
  assert.deepEqual(logged, ['bad did not start: no']);
});

test('with every handler row skipped it starts nothing and ends; the key is read from the sealed credential it names', t => {
  const home = tempFolder(join(tmpdir(), 'wake-sessions-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'account-key'), 'a-made-up-key\n', { mode: 0o600 });
  const skips = settings.handlers.flatMap(path => ['--skip', path]);
  const env = { ...process.env, HOME: home, CREDENTIALS_DIRECTORY: home };
  const ran = spawnSync(process.execPath, [HELPER, '--key-credential', 'account-key', '--origin', 'https://app.example.com', ...skips], { env, encoding: 'utf8', timeout: 20_000 });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stderr, '');
  const missing = spawnSync(process.execPath, [HELPER, '--key-credential', 'no-such-key', ...skips], { env, encoding: 'utf8', timeout: 20_000 });
  assert.notEqual(missing.status, 0, 'a credential that is not there ends it');
});

test('no handler module imports the helper back, however deep', () => {
  const harness = resolve(dirname(HELPER));
  const seen = new Set();
  const walk = file => {
    if (seen.has(file)) return;
    seen.add(file);
    assert.notEqual(file, HELPER, `a handler reaches ${HELPER} through its imports`);
    for (const [, spec] of readFileSync(file, 'utf8').matchAll(/^\s*(?:import|export)\s[^'"]*?from\s+['"](\.{1,2}\/[^'"]+)['"]/gm)) walk(resolve(dirname(file), spec));
  };
  for (const path of settings.handlers) walk(resolve(harness, path));
  assert.ok(seen.size > settings.handlers.length);
});
