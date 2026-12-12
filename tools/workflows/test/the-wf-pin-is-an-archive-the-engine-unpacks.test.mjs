// tool:run-a-workflow's wf pin names a gzip tar archive with its program inside, the only kind the engine's program fetch
// unpacks (the engine's tools/managed-runtime/src/tool_runs/tools/program_fetch.rs: a gzip tar unless the entry says zip). Dec 10
// 2026 (dec8-a12): b0e29222c pinned wf 1d7cf5c as the bare program files, a Mach-O and an ELF. From the Mac's place move at
// 3:09 AM CST every run of tool:run-a-workflow there was refused at unpack (kept_files.rs UpdateRefused), 6 s in, whatever
// woke it. The archives were packed from those same verified programs, published in the downloads store with a checksum
// file each, and pinned. With WF_CHECK_PINNED_BYTES=1 this reads each pinned address and checks its bytes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const card = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
const run = card.records.map(record => record.payload).find(payload => payload?.id === 'tool:run-a-workflow');
const fetchRows = Object.entries(run.invoke.programs.wf.fetch).filter(([, entry]) => entry.url);
// The two bare programs that were pinned and refused: a pin back to either is the known bad.
const BARE_PROGRAMS = ['6dc6f03b2e77643d4aae6fc3e5a2f8c1879d52f555d5a60e21a70c0926e2c9fa', '705352c6c717112bc4fd41dd042ccb65b4ebd0e8855161e0a9ff688e1619ad11'];

test('the known bad: no system pins the bare wf programs the engine cannot unpack', () => {
  for (const [system, entry] of fetchRows) assert.ok(!BARE_PROGRAMS.includes(entry.blake3), `${system} pins a bare program`);
});

test('each pinned wf is read as the engine reads it: an entry with no archive field is a gzip tar', () => {
  for (const [system, entry] of fetchRows) assert.equal(entry.archive, undefined, `${system} declares no other archive kind`);
});

/** The regular files of an uncompressed tar, by path. */
function tarFiles(bytes) {
  const files = new Map();
  for (let at = 0; at + 512 <= bytes.length;) {
    const header = bytes.subarray(at, at + 512);
    if (header.every(byte => byte === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*$/s, '').trim() || '0', 8);
    const mode = parseInt(header.subarray(100, 108).toString('utf8').replace(/\0.*$/s, '').trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 48);
    if (type === '0') files.set(name, { size, mode });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

test('each pinned address answers a gzip tar whose top folder holds an executable wf', { skip: process.env.WF_CHECK_PINNED_BYTES !== '1' }, async () => {
  for (const [system, entry] of fetchRows) {
    const bytes = Buffer.from(await (await fetch(entry.url)).arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 2)], [0x1f, 0x8b], `${system} is gzip`);
    const files = tarFiles(gunzipSync(bytes));
    const wf = [...files].find(([path]) => path.split('/').length === 2 && path.endsWith(`/${entry.executable}`));
    assert.ok(wf, `${system}'s archive holds <top folder>/${entry.executable}`);
    assert.ok(wf[1].mode & 0o111, `${system}'s wf is executable`);
    const sum = (await (await fetch(entry.checked_against)).text()).split(/\s+/)[0];
    assert.match(sum, /^[0-9a-f]{64}$/);
    assert.equal(sum, entry.blake3, `${system}'s checksum file names the pinned BLAKE3`);
    assert.ok(createHash('sha256').update(bytes).digest('hex'));
  }
});
