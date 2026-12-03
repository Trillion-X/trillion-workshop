// This tool's programs run through a linked folder (the Workshop place is a link to its tree): each is still the program, so it
// answers or fails out loud, never exits 0 having done nothing (Dec 2 2026, 7:28 PM CST: a string compare of the program's
// own path with argv[1] made a linked run silent).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const tool = fileURLToPath(new URL('..', import.meta.url));

test('each program run through a linked folder answers or fails out loud', () => {
  const dir = mkdtempSync(join(tmpdir(), 'linked-tool-'));
  try {
    const linked = join(dir, 'tool');
    symlinkSync(tool, linked);
    const searched = spawnSync(process.execPath, [join(linked, 'do-work/search-everything-here.mjs')], { input: JSON.stringify({ cli: 'none', question: '' }), encoding: 'utf8' });
    assert.equal(searched.status, 0, searched.stderr);
    assert.ok(JSON.parse(searched.stdout.trim().split('\n').at(-1)).results, 'the search answered');
    for (const program of ['meaning/do-work/keep-vectors-of-rows.mjs', 'meaning/do-work/search-kept-vector-sets.mjs']) {
      const ran = spawnSync(process.execPath, [join(linked, program)], { input: '{}', encoding: 'utf8' });
      assert.ok(ran.stdout.trim() || ran.status !== 0, `${program} ran through the link and did nothing`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
