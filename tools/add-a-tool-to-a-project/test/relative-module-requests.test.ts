// Ordinary project projections must survive installation without carrying a publisher or a second module resolver.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { add, writeImportNames } from '../do-work/add.ts';
import { readProjectRecord } from '../read-data/record.ts';
import { emptyProject, makeRegistry, makeRepo, pinOf, scratch, withOrigin } from './fixtures.ts';
import { apply, plan, propose } from '../../offer-changes-between-a-copied-tool-and-its-source/do-work/sync.ts';
import { commitUpstream, git, makeUpstream, publish, refsOf, remoteOf, toolFiles, writeRegistry } from '../../offer-changes-between-a-copied-tool-and-its-source/test/fixtures.ts';

const file = 'do-work/run.mjs';
const entry = ["import { label } from '../../labels/do-work/run.mjs';", '', '', '',
  'export const heading = "original";', '', '', '', '', '',
  'export const shown = label + " v1";', ''].join('\n');
const files = () => ({ ...toolFiles('display', entry), ...toolFiles('labels', 'export const label = "label";\n') });
const recordFile = (project: string) => join(project, 'metadata/where-each-tool-comes-from.json');

function runShown(root: string, entryPath: string): string {
  const source = `const value = await import(${JSON.stringify(pathToFileURL(join(root, entryPath)).href)}); console.log(value.shown);`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: root, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' },
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

async function relativeProject(registry: string, into = 'application/components') {
  const project = emptyProject();
  const first = await add({ project, tool: 'labels', from: registry, record_at: 'metadata', into: 'support/data', module_requests: 'relative', prepare: false });
  assert.deepEqual(first.refused, []);
  const next = await add({ project, tool: 'display', from: registry, into, prepare: false });
  assert.deepEqual(next.refused, []);
  const record = readProjectRecord(join(project, 'metadata')).record;
  assert.equal(record.module_requests, 'relative');
  assert.ok(Object.values(record.tools).every(line => line.module_requests === 'relative'));
  return { project, into, entryPath: `${into}/display/${file}` };
}

test('relative copied modules run in a relocated package outside the project with no record, map or hook', async () => {
  const source = makeRepo(files());
  const registry = makeRegistry(source.repo, source.commit, ['display', 'labels']);
  const copied = await relativeProject(registry);
  const record = readProjectRecord(join(copied.project, 'metadata')).record;
  const text = readFileSync(join(copied.project, copied.entryPath), 'utf8');
  assert.match(text, /\.\.\/\.\.\/\.\.\/\.\.\/support\/data\/labels\/do-work\/run\.mjs/);
  assert.doesNotMatch(text, /metadata\/labels/);
  const staged = scratch('independent-container-package');
  for (const line of Object.values(record.tools)) {
    mkdirSync(join(staged, line.at, '..'), { recursive: true });
    cpSync(join(copied.project, line.at), join(staged, line.at), { recursive: true });
  }
  rmSync(copied.project, { recursive: true, force: true });
  assert.equal(existsSync(join(staged, 'metadata')), false);
  assert.equal(existsSync(join(staged, 'tsconfig.json')), false);
  assert.equal(existsSync(join(staged, 'node_modules')), false);
  assert.equal(runShown(staged, copied.entryPath), 'label v1');
});

test('the original named projection remains the default and an add cannot change an existing choice', async () => {
  const source = makeRepo(files());
  const registry = makeRegistry(source.repo, source.commit, ['display', 'labels']);
  const project = emptyProject();
  assert.deepEqual((await add({ project, tool: 'display', from: registry, record_at: 'metadata', prepare: false })).refused, []);
  const before = readFileSync(recordFile(project));
  const script = join(project, 'metadata/display', file);
  const bytes = readFileSync(script);
  assert.match(bytes.toString(), /metadata\/labels\/do-work\/run\.mjs/);
  assert.equal(JSON.parse(before.toString()).module_requests, undefined);
  const refused = await add({ project, tool: 'display', from: registry, module_requests: 'relative', prepare: false });
  assert.equal(refused.refused[0]?.why, 'bad-place');
  assert.match(refused.refused[0].said, /already records names/);
  assert.deepEqual(readFileSync(recordFile(project)), before);
  assert.deepEqual(readFileSync(script), bytes);
});

test('a setting that disagrees with copy provenance refuses add and synchronization without changing refs', async () => {
  const source = makeRepo(files());
  const registry = makeRegistry(source.repo, source.commit, ['display', 'labels']);
  const { project } = await relativeProject(registry);
  const record = JSON.parse(readFileSync(recordFile(project), 'utf8'));
  record.module_requests = 'names';
  writeFileSync(recordFile(project), JSON.stringify(record));
  const before = readFileSync(recordFile(project));
  const refused = await add({ project, tool: 'display', from: registry, prepare: false });
  assert.equal(refused.refused[0]?.why, 'bad-place');
  assert.match(refused.refused[0].said, /disagrees/);
  assert.deepEqual(readFileSync(recordFile(project)), before);
  git(project, 'add', '-A');
  git(project, '-c', 'user.name=Example', '-c', 'user.email=maker@example.com', 'commit', '-qm', 'Conflicting setting');
  const remote = remoteOf(project);
  const refs = refsOf(remote.repo);
  await assert.rejects(plan({ ...remote, clones: [registry] }), /disagrees/);
  assert.deepEqual(refsOf(remote.repo), refs);
});

test('relative mode still refuses a missing imported target before writing any copy', async () => {
  const source = makeRepo({ ...files(), 'tools/display/do-work/run.mjs': "import '../../labels/do-work/missing.mjs';\n" });
  const registry = makeRegistry(source.repo, source.commit, ['display', 'labels']);
  const project = emptyProject();
  const result = await add({ project, tool: 'display', from: registry, record_at: 'metadata', into: 'vendor', module_requests: 'relative', prepare: false });
  assert.equal(result.refused[0]?.why, 'import-target-missing');
  assert.equal(existsSync(join(project, 'vendor/display')), false);
  assert.equal(existsSync(recordFile(project)), false);
});

test('a customer copies an already named registry implementation into relative modules without copying its resolver', async () => {
  const source = makeRepo(files());
  const registry = emptyProject();
  withOrigin(registry);
  assert.deepEqual((await add({ project: registry, tool: 'display', from: { repo: source.repo, path: 'tools/display', commit: source.commit }, record_at: 'publication', into: 'code', prepare: false, clones: [source.repo] })).refused, []);
  git(registry, 'add', '-A');
  git(registry, '-c', 'user.name=Example', '-c', 'user.email=maker@example.com', 'commit', '-qm', 'Ordinary named registry implementation');
  const commit = git(registry, 'rev-parse', 'HEAD');
  writeFileSync(join(registry, 'tools-in-this-registry.json'), JSON.stringify({ tools: Object.fromEntries(['display', 'labels'].map(name => [name, {
    repo: pathToFileURL(registry).href, path: `code/${name}`, commit, files_blake3: pinOf(registry, commit, `code/${name}`), what_it_does: name,
  }])) }));
  const project = emptyProject();
  const result = await add({ project, tool: 'display', from: registry, record_at: 'customer-record', into: 'only-these-tools', module_requests: 'relative', prepare: false, clones: [registry] });
  assert.deepEqual(result.refused, []);
  assert.deepEqual(result.added.map(one => one.tool).sort(), ['display', 'labels']);
  const bytes = readFileSync(join(project, 'only-these-tools/display', file), 'utf8');
  assert.match(bytes, /\.\.\/\.\.\/labels\/do-work\/run\.mjs/);
  assert.doesNotMatch(bytes, /publication\/labels|customer-record\/labels/);
  assert.equal(runShown(project, 'only-these-tools/display/' + file), 'label v1');
});

test('relative copies preserve their projection through forward, concurrent reverse, subscriber and conflicting changes', async () => {
  const upstream = makeUpstream(files());
  const state = scratch('relative-sync-state');
  const registry = join(state, 'registry');
  mkdirSync(registry);
  writeRegistry(registry, upstream, ['display', 'labels']);
  withOrigin(registry);
  const first = await relativeProject(registry);
  const second = await relativeProject(registry, 'features/deep/views');
  const commit = (project: string) => {
    git(project, 'add', '-A');
    git(project, '-c', 'user.name=Example', '-c', 'user.email=maker@example.com', 'commit', '-qm', 'Ordinary relative copies');
    return remoteOf(project);
  };
  const remote = { ...commit(first.project), state };
  const subscriber = { ...commit(second.project), state };
  const installed = join(first.project, first.entryPath);
  writeFileSync(installed, readFileSync(installed, 'utf8').replace(' v1', ' project edit'));
  publish(first.project);
  commitUpstream(upstream, { ['tools/display/' + file]: entry.replace('original', 'source edit') });
  writeRegistry(registry, upstream, ['display', 'labels']);
  const request = { ...remote, clones: [registry], only: ['display'] };
  const compared = await plan(request);
  assert.equal(compared.tools.display.state, 'both-clean');
  const moved = await apply({ ...request, plan: compared });
  assert.deepEqual(moved.refused, []);
  assert.equal(moved.waiting.length, 1);
  git(first.project, 'fetch', '-q', 'origin', moved.waiting[0].branch);
  git(first.project, 'merge', '--ff-only', '-q', 'FETCH_HEAD');
  assert.equal(runShown(first.project, first.entryPath), 'label project edit');
  assert.match(readFileSync(installed, 'utf8'), /source edit/);
  assert.equal(readProjectRecord(join(first.project, 'metadata')).record.module_requests, 'relative');
  writeFileSync(installed, readFileSync(installed, 'utf8').replace(' project edit', ' approved project'));
  publish(first.project);
  const proposal = { ...remote, clones: [registry], tool: 'display', source_repo: upstream.bare, source_branch: 'main', project_commit: git(first.project, 'rev-parse', 'HEAD'), paths: [file] };
  const concurrentProposal = () => new Promise<Awaited<ReturnType<typeof propose>>>((resolve, reject) => {
    const { state, ...input } = proposal;
    const child = spawn(process.execPath, [join(import.meta.dirname, '../../offer-changes-between-a-copied-tool-and-its-source/do-work/sync.ts'), state]);
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', value => { stdout += value; });
    child.stderr.setEncoding('utf8').on('data', value => { stderr += value; });
    child.once('error', reject);
    child.once('close', status => {
      if (status !== 0) return reject(new Error(stdout + stderr));
      try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({ ...input, op: 'propose' }));
  });
  const receipts = await Promise.all([concurrentProposal(), concurrentProposal()]);
  const proposed = receipts.find(value => value.state === 'proposed' && value.created)!;
  assert.equal(proposed?.state, 'proposed', JSON.stringify(receipts));
  if (proposed.state !== 'proposed') return;
  assert.equal(receipts.filter(value => value.state === 'proposed' && value.created).length, 1);
  const source = git(upstream.bare, 'show', `${proposed.commit}:tools/display/${file}`);
  assert.match(source, /\.\.\/\.\.\/labels\/do-work\/run\.mjs/);
  assert.doesNotMatch(source, /support\/data|metadata\//);
  assert.match(source, /source edit/);
  assert.match(source, /approved project/);
  git(upstream.work, 'fetch', '-q', 'upstream', proposed.branch);
  git(upstream.work, 'merge', '--ff-only', '-q', 'FETCH_HEAD');
  git(upstream.work, 'push', '-q', 'upstream', 'main');
  writeRegistry(registry, upstream, ['display', 'labels'], proposed.commit);
  const next = { ...subscriber, clones: [registry], only: ['display'] };
  const received = await apply({ ...next, plan: await plan(next) });
  assert.deepEqual(received.refused, []);
  git(second.project, 'fetch', '-q', 'origin', received.waiting[0].branch);
  git(second.project, 'merge', '--ff-only', '-q', 'FETCH_HEAD');
  assert.equal(runShown(second.project, second.entryPath), 'label approved project');
  const beforeNames = readFileSync(join(second.project, second.entryPath));
  writeFileSync(join(second.project, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { 'old/labels/*': ['./support/data/labels/*'] } } }));
  writeFileSync(join(second.project, 'own-consumer.mjs'), "import { label } from 'old/labels/do-work/run.mjs';\n");
  await writeImportNames(second.project, 'metadata', [registry]);
  assert.deepEqual(readFileSync(join(second.project, second.entryPath)), beforeNames);
  assert.match(readFileSync(join(second.project, 'own-consumer.mjs'), 'utf8'), /metadata\/labels/);
  writeFileSync(installed, readFileSync(installed, 'utf8').replace(' approved project', ' incompatible project'));
  publish(first.project);
  commitUpstream(upstream, { ['tools/display/' + file]: source.replace(' approved project', ' incompatible source') });
  writeRegistry(registry, upstream, ['display', 'labels']);
  const beforeProject = refsOf(remote.repo), beforeSource = refsOf(upstream.bare);
  const conflict = await plan(request);
  assert.equal(conflict.tools.display.state, 'both-conflict');
  const stopped = await apply({ ...request, plan: conflict });
  assert.ok(stopped.conflicts.length > 0);
  assert.deepEqual(stopped.waiting, []);
  assert.deepEqual(refsOf(remote.repo), beforeProject);
  assert.deepEqual(refsOf(upstream.bare), beforeSource);
});
