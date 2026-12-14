// Read-only diagnosis of the normal placement attempt for this repair.
// Inputs name only the native checker's output folder. Both source paths are fixed.
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { lstat, open, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';

const [askedOut, ...extra] = process.argv.slice(2);
assert.ok(isAbsolute(askedOut ?? '') && extra.length === 0, 'Supply only the native checker output folder.');
const out = await realpath(askedOut);
assert.ok((await stat(out)).isDirectory(), 'The native output folder must exist.');
const home = await realpath(homedir());
const logs = await realpath(join(home, 'Library/Logs'));
const relativeOutput = relative(logs, out);
assert.ok(relativeOutput === '..' || relativeOutput.startsWith(`..${sep}`) || isAbsolute(relativeOutput), 'Do not write into the source log folder.');
assert.equal(typeof constants.O_NOFOLLOW, 'number', 'This reader requires no-follow file opens.');

async function readTail(name, maximumBytes) {
  const source = join(logs, name);
  let named;
  try { named = await lstat(source); } catch (error) {
    if (error.code === 'ENOENT') return { name, missing: true };
    throw error;
  }
  assert.ok(named.isFile() && !named.isSymbolicLink(), `${name} must be a regular file, not a link.`);
  const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await file.stat();
    assert.equal(before.ino, named.ino, 'The source changed while opening.');
    assert.equal(before.dev, named.dev, 'The source device changed while opening.');
    const length = Math.min(maximumBytes, before.size);
    const bytes = Buffer.alloc(length);
    const start = before.size - length;
    const read = await file.read(bytes, 0, length, start);
    const after = await file.stat();
    return {
      name, size_bytes: before.size, modified_at: before.mtime.toISOString(),
      inode: before.ino, device: before.dev,
      read_from: start, read_bytes: read.bytesRead, tail_only: start > 0,
      changed_during_read: before.size !== after.size || before.mtimeMs !== after.mtimeMs,
      text: bytes.subarray(0, read.bytesRead).toString('utf8'),
    };
  } finally { await file.close(); }
}

const observedAt = new Date().toISOString();
const logTails = [];
for (const [name, maximumBytes] of [
  ['move-places-after-a-workshop-landing.out.log', 128 * 1024],
  ['move-places-after-a-workshop-landing.err.log', 32 * 1024],
]) logTails.push(await readTail(name, maximumBytes));
const report = {
  observed_at: observedAt,
  target_commit: 'cdbd9cdbc5312ec043f7e7339ce23e8cc7a659ec',
  logs: logTails,
  mutations: [],
};
const encoded = `${JSON.stringify(report, null, 2)}\n`;
assert.ok(Buffer.byteLength(encoded) < 1024 * 1024, 'The diagnostic report must remain below 1 MiB.');
const reportPath = join(out, 'reference-template-placement-snapshot.json');
await writeFile(reportPath, encoded, { flag: 'wx' });
console.log(JSON.stringify({ report: reportPath, bytes: Buffer.byteLength(encoded), read_only: true }));
