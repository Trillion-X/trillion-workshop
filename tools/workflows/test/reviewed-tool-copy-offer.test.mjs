import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runWorkflow } from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';
import { createReceiver, receiverConfigOf } from '../../notice-when-something-shows-up/do-work/signed-webhook-receiver.mjs';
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
  const signedFacts = [];
  const secret = 'local-fixture-signing-key';
  const config = receiverConfigOf(read('../../notice-when-something-shows-up/receivers/github-pull-request-review.json'));
  const server = createReceiver({ config, secret, arrive: async signed => { signedFacts.push(signed); } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const body = JSON.stringify({
      action: 'submitted', repository: { id: 12, full_name: project },
      pull_request: { state: 'open', head: { repo: { id: 12 }, ref: 'screen-draft', sha: commit }, base: { repo: { id: 12 }, ref: 'main' } },
      review: { id: 14, state: 'approved', user: { id: 73 }, commit_id: commit, submitted_at: '2026-12-02T06:00:00-06:00',
        body: JSON.stringify({ offer_back: { tool: 'screens', projection_base: base, paths } }) },
    });
    const answer = await fetch(`http://127.0.0.1:${server.address().port}${config.path}`, {
      method: 'POST', body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` },
    });
    assert.equal(answer.status, 200);
    assert.equal(signedFacts.length, 1);
  } finally { server.close(); }
  for (const input of [
    { repo, computer, fact: signedFacts[0].payload, github_review_policy: policy, start_at: wake.input.start_at },
    { repo, computer, approved_edit: { branch: 'screen-draft', project_commit: commit, projection_base: base,
      tool: 'screens', source_repo: source, source_branch: 'main', paths } },
  ]) {
    const run = await runWorkflow({ recipe, input }, host);
    assert.equal(run.status, 'completed', JSON.stringify(run));
  }
  assert.deepEqual(calls.map(call => [call.name, call.input.op, call.input.github_review_policy?.source_repo ?? call.input.source_repo]), [
    ['tool:offer-changes-between-a-copied-tool-and-its-source', 'propose-github-review', source],
    ['tool:offer-changes-between-a-copied-tool-and-its-source', 'propose', source],
  ]);
  assert.deepEqual(calls[0].input.github_review_policy, policy);
  assert.equal(calls[0].input.source_repo, undefined);
  assert.equal(calls[0].input.source_branch, undefined);
  assert.deepEqual(calls[1].input.paths, paths);
  assert.equal(calls[1].input.projection_base, base);
});


test('the sync entry refuses a reviewed request with an inconsistent source before Git', () => {
  const entry = fileURLToPath(new URL('../../offer-changes-between-a-copied-tool-and-its-source/do-work/sync.ts', import.meta.url));
  for (const fields of [
    { source_repo: 'https://github.com/example/other.git' },
    { source_branch: 'other' },
    { github_review_policy: { project, tool: 'screens', reviewer_ids: [73] } },
  ]) {
    const input = JSON.stringify({ op: 'propose-github-review', repo, fact, github_review_policy: policy, ...fields });
    const ran = spawnSync(process.execPath, [entry, '/tmp'], { input, encoding: 'utf8' });
    assert.equal(ran.status, 0, ran.stdout || ran.stderr);
    assert.deepEqual(JSON.parse(ran.stdout), { state: 'refused', said: 'The review policy must name the exact source repository and branch.' });
  }
});
