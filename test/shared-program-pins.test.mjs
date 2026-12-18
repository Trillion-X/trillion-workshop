import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { tempFolder } from '../test-helpers/temp-folder.mjs';
import { root, rows, placesOf } from '../test-helpers/tool-rows.mjs';
import { rowSourceFiles, sharedEntry, sharedReleasePins, synchronisePinText, synchroniseSharedPins } from '../test-helpers/shared-pins.mjs';

const manifest = JSON.parse(readFileSync(join(root, 'pinned-files.json'), 'utf8'));
const targets = ['macos-aarch64', 'macos-x86_64', 'linux-x86_64', 'linux-aarch64'];

test('shared native dependencies have checked archives on all four supported targets', () => {
  for (const kind of ['programs', 'packages']) {
    for (const [name, entry] of Object.entries(manifest[kind])) {
      if (!entry.fetch || entry.fetch.any) continue;
      assert.deepEqual(Object.keys(entry.fetch).sort(), [...targets].sort(), `${kind}.${name}: missing target`);
      for (const [target, pin] of Object.entries(entry.fetch)) {
        assert.equal(pin.unverified, undefined, `${kind}.${name}.${target}: archive not checked`);
        assert.match(pin.url, /^https:\/\//);
        assert.match(pin.checked_against, /^https:\/\//);
        assert.match(pin.blake3, /^[0-9a-f]{64}$/);
        if (pin.bytes !== undefined) assert.ok(Number.isSafeInteger(pin.bytes) && pin.bytes > 0);
        if (kind === 'programs') assert.ok(pin.version && pin.executable);
      }
    }
  }
});

test('every consumer, including source-listed rows and input variants, uses its shared dependency pins', () => {
  const checked = new Set();
  for (const { folder, payload } of rows()) {
    for (const [where, invoke] of placesOf(payload)) {
      const run = invoke.run ?? payload.invoke?.run;
      const first = Array.isArray(run) ? run[0] : undefined;
      for (const name of payload.needs?.programs ?? []) {
        const canonical = typeof name === 'string' && sharedEntry(manifest, 'programs', name);
        if (!canonical?.fetch) continue;
        const declared = invoke.programs?.[name] ?? payload.invoke?.programs?.[name];
        assert.ok(declared || sharedEntry(manifest, 'programs', first) === canonical,
          `${payload.id} needs ${name}, but neither declares it nor receives it as the first run program`);
      }
      for (const kind of ['programs', 'packages']) {
        for (const [name, entry] of Object.entries(invoke[kind] ?? {})) {
          const canonical = sharedEntry(manifest, kind, name);
          if (!entry?.fetch || !canonical?.fetch) continue;
          const label = `${payload.id} ${where}.${kind}.${name}`;
          assert.deepEqual(entry.fetch, canonical.fetch, `${label} diverges from pinned-files.json`);
          if (kind === 'programs') {
            for (const field of ['runtime_read_dirs', 'runtime_programs']) if (canonical[field] !== undefined) {
              assert.deepEqual(entry[field], canonical[field], `${label}.${field} omits files the pinned interpreter requires`);
            }
          }
          checked.add(folder);
        }
      }
    }
  }
  assert.ok(checked.has('media-composition'), 'records.json consumers must be checked, not only tool cards');
  assert.ok(rowSourceFiles(root).includes(join(root, 'tools/media-composition/records.json')));
  assert.deepEqual(synchroniseSharedPins(root), [], 'Run node test-helpers/shared-pins.mjs --write after checking the shared pins.');
});

const pin = { url: 'https://github.com/publisher/runtime/releases/download/v1/runtime.zip', version: '1', archive: 'zip',
  blake3: 'a'.repeat(64), bytes: 32, executable: 'runtime', checked_against: 'https://github.com/publisher/runtime/releases/download/v1/SHA256SUMS' };
const owner = { programs: { runtime: { fetch: { 'linux-x86_64': pin }, runtime_read_dirs: ['lib'] } }, packages: {} };

test('synchronisation repairs a stale variant without changing the tool execution choices or other bytes', () => {
  const payload = { invoke: { by_input: { variants: { selected: { programs: { runtime: {
    warm: 'python-script', search: 'runtime', runtime_read_dirs: ['old'], fetch: { 'linux-x86_64': { unverified: 'not yet checked' } },
  } }, run: ['runtime', 'worker.py'], may_reach: [] } } } } };
  const before = JSON.stringify({ note: 'a } brace in a string', records: [{ payload }], suffix: 'keep this' }, null, 2) + '\n';
  const after = synchronisePinText(before, owner);
  const changed = JSON.parse(after).records[0].payload.invoke.by_input.variants.selected;
  assert.deepEqual(changed.programs.runtime.fetch, owner.programs.runtime.fetch);
  assert.deepEqual(changed.programs.runtime.runtime_read_dirs, ['lib']);
  assert.equal(changed.programs.runtime.warm, 'python-script');
  assert.deepEqual(changed.run, ['runtime', 'worker.py']);
  assert.deepEqual(changed.may_reach, []);
  assert.equal(after.slice(0, after.indexOf('"programs"')), before.slice(0, before.indexOf('"programs"')));
  assert.equal(synchronisePinText(after, owner), after, 'a second run writes nothing');
});

test('schemas, requirements lists, and a distinct dependency are not rewritten', () => {
  const before = JSON.stringify({ programs: ['runtime'], input_schema: { properties: { programs: { type: 'object' } } },
    invoke: { programs: { other: { fetch: { 'linux-x86_64': pin } } } } });
  assert.equal(synchronisePinText(before, owner), before);
});

test('release allowances follow exact URLs of the shared dependencies the consumer actually declares', () => {
  const used = { records: [{ payload: { invoke: { programs: { runtime: owner.programs.runtime } } } }] };
  const [allowance] = sharedReleasePins(used, owner);
  assert.equal(allowance.repository, 'publisher/runtime');
  assert.deepEqual(allowance.urls, [pin.checked_against, pin.url].sort());
  assert.deepEqual(sharedReleasePins({ invoke: { programs: {} } }, owner), []);
  assert.deepEqual(sharedReleasePins({ invoke: { programs: { other: owner.programs.runtime } } }, owner), []);
});

test('the pin command checks and repairs through a linked Workshop place with spaces', () => {
  const folder = tempFolder(join(tmpdir(), 'shared-pins-cli-'));
  const source = join(folder, 'source tree');
  mkdirSync(join(source, 'test-helpers'), { recursive: true });
  mkdirSync(join(source, 'tools', 'sample'), { recursive: true });
  cpSync(new URL('../test-helpers/shared-pins.mjs', import.meta.url), join(source, 'test-helpers', 'shared-pins.mjs'));
  writeFileSync(join(source, 'pinned-files.json'), JSON.stringify(owner));
  writeFileSync(join(source, 'test-helpers', 'github-release-download-upstreams.json'), '{}\n');
  const card = join(source, 'tools', 'sample', 'what-this-tool-does-and-how-to-run-it.json');
  writeFileSync(card, JSON.stringify({ records: [{ payload: { kind: 'ai-tool-descriptor', id: 'tool:sample',
    invoke: { programs: { runtime: { fetch: { 'linux-x86_64': { unverified: 'not checked' } } } } } } }] }));
  const linked = join(folder, 'linked place');
  symlinkSync(source, linked, 'dir');
  const command = join(linked, 'test-helpers', 'shared-pins.mjs');
  const before = spawnSync(process.execPath, [command], { encoding: 'utf8' });
  assert.equal(before.status, 1, before.stderr);
  assert.match(before.stderr, /shared-pins\.mjs --write/);
  const fixed = spawnSync(process.execPath, [command, '--write'], { encoding: 'utf8' });
  assert.equal(fixed.status, 0, fixed.stderr);
  assert.deepEqual(JSON.parse(readFileSync(card)).records[0].payload.invoke.programs.runtime.fetch, owner.programs.runtime.fetch);
  const after = spawnSync(process.execPath, [command], { encoding: 'utf8' });
  assert.equal(after.status, 0, after.stderr);
  assert.equal(after.stdout, '', 'a second check has no work left');
});
