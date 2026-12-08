// tools/keep-a-postgres-database-on-a-computer/test/reload-does-not-wait.test.mjs
//
// The copy job runs as a unit the server is ordered After=, so its reload of the server must be queued, never waited on: a
// waited reload deadlocked both units on Elestio from Dec 6 to Dec 8 2026. Runs the real script with a stand-in systemctl.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'copy-files-for-a-reader-then-reload.sh');

function run({ changed }) {
  const dir = mkdtempSync(join(tmpdir(), 'reload-no-block-'));
  const bin = join(dir, 'bin');
  execFileSync('mkdir', ['-p', bin]);
  const calls = join(dir, 'calls');
  writeFileSync(join(bin, 'systemctl'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nexit 0\n`);
  chmodSync(join(bin, 'systemctl'), 0o755);
  // GNU install -D -o -g -m as on the server; a stand-in keeps the test the same on any computer and needs no other account.
  writeFileSync(join(bin, 'install'), `#!/bin/sh\nfor a; do from=$to; to=$a; done\nmkdir -p "$(dirname "$to")" && cp "$from" "$to"\n`);
  chmodSync(join(bin, 'install'), 0o755);
  const from = join(dir, 'from.crt');
  const to = join(dir, 'to', 'tls.crt');
  writeFileSync(from, 'new certificate');
  if (!changed) { execFileSync('mkdir', ['-p', dirname(to)]); writeFileSync(to, 'new certificate'); }
  const out = execFileSync('/bin/sh', [SCRIPT], {
    env: { PATH: `${bin}:/usr/bin:/bin`, COPIES: `${from}:${to}`, OWNER: 'postgres', MODE: '0600', RELOAD: 'example-server.service' },
    encoding: 'utf8',
  });
  return { out, calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] };
}

test('a changed copy queues the reload and does not wait for it', () => {
  const { out, calls } = run({ changed: true });
  assert.match(out, /copied and reloaded example-server.service/);
  assert.deepEqual(calls, ['is-active --quiet example-server.service', 'reload --no-block example-server.service']);
});

test('unchanged copies reload nothing', () => {
  const { out, calls } = run({ changed: false });
  assert.match(out, /copies current \(no\)/);
  assert.deepEqual(calls, []);
});
