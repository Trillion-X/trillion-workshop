import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { add } from '../../add-a-tool-to-a-project/do-work/add.ts';
import { importRootOf } from '../../add-a-tool-to-a-project/read-data/record.ts';
import { emptyProject, scratch, withOrigin } from '../../add-a-tool-to-a-project/test/fixtures.ts';
import { apply, plan, propose, type ProposalInput, type ProposalResult } from '../do-work/sync.ts';
import { commitUpstream, git, makeUpstream, publish, refsOf, remoteOf, toolFiles, writeRegistry } from './fixtures.ts';

test('a selected project edit goes back to its source and a published pin flows to a second copy', async () => {
  const file = 'do-work/run.mjs';
  // The request text sits in a value, not after a `from` a landing check would read as this test's own import.
  const labels = "'../../labels/do-work/run.mjs'";
  const importLine = `import { label } from ${labels};`;
  const raw = [importLine, '', '', '', 'export const heading = "original";', '',
    'export const formatting = "default";', '', '', '', 'export const shown = label + " v1";', ''].join('\n');
  const upstream = makeUpstream({ ...toolFiles('display', raw), ...toolFiles('labels', 'export const label = "label";\n') });
  const state = scratch('proposal-state');
  const registry = join(state, 'registry');
  mkdirSync(registry);
  writeRegistry(registry, upstream, ['display', 'labels']);
  const registryFile = join(registry, 'tools-in-this-registry.json');
  const selectedRegistry = JSON.parse(readFileSync(registryFile, 'utf8'));
  selectedRegistry.tools.display.paths = ['what-this-tool-does-and-how-to-run-it.json', file];
  writeFileSync(registryFile, JSON.stringify(selectedRegistry));
  withOrigin(registry);

  async function copyProject(into: string) {
    const project = emptyProject();
    assert.deepEqual((await add({ project, tool: 'labels', from: registry, into: 'app/data', prepare: false })).refused, []);
    assert.deepEqual((await add({ project, tool: 'display', from: registry, into, prepare: false })).refused, []);
    git(project, 'add', '-A');
    git(project, '-c', 'user.name=Reader', '-c', 'user.email=reader@example.com', 'commit', '-qm', 'Copy tools');
    return { project, remote: remoteOf(project) };
  }

  const { project, remote } = await copyProject('app/components');
  const subscriber = await copyProject('features/views');
  const installed = join(project, 'app/components/display', file);
  const installedText = readFileSync(installed, 'utf8');
  assert.ok(installedText.includes(`'${importRootOf({ repo: upstream.bare, path: 'tools/x' })}labels/do-work/run.mjs'`));
  writeFileSync(installed, installedText.replace(' v1', ' v2'));
  writeFileSync(join(project, 'app/components/display/private-notes.txt'), 'Stays in this project.\n');
  publish(project, 'Update the installed tool');
  const projectCommit = git(project, 'rev-parse', 'HEAD');
  const sourceTip = commitUpstream(upstream, { [`tools/display/${file}`]: raw.replace('original', 'source edit') });
  const input: ProposalInput = { ...remote, state, tool: 'display', source_repo: upstream.bare, source_branch: 'main',
    project_commit: projectCommit, paths: [file], clones: [registry] };

  assert.equal((await propose({ ...input, paths: ['private-notes.txt'] })).state, 'refused');
  assert.equal((await propose({ ...input, source_repo: 'https://example.invalid/unrelated.git' })).state, 'refused');
  assert.equal((await propose({ ...input, project_commit: '0'.repeat(40) })).state, 'refused');
  assert.equal(Object.keys(refsOf(upstream.bare)).length, 1);
  const { state: _, ...request } = input;
  const cliProposal = () => new Promise<ProposalResult>((resolve, reject) => {
    const command = spawn(process.execPath, [join(import.meta.dirname, '../do-work/sync.ts'), state]);
    let output = '';
    command.stdout.setEncoding('utf8').on('data', text => { output += text; });
    command.stderr.resume();
    command.on('error', reject);
    command.on('close', status => {
      if (status !== 0) return reject(new Error(output));
      try { resolve(JSON.parse(output)); } catch (error) { reject(error); }
    });
    command.stdin.end(JSON.stringify({ ...request, op: 'propose' }));
  });
  const receipts = await Promise.all([cliProposal(), cliProposal()]);
  const result = receipts.find(one => one.state === 'proposed' && one.created)!;
  assert.equal(result.state, 'proposed', JSON.stringify(result));
  if (result.state !== 'proposed') return;
  assert.deepEqual(receipts.filter(one => one !== result), [{ ...result, created: false }]);
  assert.equal(result.base, sourceTip);
  const proposedText = git(upstream.bare, 'show', `${result.commit}:tools/display/${file}`);
  assert.ok(proposedText.includes(importLine));
  assert.match(proposedText, /"source edit"/);
  assert.match(proposedText, /" v2"/);
  assert.deepEqual(git(upstream.bare, 'diff-tree', '--no-commit-id', '--name-only', '-r', result.commit).split('\n'), [`tools/display/${file}`]);
  assert.equal(refsOf(upstream.bare)['refs/heads/main'], sourceTip);
  assert.equal(refsOf(remote.repo)['refs/heads/main'], projectCommit);
  assert.deepEqual(await propose(input), { ...result, created: false });

  git(upstream.work, 'fetch', 'upstream', `refs/heads/${result.branch}`);
  git(upstream.work, 'merge', '--ff-only', 'FETCH_HEAD');
  git(upstream.work, 'push', 'upstream', 'main');
  writeRegistry(registry, upstream, ['display', 'labels'], result.commit);
  assert.deepEqual(await propose(input), { state: 'unchanged' });
  const sync = { ...subscriber.remote, clones: [registry], only: ['display'] };
  const receipt = await apply({ ...sync, plan: await plan(sync) });
  assert.deepEqual(receipt.refused, []);
  assert.equal(receipt.waiting.length, 1);
  const copied = git(subscriber.remote.repo, 'show', `${receipt.waiting[0].commit}:features/views/display/${file}`);
  assert.ok(copied.includes(`'${importRootOf({ repo: upstream.bare, path: 'tools/x' })}labels/do-work/run.mjs'`));
  assert.match(copied, /" v2"/);

  const sourceRef = `tools/display/${file}`;
  commitUpstream(upstream, { [sourceRef]: proposedText.replace(' v2', ' source has another edit') });
  writeFileSync(installed, readFileSync(installed, 'utf8').replace(' v2', ' project has another edit'));
  publish(project, 'A different edit on the same line');
  const beforeConflict = refsOf(upstream.bare);
  assert.deepEqual(await propose({ ...input, project_commit: git(project, 'rev-parse', 'HEAD') }),
    { state: 'conflict', paths: [file] });
  assert.deepEqual(refsOf(upstream.bare), beforeConflict);
});

test('sync offers only approved project edits to their source and the next subscriber receives them', async () => {
  const tool = 'script';
  const script = 'do-work/run.mjs';
  const modeOnly = 'helper.sh';
  const old = 'notes.txt';
  const top = 'tools/script';
  const upstream = makeUpstream({
    ...toolFiles(tool, 'export const label = "old";\n'),
    [`${top}/${old}`]: 'Retired notes.\n',
    [`${top}/${modeOnly}`]: '#!/bin/sh\nexit 0\n',
  });
  const registry = scratch('file-changes-registry');
  writeRegistry(registry, upstream, [tool]);
  withOrigin(registry);
  const project = emptyProject();
  assert.deepEqual((await add({ project, tool, from: registry, into: 'src/features', prepare: false })).refused, []);
  const copy = join(project, 'src/features', tool);
  git(project, 'add', '-A');
  git(project, '-c', 'user.name=Reader', '-c', 'user.email=reader@example.com', 'commit', '-qm', 'Copy tools');
  const remote = remoteOf(project);
  const subscriber = emptyProject();
  assert.deepEqual((await add({ project: subscriber, tool, from: registry, into: 'packages/tasks', prepare: false })).refused, []);
  git(subscriber, 'add', '-A');
  git(subscriber, '-c', 'user.name=Reader', '-c', 'user.email=reader@example.com', 'commit', '-qm', 'Copy tool');
  const subscriberRemote = remoteOf(subscriber);
  chmodSync(join(copy, script), 0o755);
  chmodSync(join(copy, modeOnly), 0o755);
  git(project, 'update-index', '--chmod=+x', `src/features/${tool}/${script}`);
  git(project, 'update-index', '--chmod=+x', `src/features/${tool}/${modeOnly}`);
  unlinkSync(join(copy, old));
  writeFileSync(join(copy, 'new.txt'), 'New notes.\n');
  writeFileSync(join(copy, 'private.txt'), 'Keep local.\n');
  publish(project);
  const tip = commitUpstream(upstream, { [`${top}/${script}`]: 'export const label = "source edit";\n' });
  const scope = { ...remote, only: [tool], clones: [registry] };
  const checked = await plan(scope);
  const before = refsOf(upstream.bare);
  assert.deepEqual((await apply({ ...scope, plan: checked })).project_only, [tool]);
  assert.deepEqual(refsOf(upstream.bare), before);
  const share = [{ tool, source_repo: upstream.bare, source_branch: 'main', paths: [script, modeOnly, old, 'new.txt'] }];
  const applyShared = () => apply({ ...scope, plan: checked, share });
  const results = await applyShared();
  assert.deepEqual(results.refused, []);
  assert.equal(results.proposals?.length, 1);
  const result = results.proposals![0];
  assert.equal(result.state, 'proposed', JSON.stringify(result));
  if (result.state !== 'proposed') return;
  assert.equal(result.base, tip);
  assert.match(git(upstream.bare, 'ls-tree', result.commit, `${top}/${script}`), /^100755 /u);
  assert.match(git(upstream.bare, 'show', `${result.commit}:${top}/${script}`), /source edit/u);
  assert.equal(git(upstream.bare, 'show', `${result.commit}:${top}/new.txt`), 'New notes.');
  assert.equal(git(upstream.bare, 'ls-tree', result.commit, `${top}/${old}`), '');
  assert.equal(git(upstream.bare, 'ls-tree', result.commit, `${top}/private.txt`), '');
  assert.equal(refsOf(upstream.bare)['refs/heads/main'], tip);
  assert.equal(result.created, true);
  assert.deepEqual((await applyShared()).proposals, [{ ...result, created: false }]);
  git(upstream.work, 'fetch', 'upstream', `refs/heads/${result.branch}`);
  git(upstream.work, 'merge', '--ff-only', 'FETCH_HEAD');
  git(upstream.work, 'push', 'upstream', 'main');
  writeRegistry(registry, upstream, [tool], result.commit);
  const sync = { ...subscriberRemote, only: [tool], clones: [registry] };
  const receipt = await apply({ ...sync, plan: await plan(sync) });
  assert.deepEqual(receipt.refused, []);
  assert.equal(receipt.waiting.length, 1);
  const update = receipt.waiting[0].commit;
  const installed = `packages/tasks/${tool}`;
  assert.match(git(subscriberRemote.repo, 'ls-tree', update, `${installed}/${script}`), /^100755 /u);
  assert.match(git(subscriberRemote.repo, 'ls-tree', update, `${installed}/${modeOnly}`), /^100755 /u);
  assert.equal(git(subscriberRemote.repo, 'ls-tree', update, `${installed}/${old}`), '');
  assert.equal(git(subscriberRemote.repo, 'show', `${update}:${installed}/new.txt`), 'New notes.');
});
