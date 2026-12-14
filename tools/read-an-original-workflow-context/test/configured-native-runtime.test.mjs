import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, delimiter } from 'node:path';
import { checkedReader, configuredPython, nativeWithConfiguredPython, IMPORT_PROBE } from '../do-work/configured-native-runtime.mjs';

function fakePython() {
  const folder = mkdtempSync(join(tmpdir(), 'native-python-fixture-'));
  const program = join(folder, 'python3'); symlinkSync(process.execPath, program);
  return { program, close: () => rmSync(folder, { recursive: true, force: true }) };
}
const proof = executable => ({ protocol: 'configured-native-python/1', executable, version: '3.12.1', certifi: '/sample/certifi.py', psycopg2: '/sample/psycopg2.py', sslrootcert: '/sample/cacert.pem' });

test('private companion resolves only configured Python, probes isolated imports and TLS roots, and leaves other PATH entries untouched', async () => {
  const py = fakePython(); let at;
  try {
    const runtime = await configuredPython([py.program, '-I', '-B', '/sample/sql_here.py', '--lines'], { path: '/sample/kept-path', probe: async (program, args, options) => {
      at = dirname(program); assert.equal(realpathSync(program), realpathSync(py.program));
      assert.deepEqual(args, ['-I', '-c', IMPORT_PROBE]); assert.equal(options.shell, false);
      assert.match(IMPORT_PROBE, /ssl\.create_default_context\(cafile=ca\)/);
      return { stdout: JSON.stringify(proof(realpathSync(py.program))) };
    } });
    assert.equal(runtime.env.PATH, at + delimiter + '/sample/kept-path');
    assert.equal(runtime.proof.configured_program, py.program); assert.ok(existsSync(at));
    runtime.close(); assert.equal(existsSync(at), false);
  } finally { py.close(); }
});

test('missing, malformed and non-Python owner settings cannot select a fallback executable', () => {
  for (const value of [null, [], ['python3'], ['/usr/bin/env', 'python3'], ['/bin/sh'], ['/some/python3', ''], ['/some/python3\nignored']]) {
    assert.throws(() => checkedReader(value), /absolute Python/);
  }
});

test('failed dependencies or a mismatched actual interpreter remove only the private companion', async () => {
  const py = fakePython();
  try {
    for (const bad of ['missing certifi', 'wrong interpreter']) {
      let at;
      await assert.rejects(configuredPython([py.program], { probe: async program => {
        at = dirname(program);
        if (bad === 'missing certifi') throw new Error(bad);
        return { stdout: JSON.stringify(proof('/other/python3')) };
      } }), /unavailable/);
      assert.equal(existsSync(at), false); assert.ok(existsSync(py.program));
    }
  } finally { py.close(); }
});

test('only fixed native answer, show, correction and metadata repair inherit configured Python, with cleanup after success and transport failure', async () => {
  const calls = []; let closed = 0, loaded = 0;
  const prepare = async () => ({ env: { PATH: '/private/companion:/kept/path' }, proof: { version: '3.12' }, close: () => closed++ });
  const owner = async () => { loaded++; return { reader: ['/configured/python3'] }; };
  const run = nativeWithConfiguredPython(async (...args) => { calls.push(args); if (args[0][0] === 'show') throw new Error('lost acknowledgement'); return { code: 0, started: true }; }, '/source', prepare, owner);
  await run(['context', '/run', '-'], '{}', 'ai:actual'); assert.equal(loaded, 0);
  const answer = await run(['answer', '/run', 'audience', '-'], '{}', 'ai:actual');
  assert.deepEqual(calls[1][3], { PATH: '/private/companion:/kept/path' }); assert.deepEqual(answer.native_environment, { version: '3.12' });
  await assert.rejects(run(['show', '/run'], '', 'ai:actual'), /lost acknowledgement/);
  await run(['correct-guarded', '/run', '-'], '{}', 'ai:actual');
  assert.deepEqual(calls.at(-1)[3], { PATH: '/private/companion:/kept/path' });
  await run(['reconcile-run-subject', '/run', '-'], '{"apply":false}', 'ai:actual');
  assert.deepEqual(calls.at(-1)[3], { PATH: '/private/companion:/kept/path' });
  assert.equal(loaded, 4); assert.equal(closed, 4);
});

test('an unavailable configured runtime refuses before the native mutation verb starts', async () => {
  let called = false;
  const run = nativeWithConfiguredPython(async () => { called = true; }, '/source', async () => { throw new Error('missing certifi'); }, async () => ({ reader: ['/configured/python3'] }));
  const answer = await run(['show', '/run'], '', 'ai:actual');
  assert.equal(answer.started, false); assert.equal(answer.environment_refused, true); assert.equal(called, false);
});
