import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { startPlayer, readLabel } from '../do-work/play-an-edit.mjs';
import { EDIT_PATH, readHead } from '../do-work/head.mjs';
import { startStream } from '../do-work/files-road.mjs';

const identityOf = text => makeHashCodeHexFromBytes(Buffer.from(text));
const editA = JSON.stringify({ encode: { width: 1080, height: 1920, fps: '30/1' }, spine: { segments: [{ id: 'one', kind: 'clip', source: 'a.mp4', in: 0, out: 1, frames: 30 }, { id: 'two', kind: 'clip', source: 'b.mp4', in: 0, out: 1, frames: 30 }] } });
const editB = JSON.stringify({ encode: { width: 1080, height: 1920, fps: '30/1' }, spine: { segments: [{ id: 'one', kind: 'clip', source: 'a.mp4', in: 0, out: 1, frames: 30 }, { id: 'two', kind: 'clip', source: 'b.mp4', in: 0.5, out: 1.5, frames: 30 }] } });
const hex = char => `1f:${char.repeat(64)}`;

test('readHead finds the head of a ref, its saved edit and its parent\'s saved edit', () => {
  const asked = [];
  const ask = (database, sql, params) => {
    asked.push({ database, sql, params });
    if (/ref_heads/.test(sql)) return [{ id: hex('b'), generation: '21', parents: [hex('a')], files: { [EDIT_PATH]: identityOf(editB), 'a.mp4': hex('1') } }];
    return [{ edit: identityOf(editA) }];
  };
  const head = readHead({ database: 'ethos_for_who_runs_it', piece: 'forehands', ref: 'main' }, ask);
  assert.equal(head.head, hex('b'));
  assert.equal(head.generation, 21);
  assert.equal(head.parent, hex('a'));
  assert.equal(head.editIdentity, identityOf(editB));
  assert.equal(head.parentEditIdentity, identityOf(editA));
  assert.deepEqual(asked[0].params, ['project_folder:forehands', 'main']);
});

test('readHead takes a version id as the version to compare, and refuses what it cannot read', () => {
  const byId = (database, sql, params) => (/ref_heads/.test(sql) ? [] : /from versions where id = \$1 and thing/.test(sql) ? [{ id: params[0], generation: 3, parents: [], files: { [EDIT_PATH]: identityOf(editA) } }] : []);
  assert.equal(readHead({ database: 'd', piece: 'p', ref: hex('c') }, byId).head, hex('c'));
  assert.throws(() => readHead({ database: 'd', piece: 'p', ref: 'main' }, () => []), /no version at main/);
  assert.throws(() => readHead({ database: 'd', piece: 'p', ref: 'main' }, () => [{ id: hex('b'), generation: 1, parents: [], files: {} }]), /no saved edit/);
  assert.throws(() => readHead({ database: 'd', piece: 'p;drop', ref: 'main' }, () => []), /Name the piece/);
  assert.throws(() => readHead({ database: 'd', piece: 'p', ref: 'a b' }, () => []), /neither a ref name nor a version id/);
  assert.throws(() => readHead({ piece: 'p' }, () => []), /Name the database/);
});

test('a piece has its own Files read label, and a label no lead released is refused by name', async () => {
  assert.equal(readLabel('effortless-forehands-series-part-1'), 'play-an-edit-from-its-recipe:effortless-forehands-series-part-1');
  await assert.rejects(startStream(['not an identity'], readLabel('p')), /A Files identity is 1f:/);
});

test('the player follows a moved head: POST /head swaps it, the page is told over events, and an unchanged head moves nothing', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'player-'));
  let current = { head: hex('a'), editIdentity: identityOf(editA), parent: null, parentEditIdentity: null, generation: 1 };
  const versions = new Map([[hex('a'), current], [hex('b'), { head: hex('b'), editIdentity: identityOf(editB), parent: hex('a'), parentEditIdentity: identityOf(editA), generation: 2 }]]);
  const texts = new Map([[identityOf(editA), editA], [identityOf(editB), editB]]);
  const made = [];
  const reads = {
    readHead: ({ ref }) => ({ thing: 'project_folder:p', ref, files: {}, ...(versions.get(ref.startsWith('1f:') ? ref : current.head)) }),
    readSmall: identity => Buffer.from(texts.get(identity)),
    startStream: async () => ({ address: identity => `http://127.0.0.1:1/x/${identity}`, stop() {} }),
    previewSegments: async ({ editFile }) => {
      const file = join(cache, `${made.length}.mp4`);
      writeFileSync(file, 'preview');
      made.push(readFileSync(editFile, 'utf8').length);
      return { out: file, segments: 2, segments_reused: 1, rendered: [{ id: 'two' }], flat_reused: false, bytes: 7, mbps: 0.1 };
    },
  };
  const { server, url, state, follow } = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache }, reads);
  try {
    assert.equal(state.head, hex('a'));
    const events = [];
    const response = await fetch(`${url}events`);
    const reader = response.body.getReader();
    const pump = (async () => { const decoder = new TextDecoder(); for (;;) { const { done, value } = await reader.read(); if (done) return; events.push(decoder.decode(value)); } })();
    await new Promise(done => setTimeout(done, 100));
    assert.match(events.join(''), new RegExp(`event: head[\\s\\S]*${hex('a')}`));

    const same = await (await fetch(`${url}head`, { method: 'POST', body: '{}' })).json();
    assert.deepEqual(same, { moved: false, head: hex('a') });

    current = versions.get(hex('b'));
    const moved = await (await fetch(`${url}head`, { method: 'POST', body: JSON.stringify({}) })).json();
    assert.deepEqual(moved, { moved: true, head: hex('b') });
    await new Promise(done => setTimeout(done, 100));
    assert.match(events.join(''), new RegExp(`event: head[\\s\\S]*${hex('b')}`));
    const plan = await (await fetch(`${url}plan.json`)).json();
    assert.equal(plan.head, hex('b'));
    assert.equal(plan.generation, 2);
    assert.deepEqual(plan.operations.map(item => [item.op, item.segment]), [['change-segment', 'two']]);
    assert.equal((await (await fetch(`${url}preview.mp4`)).text()), 'preview');
    assert.equal((await fetch(`${url}m/m99`)).status, 404);
    await reader.cancel();
    await pump.catch(() => {});
    assert.equal(typeof follow, 'function');
  } finally { server.closeAllConnections(); server.close(); }
});
