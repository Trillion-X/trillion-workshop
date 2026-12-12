// Every program a card pins (invoke.programs.<name>.fetch.<system>) is an archive of the kind the engine unpacks, read by its
// bytes. The engine's program fetch (tools/managed-runtime/src/tool_runs/tools/program_fetch.rs, enum ProgramArchive) knows
// two kinds: `tgz`, the default when an entry has no `archive` field, unpacked as a gzip tar (kept_files.rs `unpack`), and
// `zip` (package_fetch/zip.rs). Bytes of any other kind are refused at unpack (Failure::UpdateRefused), so no run of the tool
// starts on any computer whose place holds the card.
//
// Known bad (Dec 10 2026, dec8-a12): Workshop b0e29222c pinned tool:run-a-workflow's wf 1d7cf5c as the bare program files, a
// Mach-O (BLAKE3 6dc6f03b) and an ELF (705352c6), with no archive field. Its BLAKE3s were right and every offline check passed;
// from the Mac's place move at 3:09 AM CST every run of tool:run-a-workflow there was refused 6 s in, until b9402a244 pinned
// gzip tars of the same programs. This file reads the first bytes of every pinned address (a ranged read of 8 bytes each), so
// that pin fails here by its bytes; a read that fails is a failure, never a pass. PINNED_ADDRESSES_OFFLINE=1 skips the reads
// on a computer with no network; the kinds test still runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CARD, folders, tools } from '../test-helpers/tool-rows.mjs';

// The engine's ProgramArchive, serde kebab-case: an absent field is tgz.
const KINDS = { tgz: [[0x1f, 0x8b]], zip: [[0x50, 0x4b, 0x03, 0x04], [0x50, 0x4b, 0x05, 0x06]] };

/** The kind an entry asks the engine to unpack. */
export const kindOf = entry => entry.archive ?? 'tgz';

/** Why FIRST (an archive's first bytes) is not the KIND the engine unpacks, or null when it is. */
export function refusal(kind, first) {
  const magics = KINDS[kind];
  if (!magics) return `the engine unpacks no archive kind named ${JSON.stringify(kind)} (it knows ${Object.keys(KINDS).join(', ')})`;
  if (magics.some(magic => magic.every((byte, at) => first[at] === byte))) return null;
  const hex = [...first.subarray(0, 4)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  const named = { cffaedfe: 'a bare Mach-O program', '7f454c46': 'a bare ELF program', '4d5a9000': 'a bare Windows program' }[hex];
  return `its bytes begin ${hex}${named ? ` (${named})` : ''}, not a ${kind === 'tgz' ? 'gzip tar' : 'zip'}`;
}

/** Every pinned program entry of every card: { where, entry }. */
function pinnedPrograms() {
  const found = [];
  const walk = (value, where) => {
    if (Array.isArray(value)) return value.forEach((item, at) => walk(item, `${where}[${at}]`));
    if (typeof value !== 'object' || value === null) return;
    if (value.programs && typeof value.programs === 'object') {
      for (const [program, declared] of Object.entries(value.programs)) {
        for (const [system, entry] of Object.entries(declared?.fetch ?? {})) {
          if (entry && typeof entry === 'object' && typeof entry.url === 'string') found.push({ where: `${where} programs.${program}.fetch.${system}`, entry });
        }
      }
    }
    for (const [key, item] of Object.entries(value)) if (key !== 'programs') walk(item, `${where}.${key}`);
  };
  for (const folder of folders) {
    const path = join(tools, folder, CARD);
    if (existsSync(path)) walk(JSON.parse(readFileSync(path, 'utf8')), `tools/${folder}`);
  }
  return found;
}

const pins = pinnedPrograms();

test('the known bad: the first bytes of the programs b0e29222c pinned are refused, and real archives pass', () => {
  assert.match(refusal('tgz', Buffer.from('cffaedfe0c000001', 'hex')), /bare Mach-O/);
  assert.match(refusal('tgz', Buffer.from('7f454c4602010100', 'hex')), /bare ELF/);
  assert.match(refusal('zip', Buffer.from('1f8b080000000000', 'hex')), /not a zip/);
  assert.match(refusal('tar', Buffer.from('1f8b080000000000', 'hex')), /no archive kind named "tar"/);
  assert.equal(refusal('tgz', Buffer.from('1f8b080000000000', 'hex')), null);
  assert.equal(refusal('zip', Buffer.from('504b030414000000', 'hex')), null);
});

test('every pinned program names an archive kind the engine unpacks', () => {
  assert.ok(pins.length > 0, 'the walk found the pinned programs');
  const unknown = pins.filter(({ entry }) => !KINDS[kindOf(entry)]).map(({ where, entry }) => `${where}: archive ${JSON.stringify(entry.archive)}`);
  assert.deepEqual(unknown, []);
});

/** The first 8 bytes at ADDRESS, read the way a pinned archive is read (following redirects). */
async function firstBytes(address) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const answer = await fetch(address, { headers: { range: 'bytes=0-7' }, redirect: 'follow', signal: AbortSignal.timeout(30_000) });
      if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
      const reader = answer.body.getReader();
      const chunks = [];
      let length = 0;
      while (length < 8) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        length += value.length;
      }
      await reader.cancel().catch(() => {});
      return Buffer.concat(chunks).subarray(0, 8);
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }
}

test('every pinned address answers the archive kind its entry names, read by its bytes', { skip: process.env.PINNED_ADDRESSES_OFFLINE === '1' }, async () => {
  const problems = [];
  const queue = [...pins];
  await Promise.all(Array.from({ length: 12 }, async () => {
    for (let pin = queue.shift(); pin; pin = queue.shift()) {
      try {
        const why = refusal(kindOf(pin.entry), await firstBytes(pin.entry.url));
        if (why) problems.push(`${pin.where}: ${why}`);
      } catch (error) {
        problems.push(`${pin.where}: its address could not be read (${error.message}), so its kind is not known`);
      }
    }
  }));
  assert.deepEqual(problems.sort(), []);
});
