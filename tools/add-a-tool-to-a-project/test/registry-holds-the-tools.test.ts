// 22. A registry can also hold tools' files in its own repository. Its pointers to them are ordinary pointers {repo, path,
// commit, files_blake3}: the repo is the registry's own address, read like any other repository (borrowed from a local
// clone with nothing over the network, or fetched from a git address such as file://). A pointer whose files are not its
// files_blake3 is refused, and so is a pointer to files the named commit does not hold (an uncommitted folder).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { add } from '../do-work/add.ts';
import { RECORD_FILE, recordPlace } from '../read-data/record.ts';
import { emptyProject, makeRepo, originAddress, pinOf, standInTool } from './fixtures.ts';

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
const commitAll = (dir: string, message: string) => {
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=Example', '-c', 'user.email=maker@example.com', 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
};

/** A registry repository whose first commit holds tools/greet (which imports helper) and tools/helper, and whose second
 *  commit adds ordinary pointers to them at the first commit. `repoOf` names the pointers' repo; `wrong` names a tool
 *  whose files_blake3 is not its files. */
function registryHoldingTools(repoOf: (registry: string) => string, wrong?: string): { registry: string; commit: string } {
  const { repo: registry, commit } = makeRepo({ ...standInTool('greet', {}, ['helper']), ...standInTool('helper') });
  const tools = Object.fromEntries(['greet', 'helper'].map(name => [name, {
    repo: repoOf(registry),
    path: `tools/${name}`,
    commit,
    files_blake3: name === wrong ? 'b'.repeat(64) : pinOf(registry, commit, `tools/${name}`),
    what_it_does: `The held ${name}.`,
  }]));
  writeFileSync(join(registry, 'tools-in-this-registry.json'), `${JSON.stringify({ tools }, null, 2)}\n`);
  commitAll(registry, 'pointers');
  return { registry, commit };
}

const recordOf = (project: string) => JSON.parse(readFileSync(join(project, recordPlace(project)!, RECORD_FILE), 'utf8'));

test('a pointer to the registry\'s own repository gives the tool and its needs from a local clone, without the network', async () => {
  // The pointers name the registry's origin (example.invalid, which no run can reach): the clone is the only way in.
  const { registry, commit } = registryHoldingTools(originAddress);
  const project = emptyProject();
  const out = await add({ project, tool: 'greet', from: registry, prepare: false, clones: [registry] });
  assert.deepEqual(out.refused, []);
  assert.deepEqual(out.added.map(a => [a.tool, a.commit, a.files_blake3]), [
    ['greet', commit, pinOf(registry, commit, 'tools/greet')],
    ['helper', commit, pinOf(registry, commit, 'tools/helper')],
  ]);
  const record = recordOf(project);
  assert.equal(record.registry, originAddress(registry));
  assert.deepEqual(record.tools.greet.from, { registry: originAddress(registry), tool: 'greet' });
  assert.equal(record.tools.greet.copied_at_commit, commit);
  assert.deepEqual(record.tools.greet.needs_tools, ['helper']);
  assert.equal(readFileSync(join(project, record.tools.helper.at, 'do-work/x.mjs'), 'utf8'), 'export const name = "helper";\n');
});

test('a pointer whose repo is a file:// git address is fetched like any repository', async () => {
  const { registry, commit } = registryHoldingTools(folder => pathToFileURL(folder).href);
  const out = await add({ project: emptyProject(), tool: 'helper', from: pathToFileURL(registry).href, prepare: false });
  assert.deepEqual(out.refused, []);
  assert.deepEqual(out.added.map(a => [a.tool, a.commit, a.files_blake3]), [['helper', commit, pinOf(registry, commit, 'tools/helper')]]);
});

test('a pointer whose files are not its files_blake3 is refused, and nothing is written', async () => {
  const { registry } = registryHoldingTools(originAddress, 'helper');
  const project = emptyProject();
  const out = await add({ project, tool: 'greet', from: registry, prepare: false, clones: [registry] });
  assert.deepEqual(out.refused.map(r => [r.tool, r.why]), [['helper', 'identity-mismatch']]);
  assert.equal(existsSync(join(project, RECORD_FILE)), false);
});

test('a pointer to a folder its commit does not hold (written, never committed) is refused', async () => {
  const { repo: registry, commit } = makeRepo({ 'README.md': 'A registry.\n' });
  for (const [path, text] of Object.entries(standInTool('greet'))) {
    mkdirSync(join(registry, path, '..'), { recursive: true });
    writeFileSync(join(registry, path), text);
  }
  writeFileSync(join(registry, 'tools-in-this-registry.json'), JSON.stringify({ tools: { greet: {
    repo: originAddress(registry), path: 'tools/greet', commit, files_blake3: 'a'.repeat(64), what_it_does: 'Written, never committed.' } } }));
  const project = emptyProject();
  const out = await add({ project, tool: 'greet', from: registry, prepare: false, clones: [registry] });
  assert.deepEqual(out.refused.map(r => [r.tool, r.why]), [['greet', 'tool-not-found-at-commit']]);
  assert.equal(existsSync(join(project, RECORD_FILE)), false);
});
