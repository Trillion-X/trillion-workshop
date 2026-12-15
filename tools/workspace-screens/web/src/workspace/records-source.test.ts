// The records seam, read without the engine: the memory and seeded sources answer with no network, a write is seen by the
// next read, a stale write is refused, the outbox confirms later, and the engine names no server. (The engine itself is
// tested in a browser: test/records-default-worker.test.mjs and the standalone example's check.)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { makeHashCodeHexFromBytes } from '../../../../content-identity/read-data/identity.mjs';
import { memoryRecordsSource, remoteRecordsSource, seededRecordsSource, type RecordsReceipt } from '../../../../records-door/show/records-source.ts';

const identityOf = (value: unknown) => makeHashCodeHexFromBytes(new TextEncoder().encode(JSON.stringify(value)));
const SIDEBAR_LABEL = 'placeable-surface-list::main-workspace';
const LAYOUT_LABEL = 'screen-arrangement-layout-state';
const SEED_ENTRIES = [
  { id: 'courses', label: 'Courses', screen: 'courses' },
  { id: 'community', label: 'Community', screen: 'community' },
  { id: 'refer', label: 'Refer a friend', screen: 'refer-a-friend' },
];

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

test('a memory source answers only the labels it holds, and a write is seen by the next read', async () => {
  const source = memoryRecordsSource();
  assert.deepEqual(await source.read(['a', 'b']), { records: {} });
  assert.deepEqual(await source.write({ writes: [{ address_label: 'a', payload: 1 }] }), { written: 1 });
  assert.deepEqual(await source.read(['a', 'b']), { records: { a: 1 } });
});

test('a seeded source starts from the rows the page gives it and keeps a change in its own memory', async () => {
  const source = seededRecordsSource({ [SIDEBAR_LABEL]: SEED_ENTRIES });
  assert.deepEqual(await source.read([SIDEBAR_LABEL]), { records: { [SIDEBAR_LABEL]: SEED_ENTRIES } });
  await source.write({ writes: [{ address_label: LAYOUT_LABEL, payload: { screen: 'courses' } }] });
  assert.deepEqual(await source.read([LAYOUT_LABEL]), { records: { [LAYOUT_LABEL]: { screen: 'courses' } } });
});

test('a write whose expected identity no longer holds is reported with the value held, and nothing is applied', async () => {
  const source = seededRecordsSource({ x: 'first' });
  const reply = await source.write({ writes: [{ address_label: 'x', payload: 'second', expected_identity: identityOf('stale') }] });
  assert.deepEqual(reply, { written: 0, conflicts: [{ address: 'x', current: { found: true, value: 'first' } }] });
  assert.deepEqual(await source.read(['x']), { records: { x: 'first' } });
});

test('the memory outbox confirms a send in a later turn, to the listener and to a tracked acceptance', async () => {
  const source = seededRecordsSource({});
  const receipts: RecordsReceipt[] = [];
  const stop = source.outbox.onAccepted(writes => { receipts.push(...writes); });
  const tracked = source.outbox.track({ key: 'records:k', path: 'records', body: {} });
  if (!tracked) assert.fail('a memory outbox tracks every write');
  source.outbox.send({ key: 'records:k', path: 'records', body: { writes: [{ address_label: 'k', payload: 'v' }] } });
  assert.equal(source.outbox.isWaiting('records:k'), true);
  await tracked.accepted;
  await settle();
  stop();
  assert.equal(source.outbox.isWaiting('records:k'), false);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].path, 'records');
  assert.equal(receipts[0].generation, 1);
  assert.equal(source.outbox.isCurrent(receipts[0]), true);
  assert.deepEqual(await source.read(['k']), { records: { k: 'v' } });
});

test('the engine names no server, no Worker store module and no socket: a source keeps its own', () => {
  const engine = readFileSync(new URL('../../../../records-door/show/records.ts', import.meta.url), 'utf8');
  for (const forbidden of [/\/work\//, /quiet-writes/, /store-changes/, /live-room/, /from '\.\/api'/]) {
    assert.doesNotMatch(engine, forbidden);
  }
});

test('a remote source sends each batch to its transport in order, confirms it to the listeners, and refuses a batch the transport throws on', async () => {
  const sent: string[] = [];
  let fail = false;
  const source = remoteRecordsSource({
    read: async labels => ({ records: Object.fromEntries(labels.map(label => [label, `held:${label}`])) }),
    write: async body => {
      sent.push(body.writes[0].address_label);
      if (fail) throw new Error('offline');
      return { written: body.writes.length };
    },
  });
  assert.deepEqual(await source.read(['a']), { records: { a: 'held:a' } });
  const accepted: string[] = [];
  const refused: number[] = [];
  source.outbox.onAccepted(writes => accepted.push(writes[0].key));
  source.outbox.onRefusedReceipt((_writes, status) => refused.push(status));
  const write = (key: string) => ({ key, path: 'records', body: { writes: [{ address_label: key, payload: 1 }] } });
  source.outbox.send(write('one'));
  source.outbox.send(write('two'));
  await settle();
  assert.deepEqual(sent, ['one', 'two']);
  assert.deepEqual(accepted, ['one', 'two']);
  fail = true;
  source.outbox.send(write('three'));
  await settle();
  assert.deepEqual(refused, [0]);
  assert.equal(source.outbox.isWaiting('three'), false);
});

const batch = (key: string, payload: number, ...labels: string[]) => ({
  key, path: 'records', body: { writes: labels.map(address_label => ({ address_label, payload })) },
});

test('overlapping direct and queued saves wait transitively while other addresses and sources progress', async () => {
  const calls: number[] = [];
  let release!: () => void;
  const delay = new Promise<void>(resolve => { release = resolve; });
  const transport = {
    read: async () => ({}),
    write: async ({ writes }: { writes: { payload: unknown }[] }) => {
      calls.push(Number(writes[0].payload));
      if (writes[0].payload === 1) await delay;
      return { written: writes.length };
    },
  };
  const source = remoteRecordsSource(transport);
  const first = batch('initial', 1, 'a');
  source.outbox.send(first);
  first.body.writes[0].payload = 99;
  const direct = source.write(batch('direct', 2, 'a', 'b').body);
  const last = batch('other', 3, 'b');
  const tracked = source.outbox.track(last)!;
  source.outbox.send(last);
  await source.write(batch('free', 4, 'c').body);
  await remoteRecordsSource(transport).write(batch('initial', 5, 'a').body);
  assert.deepEqual(calls, [1, 4, 5]);
  assert.equal(source.outbox.isWaiting('other'), true);
  release();
  await Promise.all([direct, tracked.accepted]);
  assert.deepEqual(calls, [1, 4, 5, 2, 3]);
  assert.equal(source.outbox.isWaiting('other'), false);
});

test('a pending tracker cannot be satisfied by a previous receipt or a different body under the same key', async () => {
  const source = remoteRecordsSource({
    read: async () => ({}),
    write: async body => body.writes[0].payload === 3
      ? { written: 0, conflicts: [{ address: 'x' }] } : { written: 1 },
  });
  const box = source.outbox;
  box.send(batch('k', 1, 'x'));
  const target = batch('k', 3, 'x');
  const tracker = box.track(target)!;
  const rejected = assert.rejects(tracker.accepted, /conflict/);
  box.send(batch('k', 2, 'x'));
  box.send(target);
  await rejected;
  assert.equal(box.isWaiting('k'), false);
});

test('malformed receipts and failures reject their trackers, retain status and release the next save', async () => {
  const replies = [{}, { written: 0 }, { written: 2 }, { written: 1, write_count: 0 },
    { written: 0, conflicts: [{ address: 'other' }] }, { written: 1, conflicts: false }];
  const statuses: number[] = [];
  const box = remoteRecordsSource({
    read: async () => ({}),
    write: async body => {
      const n = Number(body.writes[0].payload);
      if (n === replies.length) throw Object.assign(new Error('refused'), { status: 403 });
      return (replies[n] ?? { write_count: 1 }) as { written?: number; write_count?: number };
    },
  }).outbox;
  box.onRefusedReceipt((_, status) => statuses.push(status));
  const results = Array.from({ length: replies.length + 2 }, (_, i) => {
    const write = batch('k', i, 'x');
    const tracker = box.track(write)!;
    box.send(write);
    return i <= replies.length ? assert.rejects(tracker.accepted) : tracker.accepted;
  });
  await Promise.all(results);
  assert.deepEqual(statuses, [...replies.map(() => 0), 403]);
});

test('identical requests get distinct confirmations even when a listener sends another write', async () => {
  const box = memoryRecordsSource().outbox;
  const write = batch('k', 1, 'x');
  const generations: number[] = [];
  const cancelled = box.track(write)!;
  cancelled.cancel();
  box.onAccepted(([receipt]) => {
    generations.push(receipt.generation);
    if (generations.length === 1) box.send(write);
  });
  const first = box.track(write)!;
  const second = box.track(write)!;
  box.send(write);
  await first.accepted;
  assert.deepEqual(generations, [1]);
  await second.accepted;
  assert.deepEqual(generations, [1, 2]);
});

// Each import models a new page with independent module state over the same durable device.
let pageNumber = 0;
async function queuePage() {
  const url = new URL('../../../../records-door/show/quiet-writes.ts', import.meta.url);
  url.searchParams.set('page', String(++pageNumber));
  return await import(url.href) as typeof import('../../../../records-door/show/quiet-writes.ts');
}
function deviceCopy(value: unknown = null) {
  return {
    value, writable: true,
    async read<T>() { return structuredClone(this.value) as T | null; },
    async write(_key: string, next: unknown) { if (this.writable) this.value = structuredClone(next); },
    async sweep() { return 0; },
  };
}
const draft = { key: 'pending', path: '/work/api/save', body: { writes: [{ address_label: 'note', payload: 'first draft' }] } };

test('pending work cannot move to another account, even by detaching and attaching', async () => {
  const a = deviceCopy(), b = deviceCopy();
  const page = await queuePage();
  page.keepQuietWritesIn(a);
  page.sendQuietly(draft);
  assert.equal(await page.quietWritesKept(), true);
  page.keepQuietWritesIn(a);
  assert.throws(() => page.keepQuietWritesIn(null), /new page/);
  assert.throws(() => page.keepQuietWritesIn(b), /new page/);
  assert.match(JSON.stringify(a.value), /first draft/);
  assert.equal(b.value, null);
  page.readOnlyPage();
});

test('a silent device write failure cannot transfer, discard or retry another page’s work', async () => {
  const old = { sessions: { older: { beat: 0, entries: [draft] } },
    dead: [{ id: 'refused', at: Date.now(), status: 403, write: draft }] };
  const device = deviceCopy(old);
  device.writable = false;
  const next = await queuePage();
  next.keepQuietWritesIn(device);
  assert.deepEqual(await next.restoreQuietWrites(), []);
  assert.equal(await next.retryQuietDeadLetters(), 0);
  assert.equal(await next.discardQuietDeadLetters(), 0);
  assert.equal(next.quietWritesWaiting(), 0);
  assert.deepEqual(device.value, old);
  next.readOnlyPage();
  device.writable = true;
  const retry = await queuePage();
  retry.keepQuietWritesIn(device);
  assert.deepEqual(await retry.restoreQuietWrites(), [draft]);
  assert.equal(retry.quietWritesWaiting(), 1);
  retry.readOnlyPage();
});

test('a pending request survives two reloads, reuses one identity and refuses a different signed-in account', async t => {
  const { keptAnswerStore } = await import('../../../../refuse-a-change-made-from-an-open-page/src/kept-answers.mjs');
  const { pageAccountRefusal, pageAccountHeader } = await import('../../../../refuse-a-change-made-from-an-open-page/src/page-account.mjs');
  const store = keptAnswerStore('origin');
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true,
    value: { getElementById: () => ({ textContent: JSON.stringify({ store, key: 'fixture' }) }) } });
  t.after(() => original ? Object.defineProperty(globalThis, 'document', original) : Reflect.deleteProperty(globalThis, 'document'));
  const requests: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    requests.push(new Request('https://example.test' + path, init));
    if (requests.length < 3) throw new Error('offline');
    return Response.json({ written: 1 });
  });
  const device = deviceCopy();
  for (let i = 0; i < 3; i++) {
    const page = await queuePage();
    page.keepQuietWritesIn(device);
    assert.deepEqual(await page.restoreQuietWrites(), i ? [draft] : []);
    if (!i) page.sendQuietly(draft);
    page.sendQuietWritesNow();
    await settle();
    assert.equal(await page.quietWritesKept(), true);
    assert.equal(page.quietWritesWaiting(), i === 2 ? 0 : 1);
    await page.letGoOfQuietWritesSession();
    page.readOnlyPage();
  }
  assert.equal(requests.length, 3);
  assert.equal(new Set(requests.map(req => req.headers.get('idempotency-key'))).size, 1);
  for (const req of requests) {
    assert.ok(req.headers.get('idempotency-key'));
    assert.equal(req.headers.get(pageAccountHeader), store);
    assert.equal(pageAccountRefusal(req, 'origin'), null);
    assert.equal(pageAccountRefusal(req, 'other')?.status, 409);
  }
  assert.deepEqual(device.value, { sessions: {}, dead: [] });
});

test('retry puts a refused change in the device session in the same write that removes the refusal', async () => {
  const letter = { id: 'refused', at: Date.now(), status: 403, write: draft, request_identity: 'original-request' };
  const device = deviceCopy({ sessions: {}, dead: [letter] });
  const snapshots: unknown[] = [];
  const write = device.write.bind(device);
  device.write = async (key, value) => { snapshots.push(structuredClone(value)); await write(key, value); };
  const page = await queuePage();
  page.keepQuietWritesIn(device);
  await page.restoreQuietWrites();
  assert.equal(await page.retryQuietDeadLetters([letter.id]), 1);
  assert.equal(await page.quietWritesKept(), true);
  page.readOnlyPage();
  assert.ok(snapshots.length);
  for (const state of snapshots) {
    const snapshot = state as { sessions: Record<string, { entries: unknown[] }>; dead: unknown[] };
    assert.equal(snapshot.dead.length, 0);
    assert.deepEqual(Object.values(snapshot.sessions).flatMap(session => session.entries),
      [{ ...draft, request_identity: letter.request_identity }]);
  }
});
