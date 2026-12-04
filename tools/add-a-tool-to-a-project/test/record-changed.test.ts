// The record write is a compare-and-set under one lock: while another live add holds the lock, this add is refused as
// record-changed-meanwhile and places no folder; a lock left by a process that is gone is taken over.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { add } from '../do-work/add.ts';
import { emptyProject, makeRegistry, makeRepo, standInTool } from './fixtures.ts';

test('a held record lock refuses the add; a dead holder\'s lock is taken over', async () => {
  const { repo, commit } = makeRepo(standInTool('greet'));
  const registry = makeRegistry(repo, commit, ['greet']);
  const project = emptyProject();
  const lock = join(project, '.where-each-tool-comes-from.lock');
  writeFileSync(lock, JSON.stringify({ pid: process.pid }));
  const held = await add({ project, tool: 'greet', from: registry });
  assert.deepEqual(held.refused.map(r => r.why), ['record-changed-meanwhile']);
  assert.equal(existsSync(join(project, 'greet')), false);
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345 }));
  const taken = await add({ project, tool: 'greet', from: registry });
  assert.deepEqual(taken.refused, []);
  assert.deepEqual(taken.added.map(a => a.tool), ['greet']);
  assert.equal(existsSync(lock), false);
});

test('a concurrent owner record during fresh folder placement keeps that record and removes only this add', async () => {
  const { repo, commit } = makeRepo(standInTool('fixture'));
  const registry = makeRegistry(repo, commit, ['fixture']);
  const project = emptyProject();
  const record = join(project, 'kept', 'where-each-tool-comes-from.json');
  const target = join(project, 'kept', 'fixture');
  const owner = JSON.stringify({ tools: {}, customer_note: 'Concurrent owner record' });
  const rename = fs.renameSync;
  let changed = false;
  const patched = mock.method(fs, 'renameSync', ((from: unknown, into: unknown) => {
    const result = (rename as Function)(from, into);
    if (!changed && String(into) === target) { changed = true; writeFileSync(record, owner); }
    return result;
  }) as typeof fs.renameSync);
  syncBuiltinESMExports();
  let result;
  try { result = await add({ project, tool: 'fixture', from: registry, record_at: 'kept', prepare: false }); }
  finally { patched.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.refused.map(one => one.why), ['record-changed-meanwhile']);
  assert.equal(changed, true);
  assert.equal(existsSync(target), false);
  assert.equal(readFileSync(record, 'utf8'), owner);
});

test('a fresh-copy rollback preserves a later owner file and its concurrent record', async () => {
  const { repo, commit } = makeRepo(standInTool('fixture'));
  const registry = makeRegistry(repo, commit, ['fixture']);
  const project = emptyProject();
  const record = join(project, 'kept', 'where-each-tool-comes-from.json');
  const target = join(project, 'kept', 'fixture');
  const owner = JSON.stringify({ tools: {}, customer_note: 'Concurrent owner record' });
  const rename = fs.renameSync;
  let changed = false;
  const patched = mock.method(fs, 'renameSync', ((from: unknown, into: unknown) => {
    const result = (rename as Function)(from, into);
    if (!changed && String(into) === target) {
      changed = true;
      writeFileSync(record, owner);
      writeFileSync(join(target, 'customer-created.txt'), 'Keep this later owner file.');
    }
    return result;
  }) as typeof fs.renameSync);
  syncBuiltinESMExports();
  try { await assert.rejects(add({ project, tool: 'fixture', from: registry, record_at: 'kept', prepare: false }), /rollback preserved/i); }
  finally { patched.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(changed, true);
  assert.equal(readFileSync(join(target, 'customer-created.txt'), 'utf8'), 'Keep this later owner file.');
  assert.equal(readFileSync(record, 'utf8'), owner);
});
