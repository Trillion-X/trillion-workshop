// The contained worker must prove a current canonical hold; a remembered nonce
// or matching row alone cannot authorize another SSH command. No real DB, secret,
// network connection or deployment is used here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { holdComputerRow, LOCK_CLASS, OWN_LOGIN, KEEP_OPEN } from '../do-work/hold-a-computer-row.mjs';
import { computerIdentity, HOLD_PROOF_MS, HOLD_PROOF_SQL, SNAPSHOT_PROOF_SQL, verifyHold, verifySnapshot } from '../do-work/contained-hold-proof.mjs';

const clock = Date.parse('2026-12-05T23:30:00.000Z');
const nonce = 'a7'.repeat(32);
const computer = {
  _what: 'A made-up deployment target.',
  name: 'example-machine',
  address: '198.51.100.24',
  os: 'linux',
  arch: 'x86_64',
  runs: { units: [{ unit: 'example.service', source: { commit: 'f'.repeat(40) } }], nested: { second: 2, first: 1 } },
};
const input = () => ({
  computer: computer.name,
  holder_nonce: nonce,
  row_identity: computerIdentity(computer),
  credential_name: 'example-management-connection',
  deadline_ms: clock + 1000,
});
const marker = holder => `select '${('apply-a-computer-row holds ' + JSON.stringify(holder)).replaceAll("'", "''")}' as holding`;
const sqlRow = (value = computer, extra = {}) => ({
  name: value.name, address: value.address, os: value.os, arch: value.arch,
  libc: value.libc ?? null, what_this_is: value._what, runs: JSON.stringify(value.runs),
  holder_pid: 901, holder_query: marker({ by: "Example's coordinator", pid: 42, host: 'example', holder_nonce: nonce }),
  ...extra,
});
const valid = value => ({ rows: [sqlRow(value)] });
const proof = (asked = input(), answer = valid()) => verifyHold(asked, { query: async () => answer, now: () => clock });
const refusal = code => error => error?.code === code && error.safeMessage === error.message && error.cause === undefined;

const snapshotInput = () => ({ operation: 'snapshot', computer: computer.name, row_identity: computerIdentity(computer),
  site_identity: makeHashCodeHexFromJson(null), credential_name: 'example-management-connection', deadline_ms: clock + 1000 });

test('read-only snapshot proof reads the canonical row and exact site without manufacturing an exclusive hold', async () => {
  const result = await verifySnapshot(snapshotInput(), { now: () => clock, query: async (sql, params) => {
    assert.equal(sql, SNAPSHOT_PROOF_SQL); assert.deepEqual(params, [computer.name]);
    assert.match(sql, /from public\.computer c where c\.name = \$1/);
    assert.doesNotMatch(sql, /pg_locks|insert|update|delete|advisory_lock/i);
    return { rows: [sqlRow(computer, { holder_pid: null, holder_query: null })] };
  } });
  assert.deepEqual(result, { read_only: true, row_matches: true, checked_at: new Date(clock).toISOString() });
  assert.equal(Object.hasOwn(result, 'held'), false);
});

test('caller-consistent forged or stale snapshots and changed site settings do not pass canonical inspection proof', async () => {
  const forged = structuredClone(computer); forged.runs.units[0].files = [{ path: '/etc/shadow', text: 'caller guess' }];
  await assert.rejects(verifySnapshot({ ...snapshotInput(), row_identity: computerIdentity(forged) }, { now: () => clock, query: async () => valid() }), /could not be verified/);
  await assert.rejects(verifySnapshot(snapshotInput(), { now: () => clock, query: async () => valid(forged) }), /could not be verified/);
  await assert.rejects(verifySnapshot(snapshotInput(), { now: () => clock, query: async () => ({ rows: [sqlRow(computer, { site: 'changed' })] }) }), /could not be verified/);
  for (const change of [{ holder_nonce: nonce }, { sql: 'select anything' }, { operation: 'hold' }, { site_identity: undefined }]) {
    let calls = 0;
    await assert.rejects(verifySnapshot({ ...snapshotInput(), ...change }, { now: () => clock, query: async () => { calls++; return valid(); } }), /unsupported input/);
    assert.equal(calls, 0);
  }
  await assert.rejects(verifyHold(snapshotInput(), { now: () => clock, query: async () => valid() }), /unsupported input/);
});

test('snapshot proof rejects ambiguous rows, expired observations and database failures without exposing data', async () => {
  for (const rows of [[], [sqlRow(), sqlRow()]]) await assert.rejects(verifySnapshot(snapshotInput(), { now: () => clock, query: async () => ({ rows }) }), /could not be verified/);
  await assert.rejects(verifySnapshot({ ...snapshotInput(), deadline_ms: clock }, { now: () => clock, query: () => assert.fail('expired input queried') }), /deadline/);
  let current = clock;
  await assert.rejects(verifySnapshot(snapshotInput(), { now: () => current, query: async () => { current += 1000; return valid(); } }), /deadline/);
  await assert.rejects(verifySnapshot(snapshotInput(), { now: () => clock, query: async () => { throw new Error('private diagnostic'); } }), error => !error.message.includes('private') && error.cause === undefined);
});

test('the query observes an exclusive current-database canonical lock held by another backend and binds only values', async () => {
  let calls = 0;
  const result = await verifyHold(input(), {
    now: () => clock,
    query: async (sql, params) => {
      calls += 1;
      assert.equal(sql, HOLD_PROOF_SQL);
      assert.deepEqual(params, [LOCK_CLASS, computer.name]);
      assert.match(sql, /l\.locktype = 'advisory' and l\.granted and l\.mode = 'ExclusiveLock' and l\.objsubid = 2/);
      assert.match(sql, /l\.pid <> pg_catalog\.pg_backend_pid\(\)/);
      assert.match(sql, /a\.datname = pg_catalog\.current_database\(\) and l\.database = a\.datid/);
      assert.match(sql, /hashtext\(\$1\)/);
      assert.match(sql, /hashtext\(\$2\)/);
      assert.match(sql, /\(select value::text from public\.setting where name = 'site'\) as site/);
      assert.match(sql, /from public\.computer c left join held on true where c\.name = \$2/);
      assert.doesNotMatch(sql, /\b(?:insert|update|delete|pg_try_advisory_lock|pg_advisory_unlock|pg_terminate_backend)\b/i);
      assert.ok(!sql.includes(nonce) && !sql.includes(computer.name));
      return valid();
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, { held: true, row_matches: true, checked_at: '2026-12-05T23:30:00.000Z' });
  assert.ok(!JSON.stringify(result).includes(nonce));
});

test('the unchanged canonical hold produces the marker and releasing it invalidates the next proof', async () => {
  // The model keeps only what the real hold owner writes. The observer cannot
  // create a lock or a marker by choosing its own input nonce.
  const sessions = new Map(), locks = new Map();
  let next = 10;
  const connect = async () => {
    const pid = next++;
    const session = { pid, marked: '' };
    sessions.set(pid, session);
    const client = new EventEmitter();
    client.escapeLiteral = value => "'" + value.replaceAll("'", "''") + "'";
    client.query = async (sql, params = []) => {
      const key = params.join('|');
      if (sql === OWN_LOGIN || sql === KEEP_OPEN) return { rows: [] };
      if (sql.startsWith('select pg_try_advisory_lock')) {
        if (!locks.has(key)) locks.set(key, pid);
        return { rows: [{ got: locks.get(key) === pid, pid }] };
      }
      if (sql.startsWith('select pg_advisory_unlock')) {
        if (locks.get(key) === pid) locks.delete(key);
        return { rows: [{ released: true }] };
      }
      if (sql.startsWith('select a.pid')) {
        const holder = locks.get(key);
        return { rows: holder === pid ? [{ pid, query: session.marked }] : [] };
      }
      session.marked = sql;
      return { rows: [{ holding: sql }] };
    };
    client.end = async () => {
      for (const [key, holder] of locks) if (holder === pid) locks.delete(key);
      sessions.delete(pid);
    };
    return client;
  };
  const query = async (sql, params) => {
    assert.equal(sql, HOLD_PROOF_SQL);
    const held = sessions.get(locks.get(params.join('|')));
    return { rows: [sqlRow(computer, { holder_pid: held?.pid ?? null, holder_query: held?.marked ?? null })] };
  };
  const timers = { setInterval: () => ({ unref() {} }), clearInterval() {} };
  const hold = await holdComputerRow(computer.name, {
    connect, timers, now: () => clock, holder: { by: 'Example coordinator', pid: 5, host: 'example', holder_nonce: nonce },
  });
  try {
    await hold.beginEffects();
    assert.equal((await verifyHold(input(), { query, now: () => clock })).held, true);
    await assert.rejects(verifyHold({ ...input(), holder_nonce: 'b8'.repeat(32) }, { query, now: () => clock }),
      refusal('computer_row_hold_not_verified'));
  } finally {
    await hold.release();
  }
  await assert.rejects(verifyHold(input(), { query, now: () => clock }), refusal('computer_row_hold_not_verified'));
});

test('a matching nonce without an actual holder, an ambiguous holder, or a hidden marker fails closed', async () => {
  for (const answer of [
    { rows: [] },
    { rows: [sqlRow(), sqlRow(computer, { holder_pid: 902 })] },
    { rows: [sqlRow(computer, { holder_pid: null, holder_query: null })] },
    { rows: [sqlRow(computer, { holder_pid: 0 })] },
    { rows: [sqlRow(computer, { holder_pid: '901' })] },
    { rows: [sqlRow(computer, { holder_query: '<insufficient privilege>' })] },
    { rows: [sqlRow(computer, { holder_query: 'select 1' })] },
    { rows: [sqlRow(computer, { holder_query: marker({ holder_nonce: 'b8'.repeat(32) }) })] },
    { rows: [sqlRow(computer, { holder_query: marker({ holder_nonce: [nonce] }) })] },
    { rows: [sqlRow(computer, { holder_query: "select 'apply-a-computer-row holds {bad JSON}' as holding" })] },
  ]) await assert.rejects(proof(input(), answer), refusal('computer_row_hold_not_verified'));
});

test('every canonical computer field, including nested runs, is part of the proof identity', async () => {
  const changed = [
    { ...computer, _what: 'Changed description.' },
    { ...computer, address: '198.51.100.25' },
    { ...computer, os: 'darwin' },
    { ...computer, arch: 'aarch64' },
    { ...computer, libc: 'musl' },
    { ...computer, runs: { ...computer.runs, units: [{ unit: 'other.service' }] } },
  ];
  for (const row of changed) await assert.rejects(proof(input(), valid(row)), refusal('computer_row_hold_not_verified'));
  await assert.rejects(proof(input(), valid({ ...computer, name: 'another-machine' })), refusal('computer_row_hold_not_verified'));
});

test('the coordinator must switch to the edited row identity after its CAS', async () => {
  const edited = { ...computer, runs: { ...computer.runs, units: [{ unit: 'example.service', source: { commit: 'e'.repeat(40) } }] } };
  await assert.rejects(proof(input(), valid(edited)), refusal('computer_row_hold_not_verified'));
  const result = await proof({ ...input(), row_identity: computerIdentity(edited) }, valid(edited));
  assert.equal(result.row_matches, true);
});

test('row identity follows canonical JSON key ordering and sqlRowStore optional-libc behavior', async () => {
  const reordered = { runs: { nested: { first: 1, second: 2 }, units: computer.runs.units },
    arch: computer.arch, os: computer.os, address: computer.address, name: computer.name, _what: computer._what };
  assert.equal(computerIdentity(reordered), computerIdentity(computer));
  assert.equal((await proof(input(), { rows: [sqlRow(reordered, { libc: '' })] })).row_matches, true);
  const withLibc = { ...computer, libc: 'glibc' };
  assert.equal((await proof({ ...input(), row_identity: computerIdentity(withLibc) }, valid(withLibc))).row_matches, true);
});

test('site proof is optional and, when requested, binds the exact siteSetting string without JSON parsing', async () => {
  const site = 'These are literal owner settings, with a trailing newline.\n';
  const answer = { rows: [sqlRow(computer, { site })] };
  assert.equal((await proof(input(), answer)).held, true);
  const asked = { ...input(), site_identity: makeHashCodeHexFromJson(site) };
  const result = await proof(asked, answer);
  assert.deepEqual(result, { held: true, row_matches: true, checked_at: new Date(clock).toISOString() });
  assert.ok(!JSON.stringify(result).includes(site));
  for (const changed of [null, site.trim(), site + ' ', '{"name":"different site"}']) {
    await assert.rejects(proof(asked, { rows: [sqlRow(computer, { site: changed })] }), refusal('computer_row_hold_not_verified'));
  }
  const jsonText = '{ "name": "example" }';
  await assert.rejects(proof({ ...input(), site_identity: makeHashCodeHexFromJson(jsonText) }, {
    rows: [sqlRow(computer, { site: '{"name":"example"}' })],
  }), refusal('computer_row_hold_not_verified'));
});

test('absent site settings bind null and malformed or excessive supplied site data is refused', async () => {
  const asked = { ...input(), site_identity: makeHashCodeHexFromJson(null) };
  assert.equal((await proof(asked, { rows: [sqlRow(computer, { site: null })] })).held, true);
  assert.equal((await proof(asked, valid())).held, true);
  for (const site of ['', {}, [], 4, 'x'.repeat(4 * 1024 * 1024 + 1)]) {
    await assert.rejects(proof(asked, { rows: [sqlRow(computer, { site })] }), refusal('computer_row_hold_not_verified'));
  }
});

test('invalid or unexpected input is refused before query and cannot select SQL or a credential value', async () => {
  let calls = 0;
  const query = async () => { calls += 1; return valid(); };
  const bad = [
    null, [], { ...input(), sql: 'select anything' }, { ...input(), at: '@another-database' },
    { ...input(), computer: "name'; select 1; --" }, { ...input(), computer: [computer.name] },
    { ...input(), holder_nonce: [nonce] }, { ...input(), holder_nonce: nonce.toUpperCase() },
    { ...input(), holder_nonce: 'a'.repeat(63) }, { ...input(), row_identity: '1f:' + 'A'.repeat(64) },
    { ...input(), site_identity: null }, { ...input(), site_identity: [computerIdentity(computer)] },
    { ...input(), site_identity: '1f:' + 'A'.repeat(64) },
    { ...input(), credential_name: 'postgres://user:secret@example/db' },
    { ...input(), credential_name: ['example-management-connection'] },
    { ...input(), deadline_ms: clock + HOLD_PROOF_MS + 1 },
    { ...input(), deadline_ms: String(clock + 1000) },
  ];
  for (const asked of bad) await assert.rejects(verifyHold(asked, { query, now: () => clock }), refusal('computer_row_hold_input_refused'));
  assert.equal(calls, 0);
  assert.equal((await verifyHold({ ...input(), credential_name: 'management-role:database.v2' }, { query, now: () => clock })).held, true);
});

test('malformed or excessive row data returns only a fixed refusal', async () => {
  for (const extra of [
    { runs: '{malformed' }, { runs: '[]' }, { runs: 'null' },
    { runs: '{' + ' '.repeat(4 * 1024 * 1024) + '}' },
    { address: null }, { os: null }, { arch: 42 }, { what_this_is: {} }, { libc: {} },
  ]) await assert.rejects(proof(input(), { rows: [sqlRow(computer, extra)] }), refusal('computer_row_hold_not_verified'));
});

test('expired input performs no query and a result that arrives after the deadline grants no proof', async () => {
  let calls = 0;
  await assert.rejects(verifyHold({ ...input(), deadline_ms: clock }, {
    now: () => clock, query: async () => { calls += 1; return valid(); },
  }), refusal('computer_row_hold_deadline'));
  assert.equal(calls, 0);
  let now = clock;
  await assert.rejects(verifyHold(input(), {
    now: () => now, query: async () => { now += 1000; return valid(); },
  }), refusal('computer_row_hold_deadline'));
});

test('an unanswered query is bounded by the absolute deadline', async () => {
  const started = Date.now();
  await assert.rejects(verifyHold({ ...input(), deadline_ms: started + 30 }, {
    query: async () => new Promise(() => {}),
  }), refusal('computer_row_hold_deadline'));
  assert.ok(Date.now() - started < 2000);
});

test('database failures never surface connection details, row data, nonce, or original causes', async () => {
  const secret = 'postgres://someone:private-value@example.invalid/db';
  const failure = Object.assign(new Error(secret + ' ' + nonce), { detail: computer, code: 'XX000' });
  await assert.rejects(verifyHold(input(), { now: () => clock, query: async () => { throw failure; } }), error => {
    assert.equal(error.code, 'computer_row_hold_unavailable');
    assert.equal(error.message, 'The live computer-row hold could not be read.');
    assert.equal(error.cause, undefined);
    assert.ok(!JSON.stringify(error).includes(secret));
    assert.ok(!JSON.stringify(error).includes(nonce));
    assert.ok(!JSON.stringify(error).includes(computer.address));
    return true;
  });
});

test('changing the caller input while a query is pending does not change the bound proof', async () => {
  const site = 'The exact site setting before the query.';
  const asked = { ...input(), site_identity: makeHashCodeHexFromJson(site) };
  const original = structuredClone(asked);
  let release;
  const response = new Promise(resolve => { release = resolve; });
  const pending = verifyHold(asked, { query: () => response, now: () => clock });
  asked.holder_nonce = 'b8'.repeat(32);
  asked.row_identity = computerIdentity({ ...computer, address: 'changed' });
  asked.computer = 'another-machine';
  asked.site_identity = makeHashCodeHexFromJson('A changed site setting.');
  release({ rows: [sqlRow(computer, { site })] });
  assert.deepEqual(await pending, { held: true, row_matches: true, checked_at: new Date(clock).toISOString() });
  assert.notDeepEqual(asked, original);
});

