import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { planAuthorRemove, planAuthorSave, planAuthorShow } from '../do-work/author-a-tour.mjs';
import { foldTours, selectTrigger } from '../do-work/tour.mjs';

const settings = JSON.parse(readFileSync(new URL('../../tours-screen/read-data/tours.json', import.meta.url), 'utf8'));
const command = fileURLToPath(new URL('../commands/author-tours.mjs', import.meta.url));
const viewer = { email: 'member@example.test', groups: ['Fundamentals'] };
const other = { email: 'other@example.test', groups: [] };
const input = {
  audience: { kind: 'person', email: viewer.email },
  start: { on: 'first-visit' },
  tour: {
    title: 'Your first visit',
    steps: [{
      content: { content_kind: 'glance', payload: { title: 'Open the schedule' } },
      target_ref: { from: 'selector', query: '[data-sidebar-surface-id="example.schedule"]' },
    }],
  },
  rules: [{ id: 'no-stock-word', words: ['zorblax'], says: 'Use concrete words.' }],
};
const now = () => new Date('2026-11-20T09:00:00Z');
const save = (request = input, tours = []) => planAuthorSave({ input: request, tours, settings, now, judgeWords: () => [], isRunnable: () => true });
const run = (verb, request) => spawnSync(process.execPath, [command, verb], { input: JSON.stringify(request), encoding: 'utf8' });

test('authoring plans one valid scoped row and reuses existing one-use and replay mechanics', () => {
  const plan = save();
  assert.equal(plan.writes.length, 1);
  assert.equal(plan.writes[0].address_label, settings.tours_label);
  assert.equal(plan.writes[0].expected_revision, null);
  const definition = plan.writes[0].payload;
  const [replay, first] = definition.triggers;
  assert.deepEqual(definition.audience, input.audience);
  assert.deepEqual(replay.on_event, { event_kind: 'walkthrough-requested', match: { walkthrough_id: definition.id } });
  assert.equal(selectTrigger(definition.triggers, { event_kind: 'first-use-ready' }), first);
  const consumed = new Set([first.once_key]);
  assert.equal(selectTrigger(definition.triggers, { event_kind: 'first-use-ready' }, consumed), null);
  const restarted = selectTrigger(definition.triggers, { event_kind: 'walkthrough-requested', walkthrough_id: definition.id }, consumed);
  assert.equal(restarted.reason, replay.reason);
  assert.equal(restarted.once_key, undefined);
});

test('named facts trigger only on their match, and on-demand has no automatic trigger', () => {
  const fact = save({ ...input, start: { on: 'on-event', event_kind: 'lesson-finished', match: { name: 'one' } } }).writes[0].payload;
  assert.equal(selectTrigger(fact.triggers, { event_kind: 'lesson-finished', name: 'two' }), null);
  assert.equal(selectTrigger(fact.triggers, { event_kind: 'lesson-finished', name: 'one' })?.reason, 'on-event');
  const demand = save({ ...input, start: { on: 'on-demand' } }).writes[0].payload;
  assert.equal(demand.triggers.length, 1);
  assert.throws(() => save({ ...input, start: { on: 'on-event', event_kind: 'something', match: [] } }), /event fields/);
});

test('editing retains the same scope and increments revision and removal produces an engine tombstone', () => {
  const row = save().writes[0].payload;
  const edit = { ...input, tour: { ...input.tour, id: row.id, title: 'Your second visit' } };
  const change = save(edit, [row]).writes[0];
  assert.equal(change.expected_revision, row.revision);
  const edited = change.payload;
  assert.equal(edited.revision, 2);
  assert.equal(edited.id, row.id);
  assert.throws(() => save({ ...edit, audience: { kind: 'everyone' } }, [row]), /Keep the existing tour audience/);
  const removal = planAuthorRemove({ tour_id: row.id, tours: [row], settings }).writes[0];
  assert.equal(removal.expected_revision, row.revision);
  const tombstone = removal.payload;
  assert.deepEqual(foldTours([row, tombstone]), {});
  assert.throws(() => planAuthorRemove({ tour_id: 'toString', tours: [row], settings }), /current tour rows/);
});

test('only the actual admitted viewer can receive a show ask, and caller claims cannot substitute', () => {
  const row = save().writes[0].payload;
  const request = { tour_id: row.id, viewer };
  const options = { input: request, tours: [row], settings, now };
  for (const admitted of [undefined, other]) {
    assert.throws(() => planAuthorShow({ ...options, viewer: admitted }), /available to this signed-in person/);
  }
  const shown = planAuthorShow({ ...options, viewer });
  assert.equal(shown.result.shown, row.id);
  assert.equal(shown.writes[0].address_label, settings.show_label);
  assert.equal(Object.hasOwn(shown.writes[0].payload, 'viewer'), false);
});

test('the real command emits rows, applies the owner word rules, and has no unbound show verb', () => {
  const good = run('save', input);
  assert.equal(good.status, 0, good.stderr || good.stdout);
  const { result } = JSON.parse(good.stdout);
  assert.equal(result.tour_id, 'own-your-first-visit');
  const bad = run('save', { ...input, tour: { ...input.tour, title: 'zorblax' } });
  assert.equal(bad.status, 1);
  assert.match(JSON.parse(bad.stdout).error, /Rewrite these words/);
  const removed = run('remove', { tour_id: result.tour_id, tours: [result.writes[0].payload] });
  assert.equal(removed.status, 0, removed.stderr || removed.stdout);
  assert.equal(JSON.parse(removed.stdout).result.writes[0].payload.status, 'deleted');
  const show = run('show', { tour_id: result.tour_id, tours: [result.writes[0].payload], viewer });
  assert.equal(show.status, 1);
  assert.match(JSON.parse(show.stdout).error, /Choose save or remove/);
});
