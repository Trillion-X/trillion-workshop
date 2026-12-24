// The livestream server loads ai-notices.ts in plain Node, with no bundler. This proves the file imports there, and that a
// made-up AI that is working, one that needs the person, and one that is finished each get the right row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { aiNotice } from '../ai-notices.ts';
import { needsOf } from '../notification-kinds.ts';

test('plain Node loads ai-notices.ts and gives the right row for a working AI, one that needs the person, and a finished one', () => {
  const base = { id: 'made-up-1', name: 'Made-up agent', provider: null };
  const working = aiNotice({ ...base, state: 'working', said: 'Reading the brief' });
  assert.equal(working.key, 'ai:made-up-1');
  assert.equal(working.kind, 'ai-working');
  assert.equal(working.running, true);
  assert.equal(working.chips[0].text, 'Working');
  assert.equal(needsOf(working.kind), false);

  const asking = aiNotice({ ...base, state: 'needs-you', said: 'Which branch should I use?' });
  assert.equal(asking.key, 'ai:made-up-1', 'the same row as the working one');
  assert.equal(asking.kind, 'ai-needs-you');
  assert.equal(asking.running, false);
  assert.equal(asking.chips[0].text, 'Needs you');
  assert.equal(needsOf(asking.kind), true, 'a needs-you row is marked by the flag');

  const finished = aiNotice({ ...base, state: 'finished', said: 'Done' });
  assert.equal(finished.key, 'ai:made-up-1');
  assert.equal(finished.kind, 'ai-finished');
  assert.equal(finished.running, false);
  assert.equal(finished.chips[0].text, 'Finished');
  assert.equal(needsOf(finished.kind), false);
});
