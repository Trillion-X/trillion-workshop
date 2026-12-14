// The progress screen's answer: a source not read is never zero, a refused statement keeps the database's words, targets
// are the one in force today or the date to reach a goal by, and leaks are measured only between read people stages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { progressAnswer, rowsOf, targetOn, totalsOf } from '../read-data/progress-answer.mjs';

test('rows in column order and rows as objects read the same, and a row with no value is left out', () => {
  const columns = ['at', 'key', 'value'];
  assert.deepEqual(rowsOf({ columns, rows: [['2026-12-01', null, '3'], ['2026-12-02', 'a', null]] }), [{ at: '2026-12-01', key: null, value: 3 }]);
  assert.deepEqual(rowsOf({ rows: [{ at: '2026-12-01T00:00:00Z', key: 'a', value: 2 }] }), [{ at: '2026-12-01', key: 'a', value: 2 }]);
});

test('totals sum keys within a day and days within a key', () => {
  const totals = totalsOf([{ at: '2026-12-01', key: 'a', value: 1 }, { at: '2026-12-01', key: 'b', value: 2 }, { at: '2026-12-02', key: 'a', value: 4 }, { at: null, key: 'c', value: 5 }]);
  assert.deepEqual(totals.days, { '2026-12-01': 3, '2026-12-02': 4 });
  assert.deepEqual(totals.keys, { a: 5, b: 2, c: 5 });
  assert.equal(totals.total, 12);
  assert.equal(totals.latest, 4);
});

test('the target in force is the newest on or before today, else the first date to reach it by', () => {
  assert.equal(targetOn([{ at: '2026-12-07', value: 1 }, { at: '2026-12-14', value: 200 }], '2026-12-13').value, 1);
  const goal = targetOn([{ at: '2028-06-30', value: 1e9 }, { at: '2028-12-31', value: 1e10 }], '2026-12-13');
  assert.equal(goal.value, 1e9);
  assert.equal(goal.by, '2028-06-30');
  assert.equal(goal.milestones.length, 2);
});

test('not read, failed and read readings stay apart, and leaks skip what was not read', () => {
  const readings = [
    { id: 'goal', part: 'goal', place: 1, name: 'G', unit: 'usd', sql: 's', is_target: true, source: 'goals' },
    { id: 'arr', part: 'goal', place: 1, name: 'A', unit: 'usd', sql: 's', against: 'goal', source: 'members' },
    { id: 'site', part: 'funnel', place: 1, name: 'Site', unit: 'people', sql: null, why_not_read: 'no reading kept', source: 'analytics' },
    { id: 'visits', part: 'funnel', place: 2, name: 'Visits', unit: 'people', sql: 's', source: 'journey' },
    { id: 'broken', part: 'funnel', place: 3, name: 'B', unit: 'people', sql: 's', source: 'x' },
    { id: 'leads', part: 'funnel', place: 4, name: 'Leads', unit: 'people', sql: 's', source: 'journey' },
  ];
  const answers = {
    goal: { result: { rows: [{ at: '2027-06-15', key: null, value: 1000000 }] } },
    arr: { result: { rows: [{ at: '2026-12-13', key: null, value: 0 }] } },
    visits: { result: { rows: [{ at: '2026-12-12', key: null, value: 10 }, { at: '2026-12-13', key: null, value: 10 }] } },
    broken: { error: 'ERROR: relation "x" does not exist' },
    leads: { result: { rows: [{ at: '2026-12-13', key: null, value: 5 }] } },
  };
  const answer = progressAnswer({ readings, answers, today: '2026-12-13', read_at: '2026-12-13T10:00:00Z' });
  assert.deepEqual(answer.parts.goal.map(reading => reading.id), ['arr']);
  assert.equal(answer.parts.goal[0].target.value, 1000000);
  assert.equal(answer.parts.goal[0].target.by, '2027-06-15');
  const [site, visits, broken, leads] = answer.parts.funnel;
  assert.equal(site.state, 'not-read');
  assert.equal(site.total, undefined);
  assert.equal(broken.state, 'failed');
  assert.match(broken.why, /does not exist/);
  assert.equal(visits.kept_from, undefined);
  assert.deepEqual(leads.kept_from, { id: 'visits', share: 0.25 });
  assert.equal(visits.today, 10);
  assert.equal(visits.figure, 20);
});

test('the figure rule: running totals stand at the latest day, a wait at its most', () => {
  const readings = [
    { id: 'views', part: 'funnel', place: 1, name: 'V', unit: 'count', sql: 's', figure: 'latest', source: 'channel totals' },
    { id: 'stuck', part: 'pipeline', place: 1, name: 'S', unit: 'hours', sql: 's', figure: 'most', source: 'waits' },
  ];
  const answers = {
    views: { result: { rows: [{ at: '2026-12-12', key: 'a', value: 100 }, { at: '2026-12-13', key: 'a', value: 120 }, { at: '2026-12-13', key: 'b', value: 5 }] } },
    stuck: { result: { rows: [{ at: null, key: 'read-records', value: 460 }, { at: null, key: 'edit', value: 271 }] } },
  };
  const answer = progressAnswer({ readings, answers, today: '2026-12-13', read_at: 'x' });
  assert.equal(answer.parts.funnel[0].figure, 125);
  assert.equal(answer.parts.pipeline[0].figure, 460);
});
