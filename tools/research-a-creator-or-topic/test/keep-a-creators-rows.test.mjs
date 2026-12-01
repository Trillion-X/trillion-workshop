// The creator rows keeper sends transcripts to passages only and every other table to its schema only, cut as the Nov 21
// 2026 move cut them, so a transcript kept again lands on the same passage ids.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cut, passagesOf, rowsToKeep } from '../do-work/keep-a-creators-rows.mjs';

const sentence = n => `Sentence number ${n} says one plain thing about the swing. `;
const long = Array.from({ length: 120 }, (_, n) => sentence(n)).join('');

test('a long transcript is cut into pieces of at most about 2,000 characters that end at a sentence end, with nothing lost', () => {
  const pieces = cut(long);
  assert.ok(pieces.length > 1);
  for (const piece of pieces.slice(0, -1)) {
    assert.ok(piece.length >= 1500 && piece.length <= 2001, `length ${piece.length}`);
    assert.match(piece, /[.!?]$/);
  }
  assert.equal(pieces.join(' ').replace(/\s+/g, ' '), long.trim().replace(/\s+/g, ' '));
  assert.deepEqual(cut('short words'), ['short words']);
  assert.deepEqual(cut(''), []);
});

test('each passage names the transcript and its number, its kind, link, creator, date and title', () => {
  const [first, second] = passagesOf({ id: 'record:video-transcripts:yt-a', text: long, kind: 'short', source_url: 'https://y/a', creator: 'C', published: '2026-11-01', video: 'T' });
  assert.deepEqual({ ...first, words: undefined }, { came_from: 'record:video-transcripts:yt-a#1', words: undefined, source_kind: 'transcript-short', source_url: 'https://y/a', creator: 'C', published: '2026-11-01', title: 'T' });
  assert.equal(second.came_from, 'record:video-transcripts:yt-a#2');
});

test('transcripts go only to passages and the other tables only to their schema', () => {
  const lines = [
    JSON.stringify({ table: 'video_transcripts', row: { id: 't1', text: 'a' } }),
    JSON.stringify({ table: 'inspiration_videos', row: { id: 'v1' } }),
    JSON.stringify({ table: 'video_files', row: { id: 'f1' } }),
  ];
  assert.deepEqual(Object.keys(rowsToKeep(lines, true)), ['video_transcripts']);
  assert.deepEqual(Object.keys(rowsToKeep(lines, false)).sort(), ['inspiration_videos', 'video_files']);
  assert.throws(() => rowsToKeep([JSON.stringify({ table: 'x;drop', row: {} })], true), /not a table name/);
});
