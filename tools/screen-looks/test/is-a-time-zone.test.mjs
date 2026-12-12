// isTimeZone answers from the platform's Intl, so the page bundle that reads a look plan reaches no scheduling engine.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isTimeZone } from '../read-data/look-over-time.mjs';

test('a valid time zone name is a time zone', () => {
  for (const name of ['Europe/London', 'UTC', 'America/New_York', 'america/new_york', 'Etc/GMT+5']) assert.equal(isTimeZone(name), true, name);
});

test('an invalid time zone name is not a time zone', () => {
  for (const name of ['Mars/Olympus', 'Not a zone', 'GMT+5', '+05:00', '-0800', 'Europe/../London', ' UTC ', 'A'.repeat(81)]) assert.equal(isTimeZone(name), false, name);
});

test('an empty or non-text value is not a time zone', () => {
  for (const value of ['', null, undefined, 5, {}, []]) assert.equal(isTimeZone(value), false, String(value));
});

test('the look-over-time module imports no scheduling engine', () => {
  assert.doesNotMatch(readFileSync(new URL('../read-data/look-over-time.mjs', import.meta.url), 'utf8'), /timed-action/);
});
