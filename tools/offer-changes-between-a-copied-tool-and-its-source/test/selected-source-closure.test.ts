// Acquisition and synchronization must agree on the actual selected source closure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { add } from '../../add-a-tool-to-a-project/do-work/add.ts';
import { FetchedCommit } from '../../add-a-tool-to-a-project/read-data/fetch-folder.ts';
import { emptyProject, makeRepo, makeRegistry, originAddress, pinOf, scratch, standInTool } from '../../add-a-tool-to-a-project/test/fixtures.ts';
import { readRegistry } from '../../add-a-tool-to-a-project/read-data/registry.ts';
import { plan, apply, type Io } from '../do-work/sync.ts';

const git = (repo: string, ...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const commitAll = (repo: string) => {
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=Example', '-c', 'user.email=maker@example.com', 'commit', '-qm', 'fixture');
  return git(repo, 'rev-parse', 'HEAD');
};
const selection = ['what-this-tool-does-and-how-to-run-it.json', 'do-work/x.mjs', 'do-work/helper.ts'];
for (const selected of [true, false]) {
  test(selected ? 'sync refuses a selected source missing its original module target without publishing a branch' :
    'sync accepts a new module in an incoming whole-folder source, even though the old copy lacks it', async () => {
    const {repo, commit} = makeRepo({
      ...standInTool('root'),
      'tools/root/do-work/helper.ts': 'export const answer = 7;\n',
    });
    const project = emptyProject();
    const copied = await add({project, tool:'root', from:{repo,path:'tools/root',commit,
      ...(selected ? {paths:selection} : {})},prepare:false});
    assert.deepEqual(copied.refused, []);
    git(project, 'branch', '-M', 'main');
    const base = commitAll(project);
    const record = join(project, 'where-each-tool-comes-from.json');
    const before = readFileSync(record, 'utf8');
    writeFileSync(join(repo,'tools/root/do-work/helper.js'), 'export const answer = 42;\n');
    writeFileSync(join(repo,'tools/root/do-work/x.mjs'), "import { answer } from './helper.js';\nexport { answer };\n");
    const next = commitAll(repo);
    const io: Io = {
      remoteHead: () => next,
      fetchCommit: (dir, address, at, index) => new FetchedCommit(dir, address, at, index, [repo]),
      readRegistry: async () => { throw new Error('direct source must not read a registry'); },
    };
    const input = {state:scratch('selected-sync'), repo:project, branch:'main', only:['root']};
    const result = await plan(input, io);
    if (selected) {
      assert.equal(result.tools.root.state, 'refused');
      assert.equal(result.tools.root.why, 'import-target-missing');
      assert.match(result.tools.root.said ?? '', /helper\.js/);
      await apply({...input, plan:result}, io);
      assert.equal(git(project,'for-each-ref','refs/heads/sync'), '');
    } else {
      assert.equal(result.tools.root.state, 'upstream-only');
      assert.equal(result.tools.root.files['do-work/helper.js'], 'upstream-only');
    }
    assert.equal(git(project, 'rev-parse', 'HEAD'),base);
    assert.equal(readFileSync(record,'utf8'),before);
  });
}

test('sync checks an already held selected dependency against its exact copied source tree', async () => {
  const {repo, commit} = makeRepo({
    ...standInTool('root'), ...standInTool('helper'),
    'tools/helper/do-work/answer.js': 'export const answer = 42;\n',
    'tools/helper/do-work/answer.ts': 'export const answer = 7;\n',
  });
  const project = emptyProject();
  const helper = await add({project, tool:'helper', from:{repo,path:'tools/helper',commit,
    paths:['what-this-tool-does-and-how-to-run-it.json','do-work/x.mjs','do-work/answer.ts']},prepare:false});
  assert.deepEqual(helper.refused, []);
  const root = await add({project, tool:'root', from:{repo,path:'tools/root',commit},prepare:false});
  assert.deepEqual(root.refused, []);
  git(project, 'branch', '-M', 'main');
  const base = commitAll(project);
  const record = join(project, 'where-each-tool-comes-from.json');
  const before = readFileSync(record, 'utf8');
  writeFileSync(join(repo,'tools/root/do-work/x.mjs'), "import { answer } from '../../helper/do-work/answer.js';\nexport { answer };\n");
  const next = commitAll(repo);
  const io: Io = {
    remoteHead: () => next,
    fetchCommit: (dir, address, at, index) => new FetchedCommit(dir, address, at, index, [repo]),
    readRegistry: async () => { throw new Error('direct source must not read a registry'); },
  };
  const input = {state:scratch('held-selected-sync'), repo:project, branch:'main', only:['root']};
  const result = await plan(input, io);
  assert.equal(result.tools.root.state, 'refused');
  assert.equal(result.tools.root.why, 'import-target-missing');
  assert.match(result.tools.root.said ?? '', /answer\.js/);
  await apply({...input, plan:result}, io);
  assert.equal(git(project,'for-each-ref','refs/heads/sync'), '');
  assert.equal(git(project, 'rev-parse', 'HEAD'),base);
  assert.equal(readFileSync(record,'utf8'),before);
});

test('sync cannot treat a held whole-folder dependency as if its registry relocation already happened', async () => {
  const helperFiles = standInTool('helper');
  const movedFiles = Object.fromEntries(Object.entries(helperFiles).map(([path, bytes]) => [path.replace('tools/helper/', 'tools/moved/'), bytes]));
  const {repo, commit} = makeRepo({...standInTool('root'), ...helperFiles, ...movedFiles});
  const project = emptyProject();
  const registry = makeRegistry(repo, commit, ['root', 'helper']);
  for (const tool of ['helper','root']) {
    const result = await add({project, tool, from:registry, prepare:false});
    assert.deepEqual(result.refused, []);
  }
  git(project, 'branch', '-M', 'main');
  const base = commitAll(project);
  const record = join(project, 'where-each-tool-comes-from.json');
  const before = readFileSync(record, 'utf8');
  writeFileSync(join(repo, 'tools/root/do-work/x.mjs'), "import '../../moved/do-work/x.mjs';\nexport const name = 'root';\n");
  const next = commitAll(repo);
  const registryFile = join(registry, 'tools-in-this-registry.json');
  const data = JSON.parse(readFileSync(registryFile, 'utf8'));
  assert.equal(data.tools.helper.files_blake3, pinOf(repo, next, 'tools/moved'));
  data.tools.helper.path = 'tools/moved';
  for (const pointer of Object.values(data.tools) as Array<{repo:string;commit:string;path:string;files_blake3:string}>) {
    pointer.repo = originAddress(repo);
    pointer.commit = next;
    pointer.files_blake3 = pinOf(repo, next, pointer.path);
  }
  writeFileSync(registryFile, JSON.stringify(data));
  const io: Io = {
    remoteHead: () => next,
    fetchCommit: (dir, address, at, index) => new FetchedCommit(dir, address, at, index, [repo]),
    readRegistry: async () => readRegistry(registry),
  };
  const input = {state:scratch('relocated-held-sync'), repo:project, branch:'main', only:['root']};
  const result = await plan(input, io);
  assert.equal(result.tools.root.state, 'refused');
  assert.equal(result.tools.root.why, 'import-reaches-no-copy');
  assert.match(result.tools.root.said ?? '', /moved/);
  await apply({...input, plan:result}, io);
  assert.equal(git(project,'for-each-ref','refs/heads/sync'), '');
  assert.equal(git(project, 'rev-parse', 'HEAD'),base);
  assert.equal(readFileSync(record,'utf8'),before);
});

test('sync preserves the selected source lock boundary when upstream introduces a Cargo workspace lock', async () => {
  const {repo, commit} = makeRepo({
    ...standInTool('root'),
    'tools/root/Cargo.toml': '[workspace]\nresolver="2"\nmembers=["member"]\n',
    'tools/root/member/Cargo.toml': '[package]\nname="member"\nversion="0.1.0"\nedition="2021"\n',
    'tools/root/member/src/lib.rs': 'pub fn value() {}\n',
  });
  const selectedPaths = ['Cargo.toml','member/Cargo.toml','member/src/lib.rs'];
  const project = emptyProject();
  assert.deepEqual((await add({project,tool:'root',from:{repo,path:'tools/root',commit,paths:selectedPaths},prepare:false})).refused,[]);
  git(project,'branch','-M','main');
  const base = commitAll(project);
  const record = join(project,'where-each-tool-comes-from.json');
  const before = readFileSync(record,'utf8');
  execFileSync('cargo',['generate-lockfile','--offline','--manifest-path',join(repo,'tools/root/Cargo.toml')]);
  const next = commitAll(repo);
  const io: Io = {
    remoteHead: () => next,
    fetchCommit: (dir, address, at, index) => new FetchedCommit(dir, address, at, index, [repo]),
    readRegistry: async () => { throw new Error('direct source must not read a registry'); },
  };
  const input = {state:scratch('selected-lock-sync'),repo:project,branch:'main',only:['root']};
  const result = await plan(input,io);
  assert.equal(result.tools.root.state,'refused');
  assert.equal(result.tools.root.why,'import-target-missing');
  assert.match(result.tools.root.said ?? '',/Cargo\.lock/);
  await apply({...input,plan:result},io);
  assert.equal(git(project,'for-each-ref','refs/heads/sync'),'');
  assert.equal(git(project,'rev-parse','HEAD'),base);
  assert.equal(readFileSync(record,'utf8'),before);
});
