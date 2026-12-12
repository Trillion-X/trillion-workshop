// tools/workflows/test/keep-new-videos-keeps-description-links.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { correctedDefinition, correction } from '../do-work/correct-checks-read-bindings.mjs';

const feed = () => ({
  steps: ['resolve-cataloged-channel', 'read-public-feed', 'keep-new-items', 'recount-cataloged-channel',
    'queue-creator-source-review'].map(id => ({ id, kind: 'ask' })).concat([{ id: 'answer', kind: 'return' }]),
  edges: [
    { from: 'resolve-cataloged-channel', kind: 'always', to: 'read-public-feed' },
    { from: 'read-public-feed', kind: 'always', to: 'keep-new-items' },
    { from: 'keep-new-items', kind: 'always', to: 'recount-cataloged-channel' },
    { from: 'recount-cataloged-channel', kind: 'always', to: 'queue-creator-source-review' },
    { from: 'queue-creator-source-review', kind: 'always', to: 'answer' },
  ],
});

const record = () => correction('keep-new-videos-keeps-description-links');

test('keep-description-links sits between keep-new-items and recount-cataloged-channel, once', () => {
  const first = correctedDefinition(feed(), record());
  assert.equal(first.changed, true);
  assert.ok(first.definition.steps.some(step => step.id === 'keep-description-links'));
  const next = id => first.definition.edges.filter(edge => edge.from === id).map(edge => edge.to);
  assert.deepEqual(next('keep-new-items'), ['keep-description-links']);
  assert.deepEqual(next('keep-description-links'), ['recount-cataloged-channel']);
  assert.equal(correctedDefinition(first.definition, record()).changed, false, 'a second apply changes nothing');
});

test('the step keeps links in the existing outside_resources owner, once per URL, and drops nothing', () => {
  const step = record().steps[0].added_step;
  const sql = step.config.input.statements[2].sql;
  assert.equal(step.config.name, 'tool:run-sql-in-my-database');
  assert.equal(step.config.input.then, 'commit');
  assert.match(sql, /insert into public\.outside_resources/);
  assert.match(sql, /on conflict \(url\) do nothing/);
  assert.match(sql, /library_links/);
  assert.match(sql, /order by iv\.published desc limit 30/);
  assert.doesNotMatch(sql, /\b(delete|drop|truncate|update)\b/i);
  assert.match(sql, /\[\.\]\[\.\]\[\.\]\$/, 'a link YouTube cut short with three dots is not kept');
});
