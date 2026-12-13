// AUTHORED ONLY. Run solely through the existing authorized Mac check owner.
// It creates public toy bytes in a new disposable directory and modifies only
// that new file's ACL. It never accepts a payload path or clears any real ACL.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, chmodSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DARWIN_PRIVATE_ACL_SWIFT, requireNoDarwinAcl } from '../do-work/correct-a-stored-step-on-this-computer.mjs';

if (process.platform !== 'darwin') {
  process.stderr.write('macos_fixture_not_run_on_this_platform\n');
  process.exit(69);
}
const bounded = { encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 4096, stdio: ['ignore', 'pipe', 'pipe'] };
const swiftVersion = execFileSync('/usr/bin/swift', ['--version'], bounded).trim();
const swiftLauncherSha256 = createHash('sha256').update(readFileSync('/usr/bin/swift')).digest('hex');
const folder = mkdtempSync(join(tmpdir(), 'ws3-private-acl-fixture-'));
const path = join(folder, 'public-toy-data.json');
let fd;
try {
  chmodSync(folder, 0o755);
  writeFileSync(path, '{"fixture":"public toy bytes; no private content"}\n', { mode: 0o600, flag: 'wx' });
  fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const before = fstatSync(fd);
  assert.equal(before.mode & 0o777, 0o600);
  requireNoDarwinAcl(fd);

  execFileSync('/bin/chmod', ['+a', 'everyone allow read', path], bounded);
  const after = fstatSync(fd);
  assert.equal(after.dev, before.dev);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mode & 0o777, 0o600);
  assert.throws(() => requireNoDarwinAcl(fd),
    error => error.message === 'private_correction_acl_present');

  process.stdout.write(JSON.stringify({
    scope: 'Two real Mac helper executions on one new disposable toy descriptor; no original private payload or ACL changed.',
    passed: true,
    noAclAccepted: true,
    mode0600WithEveryoneReadAclRefused: true,
    sameDescriptorInode: true,
    swiftVersion,
    swiftLauncherSha256,
    swiftLauncherHashQualification: '/usr/bin/swift launcher bytes, not an invented compiler binary identity.',
    sourceSha256: createHash('sha256').update(DARWIN_PRIVATE_ACL_SWIFT).digest('hex'),
    mode: (after.mode & 0o777).toString(8),
    actualOtherPrincipalReadAttempted: false,
  }) + '\n');
} finally {
  if (fd !== undefined) closeSync(fd);
  rmSync(folder, { recursive: true, force: true });
}
