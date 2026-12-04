// The copy backfill: a failed make is written as failed with its reason, never as done, and the next drain makes it again.
// No Files, ffmpeg or network is reached: `make` and `read` are fakes, and the keep step is run with an empty environment.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { drain, keepByTheSendRoad } from '../do-work/make-proxies.mjs';
import { released } from '../tests/released-callers.mjs';

const one = name => '1f:' + name.repeat(64).slice(0, 64);
const read = { call: async () => ({ byte_length: 10 }) };
const lines = file => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
function folderWith(identities) {
  const folder = mkdtempSync(join(tmpdir(), 'proxies-'));
  released(['test'], { folder });
  for (const identity of identities) appendFileSync(join(folder, 'wanted.jsonl'), JSON.stringify({ identity, kind: '540p', caller: 'test' }) + '\n');
  return folder;
}

test('a failed make goes to failed.jsonl, never to done.jsonl, and the next drain makes it again', async () => {
  const [a, b] = [one('a'), one('b')];
  const folder = folderWith([a, b]);
  let broken = true;
  const make = async ({ identity }) => (broken ? { error: 'the send road kept nothing', read_bytes: 0 } : { value: { identity: one('c') }, read_bytes: 5 });
  await drain({ folder, read, budget: 1000, make });
  assert.equal(lines(join(folder, 'done.jsonl')).length, 0);
  const failed = lines(join(folder, 'failed.jsonl'));
  assert.deepEqual(failed.map(row => row.identity), [a]);
  assert.match(failed[0].error, /send road/);
  broken = false;
  await drain({ folder, read, budget: 1000, make });
  assert.deepEqual(lines(join(folder, 'done.jsonl')).map(row => row.identity), [a, b]);
});

test('no vault reader named: the keep step refuses before any work, and a drain over it fails the recording instead of finishing it', async () => {
  await assert.rejects(keepByTheSendRoad('/nonexistent/copy.mp4', '/nonexistent', {}, '/nonexistent-home'), /keeps no run-sql settings file \/nonexistent-home\/.config\/run-sql-in-my-database\/settings.json/);
  const a = one('d');
  const folder = folderWith([a]);
  const make = async () => { try { await keepByTheSendRoad('/nonexistent/copy.mp4', folder, {}, '/nonexistent-home'); } catch (error) { return { error: error.message, read_bytes: 0 }; } };
  await drain({ folder, read, budget: 1000, make });
  assert.equal(lines(join(folder, 'done.jsonl')).length, 0);
  assert.equal(lines(join(folder, 'failed.jsonl')).length, 1);
});
