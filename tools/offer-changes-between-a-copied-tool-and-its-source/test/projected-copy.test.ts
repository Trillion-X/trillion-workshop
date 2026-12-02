import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { scratch } from '../../add-a-tool-to-a-project/test/fixtures.ts';
import { propose, type ProposalInput } from '../do-work/sync.ts';
import { commitUpstream, git, makeUpstream, refsOf } from './fixtures.ts';

const folder = 'tools/example-screen';
const file = 'show/card.mjs';
const from = 'trillion-workshop/tools/ui/show/controls.mjs';
const projected = '../../ui/show/controls.mjs';
const author = ['-c', 'user.name=Reviewer', '-c', 'user.email=reviewer@example.test'];

function commit(repo: string, text: string, ref: string) {
  git(repo, 'add', '-A');
  git(repo, ...author, 'commit', '-q', '-m', text);
  git(repo, 'push', '-q', 'upstream', `HEAD:refs/heads/${ref}`);
  return git(repo, 'rev-parse', 'HEAD');
}

test('a reviewed Workshop projection offers exact source edits without a shopping receipt', async () => {
  const raw = [
    `import { mount } from '${from}';`, '', '', '',
    'const sourceLabel = "First owner";', '', '', '',
    'export const render = () => mount(sourceLabel, "Open");', '',
  ].join('\n');
  const baseline = raw.replace(from, projected);
  const path = `${folder}/${file}`;
  const baseManifest = JSON.stringify({
    repository: 'https://example.test/workshop.git', revision: '0'.repeat(40),
    package: 'trillion-workshop', paths: ['tools/ui/show/controls.mjs'], test_paths: [],
  });
  const published = JSON.stringify({
    projection: 'tools/notice-when-something-shows-up/source-projection/workshop.mjs',
    kinds: ['.mjs'], source_only: [], test_folders: ['test'], tools: [{ folder }],
  });
  const source = makeUpstream({ [path]: raw, [`${folder}/workshop-imports.json`]: baseManifest, 'tools/published-tools.json': published });
  const sourceBase = source.commit;
  const workshop = makeUpstream({ [path]: 'Before projection\n', [`${folder}/private.txt`]: 'Keep this on its own side\n' });
  const stamp = `Project the screen owner\n\nProjection-Tool: ${folder}\nProjection-Source: ${sourceBase}`;
  writeFileSync(join(workshop.work, path), baseline);
  const projectionBase = commit(workshop.work, stamp, 'main');
  const wrongBase = commitUpstream(workshop, { [path]: baseline.replace('First owner', 'Unknown copy') });
  const sourceTip = commitUpstream(source, { [path]: raw.replace('First owner', 'New owner') });

  const branch = 'review-screen';
  git(workshop.work, 'switch', '-qc', branch, projectionBase);
  writeFileSync(join(workshop.work, path), baseline.replace('Open', 'Show balance'));
  writeFileSync(join(workshop.work, folder, 'private.txt'), 'Still stays in the Workshop.\n');
  const draft = commit(workshop.work, 'Edit the display title', branch);
  const input: ProposalInput = { state: scratch('projected-copy'), repo: workshop.bare, branch, tool: 'example-screen',
    project_commit: draft, source_repo: source.bare, source_branch: 'main', projection_base: projectionBase, paths: [file] };

  assert.equal((await propose({ ...input, project_commit: projectionBase })).state, 'refused');
  assert.equal((await propose({ ...input, projection_base: wrongBase })).state, 'refused');
  assert.equal((await propose({ ...input, branch: 'main', project_commit: wrongBase })).state, 'refused');
  assert.deepEqual(refsOf(source.bare), { 'refs/heads/main': sourceTip });

  const proposal = await propose(input);
  assert.equal(proposal.state, 'proposed', JSON.stringify(proposal));
  if (proposal.state !== 'proposed') return;
  assert.ok(proposal.created);
  assert.equal(proposal.base, sourceTip);
  assert.deepEqual(proposal.paths, [file]);
  assert.equal(git(source.bare, 'show', `${proposal.commit}:${path}`), raw.replace('First owner', 'New owner').replace('Open', 'Show balance').trim());
  assert.equal(git(source.bare, 'diff-tree', '--no-commit-id', '--name-only', '-r', proposal.commit), path);
  assert.equal(refsOf(source.bare)['refs/heads/main'], sourceTip);
  assert.deepEqual(await propose(input), { ...proposal, created: false });

  git(workshop.work, 'switch', '-qc', 'unrelated-stamp', wrongBase);
  writeFileSync(join(workshop.work, path), baseline);
  const forged = commit(workshop.work, stamp, 'unrelated-stamp');
  assert.equal((await propose({ ...input, branch: 'unrelated-stamp', project_commit: forged, projection_base: forged })).state, 'refused');

  git(workshop.work, 'switch', '-q', 'main');
  writeFileSync(join(workshop.work, path), baseline.replace('First owner', 'Wrong owner'));
  const mismatched = commit(workshop.work, stamp, 'main');
  git(workshop.work, 'switch', '-qc', 'review-mismatched');
  writeFileSync(join(workshop.work, path), baseline.replace('Open', 'A mismatched baseline'));
  const nextDraft = commit(workshop.work, 'Review a copy with mismatched provenance', 'review-mismatched');
  assert.deepEqual(await propose({ ...input, branch: 'review-mismatched', project_commit: nextDraft, projection_base: mismatched }),
    { state: 'conflict', paths: [file] });

  commitUpstream(source, { [path]: raw.replace('Open', 'Different source title') });
  const beforeConflict = refsOf(source.bare);
  assert.deepEqual(await propose(input), { state: 'conflict', paths: [file] });
  assert.deepEqual(refsOf(source.bare), beforeConflict);
});
