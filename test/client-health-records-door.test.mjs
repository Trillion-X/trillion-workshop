// The client health issue's work and its book. Since Nov 19 2026 (50f06a148c) the issue takes its record as input and answers
// the write to keep, with no door object: that contract (reportClientHealthIssue, one task and one record kept once) is tested by
// its owner, tools/keep-record-books-by-kind/test/client-health.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { clientHealthWork, makeClientHealthIssue } from '../tools/keep-record-books-by-kind/read-data/client-health.mjs';

// Deliberately synthetic row data. Production configuration is read from the operator's lists.
const settings = {
  surfaces: [{ id: 'app' }],
  kinds: [{ id: 'client_load', label: 'Slow client load', fix_work: { group_by: ['shell', 'category'] },
    allowed_values: { shell: ['browser'], category: ['request'] } }],
  client_health: { fix_work_row: { id_prefix: 'client-health-', priority: 'high',
    said: '{said} on {shell} · {path}', job: '{said} on {shell} · {path} ({category}).', outcome: '{said} no longer happens.' } },
};
const issue = { key: 'client_load|browser|/lists|request', kind: 'client_load',
  facts: { surface: 'app', path: '/lists', shell: 'browser', category: 'request' } };

test('the original issue key and allowlists preserve stable, private work', () => {
  const first = clientHealthWork({ ...issue, count: 1 }, settings);
  assert.deepEqual(clientHealthWork({ ...issue, count: 9 }, settings), first);
  assert.match(first.id, /^client-health-[a-f0-9]{32}$/);
  assert.throws(() => clientHealthWork({ ...issue, facts: { ...issue.facts, path: '/lists?secret=1' } }, settings), /Invalid client health issue/);
  assert.throws(() => clientHealthWork({ ...issue, facts: { ...issue.facts, shell: 'private-computer' } }, settings), /Invalid client health issue/);
  assert.throws(() => clientHealthWork({ ...issue, kind: 'undeclared' }, settings), /Invalid client health issue/);
});

test('a refused hand-off does not mark an issue as handed; a retry hands it once', async () => {
  const kept = new Map();
  let busy = true, hands = 0;
  const owner = makeClientHealthIssue({ settings, list: () => [...kept.values()], put: (key, value) => kept.set(key, value),
    hand: async () => { if (busy) throw new Error('busy'); hands += 1; return { handoff_id: 'fixture-handoff' }; } });
  await assert.rejects(owner.run('report', issue), /busy/);
  assert.equal(kept.size, 0);
  busy = false;
  assert.deepEqual(await owner.run('report', issue), { handoff_id: 'fixture-handoff' });
  await owner.run('report', issue);
  assert.equal(hands, 1);
  await assert.rejects(owner.run('report', { ...issue, key: 'another' }), /keeps another client health issue/);
});
