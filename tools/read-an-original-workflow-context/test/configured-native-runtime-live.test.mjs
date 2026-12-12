import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sqlReader } from '../../run-sql-in-my-database/do-work/sql-reader.mjs';
import { configuredPython, IMPORT_PROBE } from '../do-work/configured-native-runtime.mjs';

test('the real configured SQL Python resolves through the pinned env/python3 -I boundary with certifi, psycopg2 and valid TLS roots', async () => {
  const runtime = await configuredPython(sqlReader());
  try {
    const { stdout } = await promisify(execFile)('/usr/bin/env', ['python3', '-I', '-c', IMPORT_PROBE], {
      env: { ...process.env, ...runtime.env }, encoding: 'utf8', timeout: 10000, maxBuffer: 16384, shell: false,
    });
    const actual = JSON.parse(stdout);
    assert.equal(actual.executable, runtime.proof.executable);
    assert.deepEqual(actual, Object.fromEntries(Object.entries(runtime.proof).filter(([key]) => !['configured_program', 'source'].includes(key))));
    console.log(JSON.stringify({ configured_python: runtime.proof }));
  } finally { runtime.close(); }
});
