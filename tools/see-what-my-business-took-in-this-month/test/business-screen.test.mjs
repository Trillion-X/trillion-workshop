// Ported from old trillion test/business-screen.test.mjs (Trillion-X/trillion before 4ffa1dc4a2).
//
// Business (do-work/business-screen.mjs) is every signed-in person's screen about their own business, a catalogue
// screen (tool:business in tools/show-my-screens-from-a-catalogue-of-reads-and-layouts) drawn from one read,
// tool:read-business: the read sums this month's money from the person's own Stripe connection per currency; a person
// with nothing connected has no service read; a failed read says so with no number; the operator still has Trillion's
// paid plans, price tests and use. The catalogue screen and its layout were retired in e7c1b48831 (Nov 20 2026), so
// these tests read the read's facts, the words each figure is shown in.
//
// Adapted:
// - The old test ran the read through the old Worker's Workshop with a mocked HTTP box, so it saw the request Stripe was
//   sent. The money read is now the engine's http run of tool:stripe-events-read_money_since (the engine fills and sends
//   it); here the read's runner answers what that run answers, and the request is checked on the row's own template.
// - Which services the person connected has no owner a Workshop run can reach (old: the account's held-values connection
//   summaries). The tests that give a list of connections draw exactly as before; the screen's own read has none, so
//   each service's connection is unknown, its money is read, and a read that fails is drawn as a failed read.
// - The operator's part (old: the service's payment config, call pool and price-test book) has no owner here, so the
//   operator test draws from the facts operatorBusiness gathered from the old test's pool, not from that pool.
// - The routing assertions (own-resource-compatibility, account-routes, the Worker's screens list) are the engine's
//   generic screen host now; what stays is the row the host reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { FIND_ACCOUNT, LIST_CONNECTIONS, businessFacts, moneyServices, moneyWords, monthStart, readBusiness, readBusinessForScreen, workshopRows } from '../do-work/business-screen.mjs';
import { listConnections } from '../../connections/do-work/list-connections.mjs';
import { findTheAccountOfAService } from '../../connections/do-work/find-the-account-of-a-service.mjs';

const rows = workshopRows();
const MONEY_READ = 'tool:stripe-events-read_money_since';

// A Stripe balance-transaction list as Stripe answers it (docs.stripe.com/api/balance_transactions/list).
const txn = (reporting_category, amount, fee, currency = 'usd') => ({ object: 'balance_transaction', amount, fee, net: amount - fee, currency, reporting_category, type: reporting_category });
const MONTH = [
  txn('charge', 10000, 320), txn('charge', 5050, 176), txn('refund', -2000, 0), txn('payout', -8000, 0),
  txn('charge', 3000, 120, 'eur'),
];

// One account whose Stripe connection (if any) answers `answer()` as the money read's run answers: its connections
// and its tool runner. `runs` keeps each run asked for. A run that failed (Stripe refused, the engine held no key)
// throws, as a nested run's refusal does.
function account({ connected, answer }) {
  const runs = [];
  return {
    runs,
    connections: connected ? [{ connection_id: 'conn-stripe', vendor: 'stripe', service: 'Stripe', status: 'connected' }] : [],
    run: async (toolId, input) => {
      runs.push({ toolId, input });
      const [status, reply] = answer();
      if (status < 200 || status >= 300) throw new Error(`The tool answered ${status}.`);
      return reply;
    },
  };
}

// What Business's read answers for one account: its facts (the words each figure is shown in). The screen that drew them,
// tool:business in the show-my-screens catalogue, was retired in e7c1b48831 (Nov 20 2026) with its layout; the read stays.
const factsOf = someone => readBusiness({ rows, connections: someone.connections, run: someone.run });

const since = monthStart(new Date());
const sinceWords = new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' }).format(since);

test('Stripe can be read for money: the read is one tool row on the Stripe connection', () => {
  const services = moneyServices(rows, [{ vendor: 'stripe', connection_id: 'service_connection:stripe:shop' }, { vendor: 'notion', connection_id: 'service_connection:notion' }]);
  assert.deepEqual(services.map(service => [service.read.tool_id, service.label, service.connected, service.accounts]), [[MONEY_READ, 'Stripe', true, ['service_connection:stripe:shop']]]);
  assert.equal(moneyServices(rows, [])[0].connected, false);
  assert.equal(moneyServices(rows, null)[0].connected, null, 'connections that cannot be read leave each service unknown');
});

test('a customer with nothing connected is sent to Connections, and no money is read', async () => {
  const someone = account({ connected: false, answer: () => [500, {}] });
  const facts = await factsOf(someone);
  assert.equal(facts.operator, null, 'a customer sees no operator parts');
  assert.deepEqual(facts.service_names, ['Stripe']);
  assert.deepEqual(facts.connected, [], 'Stripe is not connected');
  assert.deepEqual(someone.runs.length, 0);
});

test('a customer\'s own Stripe money this month is summed per currency, and a read cut short says so', async () => {
  const someone = account({ connected: true, answer: () => [200, { object: 'list', has_more: true, data: MONTH }] });
  const facts = await factsOf(someone);
  // The read names the Stripe connection it reads with (as the tests below of each connected service's handle show).
  assert.deepEqual(someone.runs, [{ toolId: MONEY_READ, input: { since: since.getTime() / 1000, connection: { connection_id: 'conn-stripe' } } }]);
  // The request the engine sends for that run: read from the 1st of this month, UTC, at most 100 entries.
  const read = rows.tools.find(row => row.id === MONEY_READ);
  const asked = new URL(read.invoke.url.replace('{since}', String(since.getTime() / 1000)));
  assert.equal(asked.pathname, '/v1/balance_transactions');
  assert.equal(asked.searchParams.get('created[gte]'), String(since.getTime() / 1000), 'read from the 1st of this month, UTC');
  assert.equal(asked.searchParams.get('limit'), '100');
  assert.equal(facts.since_words, sinceWords);
  const [stripe] = facts.connected;
  assert.deepEqual([stripe.label, stripe.state, stripe.payments], ['Stripe', 'read', 3]);
  assert.deepEqual(stripe.currencies.map(row => [row.code, row.money_in, row.fees, row.refunded, row.net]), [
    ['USD', '$150.50', '$4.96', '$20', '$125.54'],
    ['EUR', '€30', '€1.20', null, '€28.80'],
  ], 'a payout moves money already taken in and is not counted');
  assert.deepEqual([stripe.more, stripe.at_most], [true, 100], 'the figures count the latest 100 entries; there were more this month');
});

test('a read that fails says the money could not be read, with no number', async () => {
  for (const someone of [account({ connected: true, answer: () => [401, { error: { message: 'Invalid API Key' } }] }),
    account({ connected: true, answer: () => [200, {}] }),
    { ...account({ connected: true, answer: () => [200, {}] }), run: async () => { throw new Error('the account\'s tool runner refused'); } }]) {
    assert.deepEqual((await factsOf(someone)).connected, [{ label: 'Stripe', state: 'unread' }], 'the money could not be read, with no number');
  }
});

test('a month with no payments says so', async () => {
  const facts = await factsOf(account({ connected: true, answer: () => [200, { data: [], has_more: false }] }));
  assert.deepEqual(facts.connected, [{ label: 'Stripe', state: 'none' }]);
  assert.equal(facts.since_words, sinceWords);
});

test('the operator sees their own money and still sees Trillion\'s paid plans and use', async () => {
  const facts = await readBusiness({ rows, ...account({ connected: true, answer: () => [200, { has_more: false, data: [txn('charge', 10000, 320)] }] }) });
  // What old operatorBusiness gathered from the old test's pool ({ days: [{ calls: 7, refused: 1 }, { calls: 5, refused: 0 }],
  // apps: [{ app: 'Claude', calls: 12 }] }), an empty payment config and no price tests.
  assert.equal(facts.operator, null, 'the operator\'s part is not read: it has no owner here');
  const operator = { payment_service: { label: 'Stripe', connected: true }, payments: null, usage: { calls_7d: 12, refused_7d: 1, apps: [{ app: 'Claude', calls: 12 }] }, price_tests: [] };
  const raw = { since: since.toISOString(), services: [{ label: 'Stripe', connected: true, money: { currencies: [{ currency: 'usd', money_in: 10000, fees: 320, refunded: 0, net: 9680 }], payments: 1, more: false, at_most: 100 } }], operator };
  const shown = businessFacts(raw);
  assert.equal(shown.since_words, sinceWords);
  assert.deepEqual(shown.connected[0].currencies.map(row => [row.money_in, row.fees, row.net]), [['$100', '$3.20', '$96.80']]);
  assert.equal(shown.connected[0].payments, 1);
  assert.deepEqual(shown.operator.service, { label: 'Stripe', connected: true }, 'the paid plans part');
  assert.deepEqual(shown.operator.usage, { calls_7d: 12, refused_7d: 1, apps: [{ key: 'Claude', name: 'Claude', calls: 12 }] }, '12 answers from AIs in the last 7 days');
});

test('amounts are written in each currency\'s own smallest unit', () => {
  assert.equal(moneyWords(123456, 'usd'), '$1,234.56');
  assert.equal(moneyWords(5000, 'jpy'), '¥5,000');
  assert.equal(moneyWords(-400, 'usd'), '-$4');
});

test('the operator sees each price test: every price, who saw it and paid, money per person shown, and can end it on one', () => {
  const operator = { payment_service: { label: 'Stripe', connected: true }, payments: null, usage: { calls_7d: 0, refused_7d: 0, apps: [] },
    price_tests: [{ id: 'experiment:plan', label: 'Plan price', state: 'running', optimizing_for: 'Money per person shown.', leading: 'offer:b',
      arms: [{ arm: 'offer:a', label: '$100 a spot', shown: 3, paid: 0, money_cents: 0, money_per_shown_cents: 0, open: true },
        { arm: 'offer:b', label: '$150 a spot', shown: 2, paid: 1, money_cents: 15000, money_per_shown_cents: 7500, open: false }] }] };
  const facts = given => businessFacts(given);
  const [test] = facts({ since: new Date().toISOString(), services: [], operator }).operator.price_tests;
  assert.equal(test.label, 'Plan price');
  assert.deepEqual(test.arms.map(arm => [arm.arm, arm.shown, arm.paid, arm.money, arm.per_shown, arm.waiting_for_link, arm.mark]), [
    ['offer:a', 3, 0, '$0', '$0', false, null],
    ['offer:b', 2, 1, '$150', '$75', true, 'leading'],
  ], '2 people shown, 1 paid, $150 in, $75 per person shown, waiting for its payment link, leading');
  assert.ok(test.arms.every(arm => arm.test_id === 'experiment:plan' && arm.running), 'each price can be ended while the test runs');
  const unread = facts({ since: new Date().toISOString(), services: [], operator: { ...operator, price_tests: null } });
  assert.equal(unread.operator.price_tests, null, 'the price tests could not be read');
});

// The screen's own read, as the engine runs it: the connections list and each money read are nested runs through the run's host actions.
function runAnswering(answer) {
  const runs = [];
  return { runs, host: { run: async (tool, input, options) => { runs.push({ tool, input, options }); return answer(tool, input); } } };
}

// The person's connections as tool:list-connections answers them (tools/connections), or a refusal.
const LISTED = { connections: [{ connection_id: 'service_connection:stripe', service: 'Stripe', vendor: 'stripe', status: 'connected', can_send: true, grant_scopes_known: false }] };
const listing = (listed, money) => (tool, input) => (tool === LIST_CONNECTIONS ? (listed instanceof Error ? (() => { throw listed; })() : listed) : money(tool, input));

// The two lists the caller's AI hands in: the person's connection records and the vault's held connection names.
const HELD = [{ connection_id: 'service_connection:stripe', fields: ['secret_key'] }];
const LISTS = { connection_records: [], held_connections: HELD };

test('the screen\'s read hands both lists to tool:list-connections, which answers them, and reads the money with the person\'s own connection', async () => {
  // tool:list-connections itself (tools/connections) answers the nested run, so a call it would refuse fails here.
  const { runs, host } = runAnswering((tool, input) => (tool === LIST_CONNECTIONS ? listConnections(input) : { object: 'list', has_more: false, data: MONTH }));
  const facts = await readBusinessForScreen({ now: '2026-10-15T12:00:00.000Z', ...LISTS }, host);
  const october = Date.UTC(2026, 9, 1) / 1000;
  assert.deepEqual(runs, [
    { tool: LIST_CONNECTIONS, input: LISTS, options: { key: `${LIST_CONNECTIONS}:${JSON.stringify(LISTS)}` } },
    { tool: MONEY_READ, input: { since: october, connection: { connection_id: 'service_connection:stripe' } }, options: { key: `${MONEY_READ}:${JSON.stringify({ since: october, connection: { connection_id: 'service_connection:stripe' } })}` } },
  ]);
  const listed = await listConnections(runs[0].input);
  assert.deepEqual(listed.connections.map(row => row.vendor), ['stripe'], 'the held Stripe connection is listed, not refused');
  assert.equal(facts.since_words, 'October 1');
  assert.deepEqual(facts.service_names, ['Stripe']);
  assert.equal(facts.operator, null);
  assert.deepEqual(facts.connected[0].currencies.map(row => [row.money_in, row.fees, row.refunded, row.net]),
    [['$150.50', '$4.96', '$20', '$125.54'], ['€30', '€1.20', null, '€28.80']]);
  assert.equal(facts.connected[0].payments, 3);
});

test('Stripe not in the person\'s connections is drawn not connected, live, and its money is not read', async () => {
  const { runs, host } = runAnswering(listing({ connections: [{ connection_id: 'service_connection:notion', service: 'Notion', vendor: 'notion', can_send: false, grant_scopes_known: false }] }, () => assert.fail('no money read')));
  const shown = await readBusinessForScreen({ now: '2026-10-15T12:00:00.000Z', ...LISTS }, host);
  assert.deepEqual([shown.service_names, shown.connected], [['Stripe'], []], 'Stripe is not connected');
  assert.deepEqual(runs.map(run => run.tool), [LIST_CONNECTIONS]);
  // A Stripe connection whose values were removed is still the person's connection (old list kept it), so it is read.
  const kept = runAnswering(listing({ connections: [{ ...LISTED.connections[0], status: 'disconnected', can_send: false }] }, () => ({ object: 'list', has_more: false, data: [] })));
  await readBusinessForScreen({ now: '2026-10-15T12:00:00.000Z', ...LISTS }, kept.host);
  assert.deepEqual(kept.runs.map(run => run.tool), [LIST_CONNECTIONS, MONEY_READ]);
});

test('with no list of connections, a money read that fails is drawn as a failed read, never as connected or not', async () => {
  // The list cannot be read (the run is refused), and the engine refuses a run whose key it does not hold
  // (tools_tool_credential_unavailable), as any other refusal.
  const { host } = runAnswering(() => { throw Object.assign(new Error('The run refused the call.'), { code: 'tools_tool_credential_unavailable' }); });
  const shown = await readBusinessForScreen({ now: '2026-10-15T12:00:00.000Z' }, host);
  assert.deepEqual([shown.since_words, shown.connected], ['October 1', [{ label: 'Stripe', state: 'unread' }]]);
  await assert.rejects(readBusinessForScreen({ now: 'not a time' }, host), /now must be an ISO time/);
  await assert.rejects(readBusinessForScreen({ held_connections: 'stripe' }, host), /held_connections is a list/);
});

test('a list left out is never taken as no connections: the listing is not run, and each service\'s money is read with the service named and no account', async () => {
  for (const given of [{ connection_records: [] }, {}]) {
    const { runs, host } = runAnswering(listing(new Error('no listing without both lists'), () => ({ object: 'list', has_more: false, data: MONTH })));
    const shown = await readBusinessForScreen({ now: '2026-10-15T12:00:00.000Z', ...given }, host);
    assert.deepEqual(runs.map(run => [run.tool, run.input.connection]), [[MONEY_READ, { connection_id: 'service_connection:stripe' }]], JSON.stringify(given));
    assert.deepEqual(shown.connected.map(service => [service.label, service.state]), [['Stripe', 'read']], 'never taken as not connected');
  }
});

test('with held connections but no records, the account is asked of tool:find-the-account-of-a-service and the money read with it', async () => {
  const shop = 'service_connection:stripe:shop';
  for (const [held, read, title] of [
    [[{ connection_id: shop, fields: ['secret_key'] }], shop, undefined],
    [[{ connection_id: 'service_connection:stripe:a', fields: [] }, { connection_id: 'service_connection:stripe:b', fields: [] }], null, /more than one/],
    [[], null, 'unread'],
  ]) {
    const { runs, host } = runAnswering((tool, input) => (tool === FIND_ACCOUNT ? findTheAccountOfAService(input) : { object: 'list', has_more: false, data: MONTH }));
    const reading = readBusinessForScreen({ now: '2026-10-15T12:00:00.000Z', held_connections: held }, host);
    if (title instanceof RegExp) { await assert.rejects(reading, title); continue; }
    const facts = await reading;
    assert.deepEqual(runs[0], { tool: FIND_ACCOUNT, input: { service: 'service_connection:stripe', held_connections: held }, options: { key: `${FIND_ACCOUNT}:${JSON.stringify({ service: 'service_connection:stripe', held_connections: held })}` } });
    assert.deepEqual(runs.slice(1).map(run => run.input.connection), read ? [{ connection_id: read }] : [], JSON.stringify(held));
    if (title) assert.equal(facts.connected[0].state, title);
  }
});

test('the read row runs only the connections list, the money read and the account finder, holds no records right, and packs every file it imports', () => {
  const read = rows.tools.find(row => row.id === 'tool:read-business');
  assert.deepEqual(read.invoke.records, { fd: 3, runs: [LIST_CONNECTIONS, MONEY_READ, FIND_ACCOUNT] });
  assert.equal(read.invoke.may_reach, undefined, 'the money is read by the nested run, which alone reaches Stripe');
  for (const { package: folder, paths } of read.invoke.files.package_files.filter(files => files.package)) {
    for (const path of paths) assert.ok(existsSync(new URL(`../../${folder}/${path}`, import.meta.url)), `${folder}/${path}`);
  }
  const money = rows.tools.find(row => row.id === MONEY_READ);
  assert.equal(money.invoke.kind, 'http');
  assert.equal(money.invoke.connection_id, undefined, 'no bare connection: the input names which Stripe account');
  assert.deepEqual(money.invoke.connection, { vendor: 'stripe', from_input: 'connection' });
  assert.deepEqual(money.invoke.credential_injections.map(item => item.field_id), ['secret_key']);
  assert.deepEqual(money.invoke.may_reach, ['api.stripe.com']);
  assert.deepEqual(Object.keys(money.input_schema.properties), ['since', 'connection']);
});
