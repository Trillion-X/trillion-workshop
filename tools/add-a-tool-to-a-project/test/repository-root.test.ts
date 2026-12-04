// A repository root is a legitimate source; it is never a destination or a selected file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { add } from '../do-work/add.ts';
import { isInsidePath, checkPointer } from '../read-data/registry.ts';
import { manifestIdentity } from '../../content-identity/read-data/manifest.mjs';
import { emptyProject, makeRepo, originAddress, scratch, withOrigin } from './fixtures.ts';

function executableSource() {
  const files = { 'README.md': 'An independent program.\n', 'scripts/check.sh': '#!/bin/sh\nprintf "%s\\n" copied-root-works\n', 'source/main.go': 'package main\nfunc main() {}\n' };
  const made = makeRepo(files);
  chmodSync(join(made.repo, 'scripts/check.sh'), 0o755);
  const git = (...args: string[]) => execFileSync('git', ['-C', made.repo, ...args], { encoding: 'utf8' }).trim();
  git('add', 'scripts/check.sh');
  git('-c', 'user.name=Example', '-c', 'user.email=maker@example.com', 'commit', '-q', '-m', 'preserve executable');
  return { ...made, commit: git('rev-parse', 'HEAD'), files };
}

for (const road of ['direct', 'registry'] as const) test(`a ${road} repository-root copy preserves every file, identity and executable mode`, async () => {
  const source = executableSource();
  const project = emptyProject();
  const pointer = { repo: source.repo, path: '.', commit: source.commit };
  let from: string | typeof pointer = pointer;
  if (road === 'registry') {
    from = scratch('root-registry');
    writeFileSync(join(from, 'tools-in-this-registry.json'), JSON.stringify({ tools: { program: { ...pointer, files_blake3: manifestIdentity(Object.entries(source.files).map(([path, text]) => [path, Buffer.from(text)])), what_it_does: 'An independent program.' } } }));
    withOrigin(from);
  }
  const result = await add({ project, tool: 'program', from, into: 'tools', prepare: false, clones: [source.repo] });
  assert.deepEqual(result.refused, []);
  assert.equal(result.added[0]?.files, 3);
  const record = JSON.parse(readFileSync(join(project, 'where-each-tool-comes-from.json'), 'utf8'));
  const line = record.tools.program;
  assert.equal(line.source.path, '.');
  assert.equal(line.source.repo, originAddress(source.repo));
  assert.equal(line.copied_at_commit, source.commit);
  assert.deepEqual(line.executable_files, ['scripts/check.sh']);
  for (const [file, text] of Object.entries(source.files)) assert.equal(readFileSync(join(project, line.at, file), 'utf8'), text);
  assert.equal(statSync(join(project, line.at, 'README.md')).mode & 0o111, 0);
  assert.notEqual(statSync(join(project, line.at, 'scripts/check.sh')).mode & 0o111, 0);
  assert.equal(execFileSync(join(project, line.at, 'scripts/check.sh'), { encoding: 'utf8' }), 'copied-root-works\n');
  assert.equal(existsSync(join(project, line.at, '.git')), false);
});

test('accepting the source root does not permit a root selected file or a traversal', async () => {
  assert.equal(isInsidePath('.'), false);
  const base = { repo: 'https://example.invalid/program.git', path: '.', commit: 'a'.repeat(40), files_blake3: 'b'.repeat(64), what_it_does: 'A program.' };
  assert.equal(checkPointer('program', base).path, '.');
  assert.throws(() => checkPointer('program', { ...base, paths: ['.'] }), /paths/);
  for (const path of ['', '..', '../program', '/program', 'program/../other', './program']) {
    assert.throws(() => checkPointer('program', { ...base, path }), /path/);
    const project = emptyProject();
    const refused = await add({ project, tool: 'program', from: { repo: base.repo, path, commit: base.commit } });
    assert.deepEqual(refused.refused.map(one => one.why), ['bad-from']);
    assert.equal(existsSync(join(project, 'where-each-tool-comes-from.json')), false);
  }
});

