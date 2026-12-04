// The answer-engine check draws a list or a quote paragraph as its own words, not as an object's name: the words it counts
// for an article with a list and a quote equal the words of the same article written as plain paragraphs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TOOL = fileURLToPath(new URL('../do-work/check-an-article-for-answer-engines.mjs', import.meta.url));
const run = sections => {
  const article = { slug: 'a', title: 'A title', description: 'x', sections, short_version: [], sources: [] };
  const done = spawnSync(process.execPath, [TOOL, JSON.stringify(article), JSON.stringify({ check_ids: [] }), 'Brand', 'https://example.test'], { encoding: 'utf8' });
  return JSON.parse(done.stdout.trim().split('\n').pop());
};

test('list and quote paragraphs count as their words', () => {
  const shaped = run([{ heading: 'What now?', paragraphs: [{ text: 'Start here.' }, { items: ['first move', 'second move'] }, { quote: 'a plain quoted line' }] }]);
  const plain = run([{ heading: 'What now?', paragraphs: [{ text: 'Start here.' }, { text: 'first move' }, { text: 'second move' }, { text: 'a plain quoted line' }] }]);
  assert.equal(shaped.words, plain.words);
  assert.ok(shaped.words >= 14, `counted ${shaped.words}`);
});
