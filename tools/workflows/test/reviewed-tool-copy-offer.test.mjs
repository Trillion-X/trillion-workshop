import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runWorkflow } from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';
import { githubReviewedSelection } from '../../offer-changes-between-a-copied-tool-and-its-source/read-data/github-reviewed-edit.ts';

const read = name => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
const recipe = read('../recipes/offer-changes-between-a-copied-tool-and-its-source.json').records[0].payload;
const project = 'example/workshop';
const repo = `https://github.com/${project}.git`;
const source = 'https://github.com/example/source.git';
const policy = { project, source_repo: source, source_branch: 'main', reviewer_ids: [73], tool: 'screens' };
const computer = { 'use-git-in-a-folder': { folder: '/tmp/review-fixture' } };
const commit = 'e'.repeat(40);
const base = 'd'.repeat(40);
const paths = ['show/one.mjs'];
const fact = { where: 'github:pull-request-reviews', place: project, change: 'changed', after: JSON.stringify({
  reviewer: 73, project_id: 12, head_id: 12, base_id: 12, head_commit: commit, reviewed_commit: commit,
  head_branch: 'screen-draft', base_branch: 'main', tool: 'screens', projection_base: base, paths,
}) };

test('the reviewed event and direct approval use the existing offer tool with the exact selected paths', async () => {
  const calls = [];
  const host = { run(name, input) {
    calls.push({ name, input });
    const selected = input.op === 'propose-github-review' ? githubReviewedSelection(input.fact, input.github_review_policy) : input;
    assert.ok(selected);
    return { state: 'proposed', project_commit: selected.project_commit, projection_base: selected.projection_base, paths: selected.paths };
  } };
  const wake = recipe.wakes.find(w => w.id === 'approved-github-edit');
  assert.equal(wake.switched_on, false);
  assert.deepEqual(wake.on.fact.from, ['sender']);
  for (const input of [
    { repo, computer, fact, github_review_policy: policy, start_at: wake.input.start_at },
    { repo, computer, approved_edit: { branch: 'screen-draft', project_commit: commit, projection_base: base,
      tool: 'screens', source_repo: source, source_branch: 'main', paths } },
  ]) {
    const run = await runWorkflow({ recipe, input }, host);
    assert.equal(run.status, 'completed', JSON.stringify(run));
  }
  assert.deepEqual(calls.map(call => [call.name, call.input.op, call.input.source_repo]), [
    ['tool:offer-changes-between-a-copied-tool-and-its-source', 'propose-github-review', source],
    ['tool:offer-changes-between-a-copied-tool-and-its-source', 'propose', source],
  ]);
  assert.deepEqual(calls[1].input.paths, paths);
  assert.equal(calls[1].input.projection_base, base);
});
