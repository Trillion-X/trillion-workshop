// The Trading Center read: the newest cycle of each agent from the pursuit's own table, drawn as the parts screen binds it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { showMyTradingCenter, tradingCenterOf, TRADING_CENTER_SQL } from '../read-data/show-my-trading-center.mjs';

const here = import.meta.dirname;
const tableSql = readFileSync(resolve(here, '../read-data/trading-center.sql'), 'utf8');
const offer = JSON.parse(readFileSync(resolve(here, '../part.json'), 'utf8')).offers.find(one => one.id === 'tool:show-my-trading-center');

const cycle = (equity, extra = {}) => ({ equity, last_equity: 99000, daily_pl_pct: 1.01, target_pct: 5, buying_power: 200000, open_orders: 1,
  orders_placed: 0, momentum_threshold_pct: 2, hold_reason: 'no-signal-above-threshold',
  positions: [{ symbol: 'AAPL260116C00150000', qty: 2, market_value: 1200 }],
  signals: [{ symbol: 'AAPL', momentum_pct: 1.2, buy: false }, { symbol: 'NVDA', momentum_pct: 2.4, buy: true }], ...extra });

async function tableWith(rows) {
  const db = new PGlite();
  await db.exec(tableSql);
  await db.exec(tableSql); // applies again without change
  for (const [agent, at, value] of rows) await db.query('INSERT INTO trading_agent_cycles (agent, at, cycle) VALUES ($1, $2, $3::jsonb)', [agent, at, JSON.stringify(value)]);
  return db;
}

test('reads only the newest cycle of each agent, the agent heard from last first', async () => {
  const db = await tableWith([
    ['momentum', '2026-12-09T15:00:00Z', cycle(90000)],
    ['momentum', '2026-12-09T15:30:00Z', cycle(100000)],
    ['options', '2026-12-09T14:00:00Z', cycle(5000, { hold_reason: null, signals: [], positions: [] })],
  ]);
  const answer = tradingCenterOf((await db.query(TRADING_CENTER_SQL)).rows);
  assert.deepEqual(answer.agents.map(one => [one.agent, one.value]), [['momentum', '$100,000.00'], ['options', '$5,000.00']]);
  assert.equal(answer.agents[0].kept_at, 'Dec 9, 3:30 PM UTC');
  assert.equal(answer.agents[0].change, '+$1,000.00 (+1.01%)');
  assert.equal(answer.agents[0].change_variant, 'success');
  assert.equal(answer.agents[0].momentum_gate, '2%');
  assert.equal(answer.agents[0].held_because, 'No symbol cleared the 2% momentum gate, so the agent held.');
  assert.equal(answer.agents[1].held_because, 'It traded this cycle.');
  assert.deepEqual(answer.signals.map(one => [one.symbol, one.momentum, one.signal, one.signal_variant]), [['AAPL', '+1.20%', 'Hold', 'neutral'], ['NVDA', '+2.40%', 'Buy', 'success']]);
  assert.deepEqual(answer.positions.map(one => [one.holding, one.quantity, one.value]), [["AAPL $150 Call · Jan 16 '26", '2', '$1,200.00']]);
  assert.deepEqual([answer.agent_count, answer.signal_count, answer.position_count], [2, 2, 1]);
});

test('an empty table answers empty lists and zero counts, which the screen draws as its empty lines', async () => {
  const db = await tableWith([]);
  assert.deepEqual(tradingCenterOf((await db.query(TRADING_CENTER_SQL)).rows),
    { agents: [], signals: [], positions: [], agent_count: 0, signal_count: 0, position_count: 0 });
});

test('a figure the cycle does not hold reads as a dash, never as a made-up number', () => {
  const [one] = tradingCenterOf([{ agent: 'bare', at: '2026-12-09T15:30:00Z', cycle: { cycle_id: 'c1' } }]).agents;
  assert.equal(one.value, '—');
  assert.equal(one.buying_power, '—');
  assert.equal(one.open_orders, '—');
  assert.equal(one.momentum_gate, '—');
});

test('runs the one fixed statement and refuses a run with no held connection before opening one', async () => {
  const sent = [];
  const client = { query: async q => { sent.push(q.text); return { rows: [] }; }, end: async () => {} };
  await showMyTradingCenter({ connection: 'postgres://held', proxy: '', connect: async () => client });
  assert.deepEqual(sent, [TRADING_CENTER_SQL]);
  let opened = false;
  await assert.rejects(showMyTradingCenter({ connection: '', proxy: '', connect: async () => { opened = true; } }), /not held/);
  assert.equal(opened, false);
});

test('every value the screen binds is a field the answer holds, and every read names a key of the answer', async () => {
  const answer = tradingCenterOf([{ agent: 'momentum', at: '2026-12-09T15:30:00Z', cycle: cycle(100000) }]);
  const { elements, reads } = offer.screen.spec;
  const listOf = Object.fromEntries(Object.entries(elements).filter(([, element]) => element.repeat).map(([key, element]) => [key, element.repeat.statePath.slice(1)]));
  const parentOf = Object.fromEntries(Object.entries(elements).flatMap(([key, element]) => (element.children ?? []).map(child => [child, key])));
  const repeatOf = key => (listOf[key] ?? (parentOf[key] ? repeatOf(parentOf[key]) : null));
  for (const [key, element] of Object.entries(elements)) {
    for (const value of Object.values(element.props)) {
      if (!value || typeof value !== 'object' || !('$item' in value)) continue;
      const list = repeatOf(key);
      assert.ok(list, `${key} binds $item outside a repeat`);
      assert.ok(Object.hasOwn(answer[list][0], value.$item), `${key} binds ${value.$item}, which ${list} rows do not hold`);
    }
  }
  for (const read of Object.values(reads)) assert.ok(Object.hasOwn(answer, read.pick.slice(1)), `${read.pick} is not in the answer`);
  assert.deepEqual(offer.screen.surface.surface_input, { credential_name: 'trading_for_who_runs_it-connection' });
});
