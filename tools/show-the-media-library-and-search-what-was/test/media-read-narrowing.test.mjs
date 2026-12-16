// Which files Media reads from the rules on its list (web/src/workspace/media-read-narrowing.mjs). Known bad (Dec 16
// 2026, 1:37 AM CST): a type rule answered only over the 60 rows in hand.
import assert from 'node:assert/strict';
import test from 'node:test';
import { narrowingOf, narrowingKey, typeLabel } from '../web/src/workspace/media-read-narrowing.mjs';

const rule = (operator, values, field = 'media_type') => ({ kind: 'rule', field, operator, params: { values } });
const all = (...rules) => ({ kind: 'group', combinator: 'and', negate: false, rules });

test('a type rule every row must pass narrows the read', () => {
  assert.deepEqual(narrowingOf(all(rule('is_any_of', ['video/quicktime'])), 'media_type'), { only: ['video/quicktime'], never: [] });
  assert.deepEqual(narrowingOf(all(rule('is_none_of', ['image/svg+xml', 'image/png'])), 'media_type'), { only: null, never: ['image/png', 'image/svg+xml'] });
});

test('rules that may let other files in never narrow', () => {
  const none = { only: null, never: [] };
  assert.deepEqual(narrowingOf({ ...all(rule('is_any_of', ['video/mp4'])), combinator: 'or' }, 'media_type'), none);
  assert.deepEqual(narrowingOf({ ...all(rule('is_any_of', ['video/mp4'])), negate: true }, 'media_type'), none);
  assert.deepEqual(narrowingOf(all(all(rule('is_any_of', ['video/mp4']))), 'media_type'), none);
  assert.deepEqual(narrowingOf(all(rule('contains', ['mp4'])), 'media_type'), none);
  assert.deepEqual(narrowingOf(all(rule('is_any_of', ['Ready here'], 'stored')), 'media_type'), none);
  assert.deepEqual(narrowingOf(null, 'media_type'), none);
});

test('several type rules combine as all of them, canonically', () => {
  const narrowing = narrowingOf(all(rule('is_any_of', ['video/quicktime', 'video/mp4', 'video/mp4']), rule('is_any_of', ['video/mp4', 'audio/wav']), rule('is_none_of', ['x'])), 'media_type');
  assert.deepEqual(narrowing, { only: ['video/mp4'], never: ['x'] });
  assert.equal(narrowingKey(narrowing), narrowingKey(narrowingOf(all(rule('is_any_of', ['video/mp4']), rule('is_none_of', ['x'])), 'media_type')));
});

test('a type is named by its file endings', () => {
  const types = { mov: 'video/quicktime', mp4: 'video/mp4', m4v: 'video/mp4' };
  assert.equal(typeLabel('video/quicktime', types), 'MOV');
  assert.equal(typeLabel('video/mp4', types), 'M4V, MP4');
  assert.equal(typeLabel('image/x-sony-tim', types), 'image/x-sony-tim');
});
