import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { githubReviewedSelection } from '../../offer-changes-between-a-copied-tool-and-its-source/read-data/github-reviewed-edit.ts';
import { createReceiver, receiverConfigOf } from '../do-work/signed-webhook-receiver.mjs';

const head = '2'.repeat(40);
const base = '1'.repeat(40);
const project = 'example-owner/workshop';
const plan = { tool: 'screens', projection_base: base, paths: ['show/card.mjs'] };
const secret = 'made-up-signing-secret';
const config = receiverConfigOf(JSON.parse(readFileSync(new URL('../receivers/github-pull-request-review.json', import.meta.url), 'utf8')));
const policy = { project, reviewer_ids: [123], tool: 'screens' };
const makeReview = (extra = {}) => ({
  action: 'submitted',
  repository: { id: 17, full_name: project },
  pull_request: {
    merged: false, state: 'open',
    head: { sha: head, ref: 'screen-review', repo: { id: 17 } },
    base: { ref: 'main', repo: { id: 17 } },
    body: 'This separate body is not part of the review approval.',
  },
  review: { id: 4, state: 'approved', user: { id: 123 }, commit_id: head,
    submitted_at: '2026-12-02T02:00:00-06:00', body: JSON.stringify({ offer_back: plan }) },
  ...extra,
});

test('a signed exact review gives the existing offer step only the approved tool, draft and paths', async t => {
  const facts = [];
  const server = createReceiver({ config, secret, arrive: async fact => { facts.push(fact); } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}${config.path}`;
  const send = (value, signingSecret = secret) => {
    const body = JSON.stringify(value);
    return fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json',
      'x-hub-signature-256': `sha256=${createHmac('sha256', signingSecret).update(body).digest('hex')}` } });
  };
  const review = makeReview();
  assert.equal((await send(review, 'forged')).status, 401);
  assert.equal((await send({ ...review, action: 'dismissed' })).status, 200);
  assert.equal((await send({ ...review, review: { ...review.review, state: 'changes_requested' } })).status, 200);
  assert.equal((await send({ ...review, review: { ...review.review, body: 'Unrelated approval note.' } })).status, 200);
  assert.equal(facts.length, 0);
  assert.equal((await send(review)).status, 200);
  assert.equal((await (await send(review)).json()).duplicates, 1);
  assert.equal(facts.length, 1);
  const [{ payload }] = facts;
  assert.equal(JSON.stringify(payload).includes(review.pull_request.body), false);
  // The receiver carries the approved tool and paths, not the plan's projection_base (receivers/github-pull-request-review.json
  // since 1cbe04751, Dec 4 2026, kept in step with its source).
  const { projection_base: _notCarried, ...carried } = plan;
  assert.deepEqual(githubReviewedSelection(payload, policy), { ...carried, branch: 'screen-review', project_commit: head });
  const edited = (patch) => ({ ...payload, after: JSON.stringify({ ...JSON.parse(payload.after), ...patch }) });
  for (const bad of [
    { ...payload, where: 'github:push' },
    { ...payload, place: 'someone-else/workshop' },
    edited({ reviewer: 44 }),
    edited({ project_id: 42 }),
    edited({ head_id: 42 }),
    edited({ reviewed_commit: 'f'.repeat(40) }),
    edited({ head_branch: 'main' }),
    edited({ paths: undefined }),
    edited({ paths: ['../private.mjs'] }),
    edited({ tool: 'another-tool' }),
    edited({ paths: [] }),
    edited({ paths: ['show/card.mjs', 'show/card.mjs'] }),
  ]) assert.equal(githubReviewedSelection(bad, policy), null);
});
