// The shared plan card writes each line as words a person would say: no "Included:" or "Not included:" label before
// a line (a colon reveal, refused by the founder's copy laws), and a line the plan leaves out ends with a sentence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planCardHtml } from '../show/plan-card/plan-card-html.mjs';

const words = html => html.replace(/<[^>]+>/g, '');
const COLON_REVEAL = /(^|[.!?]\s+)\s*([^\s:.!?]+\s+){0,5}[^\s:.!?]+:\s+[^\s"]/;

test('a plan card line has no colon label, and a line left out says so in a sentence', () => {
  const html = planCardHtml({
    id: 'free',
    name: "1x'er",
    lines: [
      { label: 'Decisions your AI makes with the method', included: true, value: '5 decisions/month' },
      { label: 'Storage for your files', included: false },
      { label: 'Ask the network for people who can help.', included: false },
      'Find and run tools from the Marketplace',
    ],
    notes: ['Two 1-hour calls a month with me for 3 months'],
  });
  const items = [...html.matchAll(/<li data-included="[^"]+">(.*?)<\/li>/g)].map(match => words(match[1]));
  assert.deepEqual(items, [
    'Two 1-hour calls a month with me for 3 months',
    'Decisions your AI makes with the method5 decisions/month',
    "Storage for your files. 1x&#39;er does not include this.",
    "Ask the network for people who can help. 1x&#39;er does not include this.",
    'Find and run tools from the Marketplace',
  ]);
  assert.doesNotMatch(html, /Included:|Not included:/);
  for (const item of items) assert.doesNotMatch(item, COLON_REVEAL, item);
  assert.match(html, /aria-label="1x&#39;er includes"/);
});
