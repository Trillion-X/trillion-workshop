// tool:describe-a-screen-from-its-reads: one catalogue screen drawn from its reads (do-work/describe-a-screen-from-its-reads.mjs),
// as the generic screen host drew it (decision dec8-d6-screen-reads-20261210). Every read answer here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, describeAScreenFromItsReads, drawLayout, narrowedTo, readTools, readsScreenOf } from '../do-work/describe-a-screen-from-its-reads.mjs';

const ROWS = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
const ROW = ROWS.records.map(record => record.payload ?? record).find(row => row.id === 'tool:describe-a-screen-from-its-reads');
// A made-up AI apps & keys answer: no app connected, one key, a webhooks section the read already wrote.
const AI_APPS = { apps: [], keys: [{ id: 'key-1', label: 'A made-up key', created_day: 'Dec 1, 2026', last_used_day: null }],
  webhooks_section: { id: 'webhooks', heading: 'Webhooks', body: 'A made-up webhook section.', rows: [{ id: 'none', title: 'No webhooks yet' }] } };

test('the four structural nodes place what their bindings answer, and a null leaves its field out', () => {
  const evaluate = (binding, input) => binding.select.path.reduce((at, key) => at?.[key], input) ?? null;
  const bound = path => ({ $kind: 'binding', select: { from: 'self', path } });
  const drawn = drawLayout({
    title: bound(['reads', 'a', 'title']),
    missing: bound(['reads', 'a', 'nothing']),
    rows: { $kind: 'each', of: bound(['reads', 'a', 'items']), as: { id: bound(['item', 'id']) } },
    lead: { $kind: 'choose', when: bound(['reads', 'a', 'on']), then: 'On', else: 'Off' },
    sections: { $kind: 'join', of: [[{ id: 'one' }], { id: 'two' }] },
  }, { reads: { a: { title: 'Made up', on: true, items: [{ id: 'x' }, { id: 'y' }] } } }, evaluate);
  assert.deepEqual(drawn, { title: 'Made up', rows: [{ id: 'x' }, { id: 'y' }], lead: 'On', sections: [{ id: 'one' }, { id: 'two' }] });
});

test('a screen narrowed to one row shows only that row, open, under no header, and says how to show all', () => {
  const description = { title: 'T', lead: 'L', sections: [{ id: 's', rows: [{ id: 'r1', title: 'One' }, { id: 'r2', title: 'Two' }] }, { id: 'steps', body: 'b' }] };
  const narrowed = narrowedTo(description, { show_row: '"two"' });
  assert.equal(narrowed.hide_header, true);
  assert.equal(narrowed.lead, undefined);
  assert.deepEqual(narrowed.sections, [{ id: 's', rows: [{ id: 'r2', title: 'Two', starts_open: true }] }]);
  assert.deepEqual(narrowed.narrowed, { label: 'Show all' });
  assert.equal(narrowedTo(description, { show_row: 'nothing named this' }), description, 'naming no row leaves the screen as built');
  assert.equal(narrowedTo(description, {}), description);
});

test('the AI apps & keys screen is drawn from its one read with the real formula engine, as the caller', async () => {
  const asked = [];
  const host = { run: async (tool, input, options) => { asked.push({ tool, input, options }); return AI_APPS; } };
  const drawn = await describeAScreenFromItsReads({ input: { screen: 'ai-apps' }, account_id: 'acct-a' }, host);
  assert.deepEqual(asked.map(one => one.tool), ['tool:read-ai-apps']);
  assert.match(asked[0].options.key, /^tool:read-ai-apps:/, 'a nested read is keyed by its tool and input');
  assert.equal(drawn.title, 'AI apps & keys');
  assert.deepEqual(drawn.sections.map(section => section.id), ['apps', 'keys', 'webhooks']);
  // The one key read, then the layout's own row to make another.
  assert.deepEqual(drawn.sections.find(section => section.id === 'keys').rows.map(row => row.id), ['key-1', 'make-a-key']);
});

test('get-started is drawn whole from read-setup, its input bound from the asking browser', async () => {
  const asked = [];
  const drawn = await describe(readsScreenOf('get-started'), { query: {}, browser: { origin: 'https://app.example.test', user_agent: 'Sample browser' }, account_id: 'acct-a' },
    async (tool, input) => { asked.push({ tool, input }); return { title: 'Made-up setup', ready: false, requirements: [] }; });
  assert.deepEqual(asked, [{ tool: 'tool:read-setup', input: { user_agent: 'Sample browser', origin: 'https://app.example.test' } }]);
  assert.deepEqual(drawn, { title: 'Made-up setup', ready: false, requirements: [] });
});

test('progress hands the screen tool:see-my-decisions answered to tool:read-progress as that owner\'s own input', async () => {
  const decisions = { free: false, summaries: [], pursuits: [], space_pursuits: [] };
  const progress = { kind: 'progress', free: false, decisions: 0 };
  const asked = [];
  const drawn = await describe(readsScreenOf('progress'), { query: {}, browser: {}, account_id: 'acct-a' },
    async (tool, input) => { asked.push({ tool, input }); return tool === 'tool:see-my-decisions' ? decisions : progress; });
  assert.deepEqual(asked, [{ tool: 'tool:see-my-decisions', input: {} }, { tool: 'tool:read-progress', input: { screen: decisions } }]);
  assert.deepEqual(drawn, progress);
});

test('business is drawn from read-business, and a service not read yet offers the connections page by its address', async () => {
  const business = { connected: [{ label: 'A made-up service', state: 'unread' }], operator: null, service_names: ['A made-up service'], since_words: 'December 1' };
  const drawn = await describe(readsScreenOf('business'), { query: {}, browser: {}, account_id: 'acct-a' }, async () => business);
  assert.equal(drawn.title, 'Business');
  const opens = JSON.stringify(drawn).match(/"open":"[^"]*"/g) ?? [];
  assert.ok(opens.every(open => open === '"open":"/connections"'), opens.join(', '));
});

test('a screen not in the catalogue, or not given, is refused in words naming what to send', async () => {
  await assert.rejects(describeAScreenFromItsReads({ input: { screen: 'no-such-screen' }, account_id: 'acct-a' }, { run: async () => ({}) }), error => error.code === 'not_found' && /no-such-screen/.test(error.message));
  await assert.rejects(describeAScreenFromItsReads({ input: {}, account_id: 'acct-a' }), error => error.code === 'bad_input');
  await assert.rejects(describeAScreenFromItsReads({ input: { screen: 'a/b' } }), error => error.code === 'bad_input');
  await assert.rejects(describeAScreenFromItsReads({ input: { screen: 'ai-apps', query: { id: 1 } } }), error => error.code === 'bad_input');
});

test('the row declares only reads the catalogue screens run, and takes its account from the caller, never the input', () => {
  const screensRun = new Set(readTools());
  assert.ok(ROW.invoke.records.runs.length > 0);
  for (const tool of ROW.invoke.records.runs) assert.ok(screensRun.has(tool), `${tool} is a read some catalogue screen runs`);
  assert.deepEqual(ROW.invoke.stdin.account_id, { fill: { from: 'task', field: 'context.account_id' } });
  assert.equal(ROW.input_schema.properties.account_id, undefined);
  assert.deepEqual(ROW.invoke.run.slice(2), ['/opt/show-my-screens-from-a-catalogue-of-reads-and-layouts/do-work/describe-a-screen-from-its-reads.mjs', 'describeAScreenFromItsReads']);
});
