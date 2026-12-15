import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { answerOfError } from '../do-work/play-an-edit.mjs';

// Dec 15 2026, 10:04 AM CST: checks#version-preview kept the first 600 characters of the player's error, which began with the whole
// composite command (four inputs, a filter graph, an output path), so what ffmpeg's guard wrote after it was never seen.
const failed = (words, status = 3) => {
  const long = Array.from({ length: 12 }, (_, at) => `/a/long/preview-cache/overlay-1f-${String(at).repeat(64).slice(0, 64)}.webm`);
  try {
    execFileSync('sh', ['-c', `printf '%s\\n' 'first line' ${JSON.stringify(words)} >&2; exit ${status}`, ...long], { stdio: 'pipe' });
  } catch (error) { return error; }
  throw new Error('the program did not fail');
};

test('a failed program is said by its own reason first, so the head a caller keeps holds it', () => {
  const answer = answerOfError(failed('BLOCKED [NOT A WAITING STEP]: ffmpeg writes composite.mp4.part.mp4'));
  assert.match(answer.error, /^sh exited 3: first line\nBLOCKED \[NOT A WAITING STEP\]: ffmpeg writes composite\.mp4\.part\.mp4 \(command: sh -c /);
  assert.ok(answer.error.slice(0, 600).includes('BLOCKED [NOT A WAITING STEP]'), 'the first 600 characters hold the reason');
  assert.deepEqual([answer.program, answer.exit, answer.signal], ['sh', 3, null]);
  assert.ok(answer.error.length < 2000, 'the command is cut to its head');
});

test('a long reason keeps its end, where a program says why it stopped', () => {
  const answer = answerOfError(failed(`${'x'.repeat(5000)} the last words`));
  assert.match(answer.reason, /^\.\.\.x+ the last words$/);
  assert.equal(answer.reason.length, 1203);
});

test('a program that wrote nothing says so, and any other failure keeps its own words', () => {
  let quiet;
  try { execFileSync('sh', ['-c', 'exit 5'], { stdio: 'pipe' }); } catch (error) { quiet = error; }
  assert.equal(answerOfError(quiet).error, 'sh exited 5: it wrote nothing on its error stream (command: sh -c exit 5)');
  assert.deepEqual(answerOfError(new Error('A version is 1f: and 64 hex digits.')), { error: 'A version is 1f: and 64 hex digits.' });
});
