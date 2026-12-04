import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import test from 'node:test';
import { runOwnedProcess } from '../do-work/run-owned-process.mjs';

test('a failed child retains both existing output streams for an explicit diagnostic reader', async () => {
  await assert.rejects(runOwnedProcess(process.execPath, ['-e',
    'process.stdout.write("source.swift:7: compiler diagnostic\\n"); process.stderr.write("build failed\\n"); process.exitCode = 23;'
  ], { timeoutMs: 5000 }), error => {
    assert.equal(error.message, 'build failed');
    assert.equal(error.stdout, 'source.swift:7: compiler diagnostic\n');
    assert.equal(error.stderr, 'build failed\n');
    assert.equal(error.ownerTermination.worker_exit_code, 23);
    assert.equal(Object.getOwnPropertyDescriptor(error, 'stdout').enumerable, false);
    assert.equal(Object.getOwnPropertyDescriptor(error, 'stderr').enumerable, false);
    assert.equal(inspect(error).includes('source.swift:7: compiler diagnostic'), false);
    return true;
  });
});

test('a stdout-only child failure keeps its diagnostic without replacing the existing error message', async () => {
  await assert.rejects(runOwnedProcess(process.execPath, ['-e',
    'process.stdout.write("only-stdout compiler failure\\n"); process.exitCode = 24;'
  ], { timeoutMs: 5000 }), error => {
    assert.equal(error.message, 'Process exited with code 24.');
    assert.equal(error.stdout, 'only-stdout compiler failure\n');
    assert.equal(error.stderr, '');
    assert.equal(error.ownerTermination.worker_exit_code, 24);
    return true;
  });
});

test('retained failed output still obeys the existing combined byte ceiling', async () => {
  await assert.rejects(runOwnedProcess(process.execPath, ['-e',
    'process.stdout.write("x".repeat(8192));'
  ], { timeoutMs: 5000, maxBytes: 1024 }), error => {
    assert.match(error.message, /too much output/);
    assert.ok(Buffer.byteLength(error.stdout) + Buffer.byteLength(error.stderr) <= 1024);
    return true;
  });
});
