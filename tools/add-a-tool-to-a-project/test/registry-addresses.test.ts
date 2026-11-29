import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { emptyProject, makeRegistry, makeRepo, originAddress, scratch, standInTool } from './fixtures.ts';

const addProgram = fileURLToPath(new URL('../do-work/add.ts', import.meta.url));
const registryFile = 'tools-in-this-registry.json';

test('the add command reads all five Git address forms and ordinary local registry paths', () => {
  const { repo, commit } = makeRepo(standInTool('greet'));
  const registry = makeRegistry(repo, commit, ['greet']);
  const origin = originAddress(registry);
  const grant = dirname(registry);
  const git = (...args: string[]) => execFileSync('git', ['-C', registry, ...args]);
  git('add', registryFile);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Publish registry');
  const localUrl = pathToFileURL(registry).href;
  const addresses = [
    'https://example.invalid/team/tools.git',
    'ssh://git@example.invalid/team/tools.git',
    'git@example.invalid:team/tools.git',
    'git://example.invalid/team/tools.git',
    localUrl,
    registry,
    join(registry, registryFile),
    'https://127.0.0.1:1/team/tools',
  ];
  for (const from of addresses) {
    const project = emptyProject();
    const result = spawnSync(process.execPath, [addProgram, 'add', grant], {
      input: JSON.stringify({ project, tool: 'greet', from, prepare: false }),
      encoding: 'utf8',
      // Keep the address through program dispatch and let Git fetch the committed fixture without network or keys.
      env: { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${localUrl}.insteadOf`, GIT_CONFIG_VALUE_0: from },
    });
    assert.equal(result.status, 0, `${from}: ${result.stdout} ${result.stderr}`);
    assert.equal(JSON.parse(result.stdout).added[0].commit, commit, from);
    const record = JSON.parse(readFileSync(join(project, 'where-each-tool-comes-from.json'), 'utf8'));
    assert.equal(record.registry, from === localUrl || from.startsWith('/') ? origin : from, from);
  }
});

test('a file URL cannot read a registry through a symlink outside the grant', () => {
  const grant = scratch('grant');
  execFileSync('git', ['init', '-q', grant]);
  const outside = scratch('outside');
  writeFileSync(join(outside, registryFile), '{}');
  const link = join(grant, 'registry-link');
  symlinkSync(outside, link);
  const run = spawnSync(process.execPath, [addProgram, 'add', grant], {
    input: JSON.stringify({ project: '.', tool: 'greet', from: pathToFileURL(link).href }),
    encoding: 'utf8',
  });
  assert.equal(run.status, 2);
  assert.match(JSON.parse(run.stdout).error, /not inside the granted folder/);
});
