// tools/trading/read-data/show-my-trading-center.mjs
//
// The container tool `tool:show-my-trading-center` (its descriptor is the row in what-this-tool-does-and-how-to-run-it.json,
// its screen the parts offer in part.json): one read of the newest cycle each trading agent kept in the pursuit's own
// database (trading_agent_cycles, trading-center.sql beside this file), answered as the Trading Center draws it: one row per
// agent (the account board's headline and figures, read by account-board.ts, and why it held, read by permission-lease's
// hold-reason.ts), one row per signal the agent weighed, and one row per holding.
//
// The connection string is a held value the engine hands this one process on descriptor 3 (the row's invoke.key); it is
// never in the request, argv, a file or the environment, and no answer or error holds it. The statement is fixed text and
// takes no input from the request. The database is reached through the run's proxy (through-the-run-proxy.mjs).
import { readFileSync } from 'node:fs';
import { throughProxy } from '../../run-sql-in-my-database/do-work/through-the-run-proxy.mjs';
import { accountBoardOf, formatPct, formatUsd, humanLabelForSymbol } from './account-board.ts';
import { holdReasonSentence } from '../../permission-lease/read-data/hold-reason.ts';

const CONNECTION_DESCRIPTOR = 3;
const STATEMENT_TIMEOUT_MS = 10000;
const AGENT_LIMIT = 50;

// The newest cycle of each agent: one row per agent, the agent heard from last first.
export const TRADING_CENTER_SQL = `SELECT agent, at, cycle FROM (SELECT DISTINCT ON (agent) agent, at, cycle FROM trading_agent_cycles ORDER BY agent, at DESC) newest ORDER BY at DESC LIMIT ${AGENT_LIMIT}`;

const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** A value's own fields when it is a plain object, else none: a cycle and a holding are open objects the agent keeps.
 *  @param {unknown} value @returns {Record<string, any>} */
const fieldsOf = value => (plain(value) ? /** @type {Record<string, any>} */ (value) : {});
const number = value => (typeof value === 'number' && Number.isFinite(value) ? value
  : typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : null);
const whole = value => (number(value) === null ? '—' : String(Math.trunc(number(value))));
const VARIANT_OF_TONE = { up: 'success', down: 'error', neutral: 'neutral' };

/** When a cycle was kept, in UTC with its zone named. */
function keptAt(at) {
  const when = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(when.getTime())) return '';
  return `${when.toLocaleString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} UTC`;
}

/** One kept cycle as the screen's rows: the agent's own row, the signals it weighed and what it holds. */
export function centerRowsOf({ agent, at, cycle }) {
  const board = accountBoardOf({ cycle });
  const own = fieldsOf(board.account);
  const facts = fieldsOf(cycle);
  const threshold = number(facts.momentum_threshold_pct);
  const signals = (Array.isArray(facts.signals) ? facts.signals : []).filter(plain).map(signal => ({
    agent,
    symbol: humanLabelForSymbol(String(signal.symbol ?? '')),
    momentum: formatPct(number(signal.momentum_pct), { decimals: 2 }),
    signal: signal.buy === true ? 'Buy' : 'Hold',
    signal_variant: signal.buy === true ? 'success' : 'neutral',
  }));
  const positions = board.positions.map(position => {
    const holding = fieldsOf(position.payload);
    return {
      agent,
      holding: String(holding.label ?? holding.symbol ?? position.id),
      quantity: whole(holding.qty),
      value: formatUsd(number(holding.market_value)),
    };
  });
  return {
    agent: {
      agent,
      kept_at: keptAt(at),
      value: board.headline.value ?? '—',
      change: [board.headline.deltaValue, board.headline.deltaPct && `(${board.headline.deltaPct})`].filter(Boolean).join(' ') || '—',
      change_variant: VARIANT_OF_TONE[board.headline.deltaTone] ?? 'neutral',
      goal: board.headline.goalLabel ?? 'No daily goal set',
      buying_power: formatUsd(number(own.buying_power)),
      positions: whole(own.positions_count ?? board.positions.length),
      open_orders: whole(own.open_orders),
      placed: whole(own.orders_placed),
      momentum_gate: threshold === null ? '—' : `${threshold}%`,
      held_because: holdReasonSentence(typeof facts.hold_reason === 'string' ? facts.hold_reason : null, threshold) ?? 'It traded this cycle.',
    },
    signals,
    positions,
  };
}

/** The rows read, as the screen draws them, with their counts (a list with no rows draws its empty line). */
export function tradingCenterOf(rows) {
  const read = rows.map(centerRowsOf);
  const agents = read.map(one => one.agent);
  const signals = read.flatMap(one => one.signals);
  const positions = read.flatMap(one => one.positions);
  return { agents, signals, positions, agent_count: agents.length, signal_count: signals.length, position_count: positions.length };
}

const held = () => {
  try { return readFileSync(CONNECTION_DESCRIPTOR, 'utf8').trim(); } catch { return ''; }
};

async function connectTo(connection, proxy) {
  // pg loads here, not at import, so the function's checks run where pg is not installed (the tests).
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: connection, ...(proxy ? { stream: throughProxy(proxy) } : {}), statement_timeout: STATEMENT_TIMEOUT_MS });
  await client.connect();
  return client;
}

/** The one statement, answered as the Trading Center. No connection is opened when none is held. */
export async function showMyTradingCenter({ connection = held(), proxy = process.env.HTTPS_PROXY ?? '', connect = connectTo } = {}) {
  if (!connection) throw new Error('The trading database connection is not held for this run.');
  const client = await connect(connection, proxy);
  try {
    return tradingCenterOf((await client.query({ text: TRADING_CENTER_SQL })).rows);
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && startedAsThisProgram()) {
  showMyTradingCenter()
    .then(answer => process.stdout.write(JSON.stringify(answer)))
    .catch(error => { process.stderr.write(`show-my-trading-center: ${error.message}\n`); process.exitCode = 1; });
}

// Whether node was started with this file, compared by real path: a run through a linked folder (the Workshop place is a link to
// its tree) is this program too.
function startedAsThisProgram() {
  const fs = process.getBuiltinModule('node:fs');
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)); } catch { return false; }
}
