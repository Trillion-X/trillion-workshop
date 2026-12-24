// The short words are the Mac notice list's (NoticeListing.swift ageWords); the long ones stay as they were.
import test from 'node:test';
import assert from 'node:assert/strict';
import { relativeWhen } from '../relative-time.ts';

const now = new Date(2026, 5, 17, 15, 0).getTime(); // a Wednesday
const [MINUTE, HOUR, DAY] = [60_000, 3_600_000, 86_400_000];
const short = (ago) => relativeWhen(now - ago, now, { short: true });

test('short: now, minutes, hours, the weekday within the week, then the date', () => {
  assert.deepEqual([0, 59_000, MINUTE, 59 * MINUTE + 59_000, HOUR, 23.9 * HOUR].map(short), ['now', 'now', '1m', '59m', '1h', '23h']);
  assert.equal(short(DAY), new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(now - DAY));
  assert.equal(short(6 * DAY), new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(now - 6 * DAY));
  assert.equal(short(-30_000), 'now', 'a clock that runs a little fast');
  assert.equal(relativeWhen('no time', now, { short: true }), '');
});

test('the long words are unchanged', () => {
  assert.deepEqual([0, 5 * MINUTE, 3 * HOUR, DAY].map((ago) => relativeWhen(now - ago, now)), ['just now', '5 min ago', '3 hours ago', 'Yesterday']);
});
