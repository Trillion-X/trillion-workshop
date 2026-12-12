// The answer-engine check draws a list or a quote paragraph as its own words, not as an object's name: the words it counts
// for an article with a list and a quote equal the words of the same article written as plain paragraphs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TOOL = fileURLToPath(new URL('../do-work/check-an-article-for-answer-engines.mjs', import.meta.url));
const run = (sections, row = { check_ids: [] }) => {
  const article = { slug: 'a', title: 'A title', description: 'x', sections, short_version: [], sources: [] };
  const done = spawnSync(process.execPath, [TOOL, JSON.stringify(article), JSON.stringify(row), 'Brand', 'https://example.test'], { encoding: 'utf8' });
  return JSON.parse(done.stdout.trim().split('\n').pop());
};

test('list and quote paragraphs count as their words', () => {
  const shaped = run([{ heading: 'What now?', paragraphs: [{ text: 'Start here.' }, { items: ['first move', 'second move'] }, { quote: 'a plain quoted line' }] }]);
  const plain = run([{ heading: 'What now?', paragraphs: [{ text: 'Start here.' }, { text: 'first move' }, { text: 'second move' }, { text: 'a plain quoted line' }] }]);
  assert.equal(shaped.words, plain.words);
  assert.ok(shaped.words >= 14, `counted ${shaped.words}`);
});

test('an advisory check that misses is reported and does not refuse; the same check as a required one refuses', () => {
  const words = Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ');
  const sections = [{ heading: 'What now?', paragraphs: [{ text: words }] }];
  const required = run(sections, { check_ids: ['as-of-dates'] });
  assert.equal(required.passed, false);
  assert.deepEqual(required.failed.map(f => f.id), ['as-of-dates']);
  const advisory = run(sections, { check_ids: [], advisory_ids: ['as-of-dates'] });
  assert.equal(advisory.passed, true);
  assert.deepEqual(advisory.failed, []);
  assert.deepEqual(advisory.advisory.map(f => f.id), ['as-of-dates']);
});

// Dec 9 2026: an article kept as body_markdown with no sections was drawn as an empty body, so has-faq and
// answer-in-first-60-words failed though the live page (which draws the markdown through articles.ts toSections) holds both.
test('an article kept as markdown with no sections is judged on the body the live page draws', () => {
  const article = (body_markdown) => ({ slug: 'a', title: 'A title', description: 'x', body_markdown, sections: null, short_version: null, sources: [] });
  const checkOf = (one, row) => {
    const done = spawnSync(process.execPath, [TOOL, JSON.stringify(one), JSON.stringify(row), 'Brand', 'https://example.test'], { encoding: 'utf8' });
    return JSON.parse(done.stdout.trim().split('\n').pop());
  };
  // An owner's row as a site keeps it: has-faq is a shipped check, answer-in-first-60-words a check of the owner's own.
  const row = { check_ids: ['has-faq'], extra_checks: [{"area":"answer","check":{"each":{"following_paragraph_words":{"max":60,"min":15}},"elements":{"tags":["h2"],"within_main":true},"nth":0},"fix":"Open the first section with the reader's question as its heading and answer it in one paragraph of 60 words or fewer.","from":["lead brief Dec 3 2026: answer in the first 40-60 words"],"id":"answer-in-first-60-words","says":"The direct answer is the first paragraph under the first H2, 60 words or fewer","scored":true}] };
  const good = checkOf(article('An opening line with no heading.\n\n## Why does the hip lead?\n\nThe hip leads first and everything above it lags behind, so the chest and the arm get pulled along by the turn.\n\n## Does the arm push?\n\nNo. The arm follows the turn.\n\n## Is the curve exact?\n\nNo. It is a feel.'), row);
  assert.deepEqual(good.failed, [], JSON.stringify(good.failed));
  assert.ok(good.words >= 30, `counted ${good.words}`);
  const long = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ');
  const bad = checkOf(article(`## Why does the hip lead?\n\n${long}`), row);
  assert.ok(bad.failed.some(f => f.id === 'answer-in-first-60-words'), JSON.stringify(bad.failed));
  assert.ok(bad.words >= 80, `counted ${bad.words}`);
});
