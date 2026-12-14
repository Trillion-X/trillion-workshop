import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { recordLogStore } from '../../keep-and-wake-ai-sessions-on-this-computer/parts/record-log/do-work/record-log-store.mjs';
import { recordLogStore as publicStore } from '../do-work/record-log-store.mjs';
import { isSharedBaseline, stateFrom } from '../do-work/record-stamps.mjs';
import { answerSettle, settleWith } from '../do-work/record-sync.mjs';
import { bucketOf } from '../do-work/record-digest.mjs';

const host = (makeStore = recordLogStore) => {
  const db = new DatabaseSync(':memory:'), statements = new Map();
  const sql = { exec(query, ...params) { let stmt = statements.get(query); if (!stmt) statements.set(query, stmt = db.prepare(query)); const rows = stmt.all(...params); return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() }; } };
  let depth = 0;
  const transaction = fn => { if (depth) return fn(); depth++; db.exec('BEGIN'); try { const answer = fn(); db.exec('COMMIT'); return answer; } catch (error) { db.exec('ROLLBACK'); throw error; } finally { depth--; } };
  return { store: makeStore(sql, { transaction }), close: () => db.close() };
};
const idsIn = (bucket, count) => { const ids = []; for (let n = 0; ids.length < count; n++) { const id = 'selected:' + n; if (bucketOf(id) === bucket) ids.push(id); } return ids; };
function fixture() {
  const leader = host(), follower = host(), target = bucketOf('selected:0'), ids = idsIn(target, 6);
  const outside = idsIn((target + 1) % 256, 1)[0];
  leader.store.write(ids.map((id, n) => ({ id, type: 'item', value: { n } })));
  leader.store.write([{ id: outside, type: 'item', value: { n: -1 } }]);
  leader.store.checksum(); leader.store.sealLog(); for (const table of leader.store.sealedLogs()) leader.store.dropSealedLog(table);
  // Exercise the production page owner and checksum on two-record pages, without creating a customer account.
  const page = leader.store.recordsInBucketsPage.bind(leader.store);
  leader.store.recordsInBucketsPage = (buckets, options) => page(buckets, { ...options, limit: 2 });
  return { leader, follower, ids, outside, target, close() { leader.close(); follower.close(); } };
}
test('unrelated bucket writes do not discard a stable requested group, while the final global root remains honest', async () => {
  const f = fixture(); let pages = 0, changes = 0;
  try {
    const send = async request => {
      if (request.want_buckets?.includes(f.target)) {
        pages++;
        f.leader.store.write([{ id: f.outside, type: 'item', value: { n: ++changes } }]);
      }
      return JSON.parse(JSON.stringify(answerSettle(f.leader.store, request)));
    };
    const result = await settleWith(f.follower.store, send, { id: 'scope-stable', verify_buckets: 1 });
    for (let n = 0; n < f.ids.length; n++) assert.deepEqual(f.follower.store.read(f.ids[n]), { n });
    assert.equal(result.buckets_moved, 0); assert.equal(pages, 4, 'six values and the bounded final empty page are read once');
    if (result.equal) assert.equal(f.follower.store.checksum().root, f.leader.store.checksum().root);
  } finally { f.close(); }
});
test('actual selected bucket changes still retry, persistent churn stays untaken and transport corruption remains refused', async () => {
  for (const mode of ['once', 'always', 'corrupt']) {
    const f = fixture(); let pages = 0;
    try {
      const send = async request => {
        if (request.want_buckets?.includes(f.target)) {
          pages++;
          if ((mode === 'once' && pages === 2) || mode === 'always') f.leader.store.write([{ id: f.ids[0], type: 'item', value: { n: 100 + pages } }]);
        }
        const answer = JSON.parse(JSON.stringify(answerSettle(f.leader.store, request)));
        if (mode === 'corrupt' && request.want_buckets?.includes(f.target) && answer.records.length) answer.records[0].value.n = 'tampered';
        return answer;
      };
      if (mode === 'corrupt') {
        await assert.rejects(settleWith(f.follower.store, send, { id: 'corrupt', verify_buckets: 1 }), error => error.status === 409);
        assert.equal(f.follower.store.read(f.ids[0]), null);
      } else {
        const answer = await settleWith(f.follower.store, send, { id: mode, verify_buckets: 1 });
        if (mode === 'once') { assert.equal(answer.buckets_moved, 0); assert.deepEqual(f.follower.store.read(f.ids[0]), { n: 102 }); assert.ok(pages > 4); }
        else { assert.equal(answer.buckets_moved, 1); assert.equal(f.follower.store.read(f.ids[0]), null); assert.equal(pages, 6); }
      }
    } finally { f.close(); }
  }
});

for (const [history, limit] of [[8, 1], [601, 200]]) {
  test(`paged replay keeps only the three competing edits after a lost reply (${history} writes, limit ${limit})`, async () => {
    const hosts = [host(), host(), host()];
    const peers = hosts.map(h => h.store);
    const cursors = new Map();
    const correction = text => ({ id: 'correction', type: 'note', value: { text } });
    const sync = async (from, to, lose = false) => {
      const pair = from + '-' + to;
      const result = await settleWith(peers[from], async request => {
        assert.ok((request.rows?.[0]?.envelopes.length ?? 0) <= limit);
        const answer = answerSettle(peers[to], request, { most_rows: limit });
        if (lose && peers[to].read('task-' + from)) throw Error('lost reply');
        return JSON.parse(JSON.stringify(answer));
      }, { id: String(from), state: cursors.get(pair), max_upload_rows: limit });
      cursors.set(pair, result.state);
      return result;
    };
    try {
      peers[0].write([correction('base')]);
      await sync(1, 0);
      await sync(2, 0);
      for (const [id, peer] of peers.entries()) {
        for (let i = 0; i < history; i++) peer.write([{ id: 'progress-' + id, type: 'note', value: { i } }]);
        peer.write([correction(String(id)), { id: 'task-' + id, type: 'task', value: { pending: true } }]);
      }
      await assert.rejects(sync(1, 0, true), /lost reply/);
      for (const [a, b] of [[1,0],[2,1],[0,2],[1,2],[0,1],[1,2],[2,0]]) await sync(a, b);
      assert.equal(new Set(peers.map(p => p.checksum().root)).size, 1);
      for (const p of peers) {
        assert.deepEqual(Object.values(p.read('kept-apart:correction')).map(side => side.value).sort(), ['0','1','2']);
        for (const id of peers.keys()) {
          assert.equal(p.read('task-' + id).pending, true);
          assert.equal(p.read('progress-' + id).i, history - 1);
          assert.ok(!p.read('kept-apart:progress-' + id));
        }
      }
      const heads = peers.map(p => p.lastLogId());
      for (const [a,b] of [[0,1],[1,2],[2,0]]) assert.ok((await sync(a,b)).equal);
      assert.deepEqual(peers.map(p => p.lastLogId()), heads);
    } finally { hosts.forEach(h => h.close()); }
  });
}

test('a stopped or repeated reply never acknowledges buffered history', async () => {
  const a = host(), b = host();
  try {
    for (let i = 0; i < 5; i++) a.store.write([{ id: 'x', type: 'note', value: { i } }]);
    for (const repeat of [false, true]) {
      const progress = [];
      let first;
      await assert.rejects(settleWith(b.store, async request => {
        if (!first) return first = answerSettle(a.store, request, { most_rows: 1 });
        if (repeat) return first;
        throw Error('offline');
      }, { id: 'b', onProgress: state => progress.push(state) }), repeat ? /did not advance/ : /offline/);
      assert.deepEqual(progress, []);
      assert.ok(!b.store.read('x'));
    }
    const done = await settleWith(b.store, request => answerSettle(a.store, request, { most_rows: 1 }), { id: 'b' });
    assert.ok(done.equal);
    assert.deepEqual(b.store.read('x'), { i: 4 });
  } finally { a.close(); b.close(); }
});

for (const [name, makeStore] of [['runtime', recordLogStore], ['public', publicStore]]) {
  test(name + ' recognizes a replayed creation across full distinct pages and retains both real edits', async () => {
    const a = host(makeStore), b = host(makeStore);
    const sync = () => settleWith(a.store, request => answerSettle(b.store, request), { id: 'a' });
    const write = (peer, text) => peer.store.write([{ id: 'shared', type: 'note', value: { text } }]);
    try {
      write(a, 'original');
      assert.ok((await sync()).equal);
      for (let i = 0; i < 210; i++) {
        a.store.write([{ id: 'other-' + i, type: 'note', value: { i } }]);
      }
      write(a, 'left');
      write(b, 'right');
      // No saved cursor. The original is in the first full page, left in the next.
      assert.ok((await sync()).equal);
      for (const peer of [a,b]) {
        assert.deepEqual(Object.values(peer.store.read('kept-apart:shared')).map(s => s.value).sort(), ['left','right']);
        assert.equal(peer.store.read('other-209').i, 209);
      }
    } finally { a.close(); b.close(); }
  });
}

test('common baseline requires matching whole stamps and only one edited side', () => {
  const item = (at, floor, value = { x: 'a' }) => stateFrom({ at, floor, type: 'note', value }, at);
  const initial = item('1', '1');
  const edited = item('2', '1', { x: 'b', y: 'c' });
  assert.equal(isSharedBaseline(initial, edited, 'x'), true);
  assert.equal(isSharedBaseline(edited, initial, 'y'), true);
  assert.equal(isSharedBaseline(initial, item('1', '1', { x: 'tie' }), 'x'), false);
  assert.equal(isSharedBaseline(initial, item('2', '2'), 'x'), false);
  assert.equal(isSharedBaseline(edited, item('3', '1'), 'x'), false);
  assert.equal(isSharedBaseline(initial, item('2', '', {}), 'x'), false);
});

test('bounded uploads count escaped JSON once and keep exact wire splits', async t => {
  for (const make of [publicStore, recordLogStore]) {
    const local = host(make);
    t.after(local.close);
    local.store.write(Array.from({ length: 200 }, (_, i) =>
      ({ id: 'test-' + i, type: 'note', value: { text: '😃"\\\n\ud800'.repeat(16), i } })));
    const root = local.store.checksum().root;
    async function capture(chars, rows = 200) {
      const batches = [];
      await settleWith(local.store, async request => {
        batches.push(...request.rows);
        return { root, rows: [], last: null, more: false };
      }, { id: 'copy', max_upload_chars: chars, max_upload_rows: rows });
      return batches;
    }
    const encode = JSON.stringify;
    let work = 0, full;
    try {
      JSON.stringify = (...args) => {
        const result = encode(...args);
        work += result?.length ?? 0;
        return result;
      };
      full = await capture(1_000_000);
    } finally { JSON.stringify = encode; }
    assert.equal(full.length, 1);
    const size = encode(full).length;
    assert.ok(work < 8 * size, 'serialization work should scale with the payload');
    assert.deepEqual(await capture(size), full);
    for (const parts of [await capture(size - 1), await capture(size, 199)]) {
      assert.deepEqual(parts.map(row => row.envelopes.length), [199, 1]);
      assert.deepEqual(parts.flatMap(row => row.envelopes), full[0].envelopes);
      for (const part of parts) assert.ok(encode([part]).length < size);
    }
    await assert.rejects(capture(1), { status: 413 });
    await assert.rejects(capture(size, 0), { status: 413 });
  }
});
