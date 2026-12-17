import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { FFMPEG } from '../../content-identity/read-data/ffmpeg.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { readMadeFrom } from '../../content-identity/read-data/made-from.mjs';
import { CHECKS_SQL, cacheOfPiece, checkState, stagesOf, STATUS_OF, newestPreviewOf, stillFilterOf, stillOfVersion, keptPreviewOf, progressOf, runIdOf, sourceMessagesOf, timeOfUuid7, labelOfPiece, nameOfPiece, notePreviewOf, openVersion, piecesOfRows, previewOfVersion, startPlayer, readLabel } from '../do-work/play-an-edit.mjs';
import { EDIT_PATH, readHead } from '../do-work/head.mjs';
import { startStream } from '../do-work/files-road.mjs';
import { prepared } from './prepared.mjs';

const identityOf = text => makeHashCodeHexFromBytes(Buffer.from(text));
const editA = JSON.stringify({ encode: { width: 1080, height: 1920, fps: '30/1' }, spine: { segments: [{ id: 'one', kind: 'clip', source: 'a.mp4', in: 0, out: 1, frames: 30 }, { id: 'two', kind: 'clip', source: 'b.mp4', in: 0, out: 1, frames: 30 }] } });
const editB = JSON.stringify({ encode: { width: 1080, height: 1920, fps: '30/1' }, spine: { segments: [{ id: 'one', kind: 'clip', source: 'a.mp4', in: 0, out: 1, frames: 30 }, { id: 'two', kind: 'clip', source: 'b.mp4', in: 0.5, out: 1.5, frames: 30 }] } });
const hex = char => `1f:${char.repeat(64)}`;

test('a head the move\'s read found is read with no statement of its own: its files come from the difference to the version shown', async () => {
  const asked = [];
  const ask = async (database, sql, params) => { asked.push(params); return params[2].filter(name => name === 'new.mp4').map(key => ({ key, value: hex('9') })); };
  const prefetched = { thing: 'project_folder:p', id: hex('b'), generation: 2, parents: [hex('a')], edit_identity: hex('e'), parent_edit: hex('d'),
    keys: [EDIT_PATH, 'a.mp4', 'b.mp4', 'new.mp4'], changed: { [EDIT_PATH]: hex('e'), 'b.mp4': hex('c') } };
  const known = { id: hex('a'), files: { 'a.mp4': hex('1'), 'b.mp4': hex('2'), 'gone.mp4': hex('3') } };
  const head = await readHead({ database: 'd', piece: 'p', ref: hex('b'), prefetched, known }, ask);
  assert.equal(asked.length, 0, 'the head row is not read again');
  assert.deepEqual({ head: head.head, edit: head.editIdentity, parentEdit: head.parentEditIdentity, generation: head.generation }, { head: hex('b'), edit: hex('e'), parentEdit: hex('d'), generation: 2 });
  assert.deepEqual(await head.readFiles(['a.mp4', 'b.mp4', 'gone.mp4', 'not a file', 'clip-one']), { 'a.mp4': hex('1'), 'b.mp4': hex('c') },
    'kept, changed, removed, and strings the map does not hold, all without a read');
  assert.equal(asked.length, 0);
  assert.deepEqual(await head.readFiles(['a.mp4', 'new.mp4']), { 'a.mp4': hex('1'), 'new.mp4': hex('9') }, 'a held name never read of the shown version is read');
  assert.deepEqual(asked, [[hex('b'), 'project_folder:p', ['new.mp4']]], 'and only that name');
  // With no difference (no version was shown), the held names the edit names are read.
  asked.length = 0;
  const other = await readHead({ database: 'd', piece: 'p', ref: hex('b'), prefetched: { ...prefetched, changed: null }, known }, ask);
  await other.readFiles(['a.mp4', 'not a file']);
  assert.deepEqual(asked, [[hex('b'), 'project_folder:p', ['a.mp4']]]);
});

test('readHead finds the head of a ref, its saved edit and its parent\'s saved edit', async () => {
  const asked = [];
  const ask = (database, sql, params) => {
    asked.push({ database, sql, params });
    if (/jsonb_each_text/.test(sql)) return [{ key: 'a.mp4', value: hex('1') }];
    return [{ id: hex('b'), generation: '21', parents: [hex('a')], edit_identity: identityOf(editB), parent_edit: identityOf(editA) }];
  };
  const head = await readHead({ database: 'ethos_for_who_runs_it', piece: 'forehands', ref: 'main' }, ask);
  assert.equal(head.head, hex('b'));
  assert.equal(head.generation, 21);
  assert.equal(head.parent, hex('a'));
  assert.equal(head.editIdentity, identityOf(editB));
  assert.equal(head.parentEditIdentity, identityOf(editA));
  assert.deepEqual(asked.map(item => item.params), [['project_folder:forehands', 'main', EDIT_PATH]]);
  assert.doesNotMatch(asked[0].sql, /content->'files' as files/, 'the whole file map is not read with the head');
  assert.deepEqual(await head.readFiles(['a.mp4', 'a.mp4', '']), { 'a.mp4': hex('1') });
  assert.deepEqual(asked[1].params, [hex('b'), 'project_folder:forehands', ['a.mp4']]);
  assert.deepEqual(await head.readFiles([]), {});
});

test('readHead takes a version id as the version to compare, and refuses what it cannot read', async () => {
  const byId = (database, sql, params) => (/ref_heads/.test(sql) ? [] : /where v\.id = \$1 and v\.thing/.test(sql) ? [{ id: params[0], generation: 3, parents: [], edit_identity: identityOf(editA) }] : []);
  assert.equal((await readHead({ database: 'd', piece: 'p', ref: hex('c') }, byId)).head, hex('c'));
  await assert.rejects(readHead({ database: 'd', piece: 'p', ref: 'main' }, () => []), /no version at main/);
  await assert.rejects(readHead({ database: 'd', piece: 'p', ref: 'main' }, () => [{ id: hex('b'), generation: 1, parents: [], edit_identity: null }]), /no saved edit/);
  await assert.rejects(readHead({ database: 'd', piece: 'p;drop', ref: 'main' }, () => []), /Name the piece/);
  await assert.rejects(readHead({ database: 'd', piece: 'p', ref: 'a b' }, () => []), /neither a ref name nor a version id/);
  await assert.rejects(readHead({ piece: 'p' }, () => []), /Name the database/);
});

test('a version handed in as a cut has its preview made from the cache and answered by file and identity, with nothing served', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'player-version-'));
  const stopped = [];
  const asked = [];
  const reads = {
    readHead: ({ ref }) => { asked.push(ref); return { thing: 'project_folder:p', ref, head: hex('b'), generation: 2, parent: hex('a'), parentEditIdentity: identityOf(editA), files: {}, editIdentity: identityOf(editB) }; },
    readSmall: identity => Buffer.from(identity === identityOf(editA) ? editA : editB),
    startStream: async () => ({ address: identity => identity, stop() { stopped.push(true); } }),
    preparePreview: prepared(async () => { const file = join(cache, 'joined.mp4'); writeFileSync(file, 'the preview'); return { out: file, segments: 2, segments_reused: 1, rendered: [{ id: 'two' }], flat_reused: false, bytes: 11, mbps: 0.1, files_used: [file] }; }),
  };
  const made = await previewOfVersion({ database: 'd', piece: 'p', ref: hex('b'), cache }, reads);
  assert.deepEqual(asked, [hex('b')]);
  assert.equal(made.version, hex('b'));
  assert.equal(made.preview, join(cache, 'joined.mp4'));
  assert.equal(made.identity, identityOf('the preview'));
  assert.equal(made.bytes, 11);
  assert.equal(made.piece, 'project_folder:p');
  const record = readMadeFrom(made.preview, made.identity);
  assert.equal(record.tool, 'tool:play-an-edit-from-its-recipe');
  assert.equal(record.recipe, hex('b'), 'the preview\'s made-from record names the version it plays');
  assert.equal(record.version, hex('b'));
  assert.equal(record.piece, 'project_folder:p');
  assert.deepEqual(record.inputs.map(item => item.identity), [identityOf(editB)]);
  assert.equal(JSON.parse(readFileSync(made.parts.edit, 'utf8')).spine.segments.length, 2, 'the version\'s saved edit is written beside the preview');
  assert.deepEqual(JSON.parse(readFileSync(made.parts.timeline, 'utf8')).segments.map(item => [item.seg, item.start]), [['one', 0], ['two', 1]], 'and the cutter\'s timeline of it');
  assert.equal(made.parts.files, `${made.preview}.files.json`, 'the version\'s file map is a named part, the one checks#gather hands as the measure\'s files');
  assert.equal(typeof JSON.parse(readFileSync(made.parts.files, 'utf8')), 'object');
  assert.deepEqual(made.prepared.rendered, ['two']);
  assert.deepEqual(stopped, [true], 'the Files stream is stopped once the preview is made');
});

test('a piece has its own Files read label, and a label no lead released is refused by name', async () => {
  assert.equal(readLabel('effortless-forehands-series-part-1'), 'play-an-edit-from-its-recipe:effortless-forehands-series-part-1');
  await assert.rejects(startStream(['not an identity'], readLabel('p')), /A Files identity is 1f:/);
});

test('a player can use a released successor for its own piece and refuses a label for another piece', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'player-allowance-'));
  const request = { database: 'd', piece: 'forehand', ref: 'main', cache };
  const reads = {
    readHead: () => ({ head: hex('b'), editIdentity: identityOf(editA), files: {} }),
    readSmall: () => Buffer.from(editA),
    startStream: async (identities, label) => {
      assert.deepEqual(identities, [identityOf(editA)]);
      assert.equal(label, `${readLabel('forehand')}:run2`);
      return { stop() {} };
    },
  };
  const opened = await openVersion({ ...request, filesCaller: `${readLabel('forehand')}:run2` }, reads);
  opened.stream.stop();
  await assert.rejects(openVersion({ ...request, filesCaller: `${readLabel('other')}:run2` }, reads), /must belong to forehand/);
});

test('a saved caption recipe (or an end card, any overlay request) serves its layer, drawn with the version\'s clip geometry, and reuses it across revisions until the recipe or the geometry changes', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'player-captions-'));
  const mapPath = 'src/rebuild/timeline/caption-request.json';
  const edit = JSON.stringify({ ...JSON.parse(editA), video_overlays: [{ source_path: 'captions/overlay.mov', start: 0, end: 2 }] });
  const text = (said, duration_s = 2) => JSON.stringify({ settings: { look: {} }, spec: {
    id: 'caption', canvas: [1080, 1920], duration_s, events: [{ type: 'boxed_words', text: said }],
  } });
  const old = text('first'), centered = text('second'), wrong = text('second', 100);
  // An end card is drawn from its recipe the same way: no caption in it, a soft backing that ends at its out and words that end at their until.
  const endCard = JSON.stringify({ settings: { look: {} }, spec: { id: 'end-card', canvas: [1080, 1920], duration_s: 2.05, events: [
    { type: 'soft_backing', id: 'end-card-backing', box: [150, 936, 750, 1104], at: 0, out: 2.05 },
    { type: 'wordtext', id: 'end-card-site', text: 'ethosschooloftennis.com', at: 0, until: 2.05 }] } });
  const bars = { frame: { width: 1080, height: 1920 }, clips: [{ id: 'wide', at: 0, secs: 2, output: { x: 0, y: 656, w: 1080, h: 608 } }] };
  const filled = { frame: { width: 1080, height: 1920 }, clips: [{ id: 'close', at: 0, secs: 2, output: { x: 0, y: 0, w: 1080, h: 1920 } }] };
  const recipes = new Map([[hex('a'), old], [hex('b'), old], [hex('c'), centered], [hex('d'), wrong], [hex('e'), centered], [hex('f'), endCard]]);
  const saved = new Map([edit, old, centered, wrong, endCard].map(item => [identityOf(item), item]));
  const made = [];
  const reads = {
    readHead: ({ ref }) => {
      const head = ref === 'main' ? hex('a') : ref;
      return { thing: 'project_folder:p', ref, head, editIdentity: identityOf(edit), readFiles: names => {
        assert.ok(names.includes(mapPath));
        return { [mapPath]: identityOf(recipes.get(head)) };
      } };
    },
    readSmall: identity => Buffer.from(saved.get(identity)),
    readSmallFromStream: identity => Buffer.from(saved.get(identity)),
    startStream: async () => ({ address: identity => identity, stop() {} }),
    preparePreview: prepared(async () => ({ segments: 2, segments_reused: 2, rendered: [], flat_reused: true })),
    // head e is the same caption recipe as head c over a cut framed another way
    geometryOfEdit: (_edit, _resolve, out) => (out.includes(hex('e').replace(':', '-')) ? filled : bars),
    drawCaption: async ({ spec, out }) => {
      assert.deepEqual(spec.canvas, [1080, 1920]);
      assert.equal(spec.geometry_at_s, 0, 'the layer starts the cut');
      for (const event of spec.events) for (const end of ['out', 'until']) if (event[end] !== undefined) assert.ok(event[end] <= spec.duration_s, `${event.id} ends inside the layer`);
      const x = `${spec.events.find(event => event.text).text}:${spec.geometry.clips[0].id}`;
      made.push(x);
      writeFileSync(join(out, 'overlay.mov'), x);
    },
  };
  const { server, url } = await startPlayer({ database: 'd', piece: 'p', cache }, reads);
  try {
    const plan = ref => fetch(`${url}plan.json?ref=${encodeURIComponent(ref)}`);
    for (const [ref, x] of [['main', 'first:wide'], [hex('b'), 'first:wide'], [hex('c'), 'second:wide'], [hex('e'), 'second:close'], [hex('f'), 'ethosschooloftennis.com:wide']]) {
      const version = await (await plan(ref)).json();
      assert.deepEqual(version.local_only.filter(item => item.missing), []);
      const response = await fetch(new URL(version.overlays[0].media, url), { headers: { Range: 'bytes=0-63' } });
      assert.equal(response.status, 206);
      assert.equal(response.headers.get('content-type'), 'video/webm');
      assert.equal(await response.text(), x);
    }
    assert.deepEqual(made, ['first:wide', 'second:wide', 'second:close', 'ethosschooloftennis.com:wide']);
    const wrongTime = await plan(hex('d'));
    assert.equal(wrongTime.status, 500);
    assert.match(await wrongTime.text(), /lasts 100 s, its layer 2 s: more than one frame per second/);
  } finally { server.closeAllConnections(); server.close(); }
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
    preparePreview: prepared(async ({ editFile }) => {
      const file = join(cache, `${made.length}.mp4`);
      writeFileSync(file, 'preview');
      made.push(readFileSync(editFile, 'utf8').length);
      return { out: file, segments: 2, segments_reused: 1, rendered: [{ id: 'two' }], flat_reused: false, bytes: 7, mbps: 0.1 };
    }),
  };
  const { server, url, state, follow } = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache }, reads);
  try {
    assert.equal(state.head, hex('a'));
    const events = [];
    const response = await fetch(`${url}events`);
    const reader = response.body.getReader();
    const pump = (async () => { const decoder = new TextDecoder(); try { for (;;) { const { done, value } = await reader.read(); if (done) return; events.push(decoder.decode(value)); } } catch { /* the stream ends when the test closes it */ } })();
    await new Promise(done => setTimeout(done, 100));
    assert.match(events.join(''), new RegExp(`event: head[\\s\\S]*${hex('a')}`));

    const same = await (await fetch(`${url}head`, { method: 'POST', body: '{}' })).json();
    assert.deepEqual(same, { moved: false, ref: 'main', head: hex('a') });

    current = versions.get(hex('b'));
    const moved = await (await fetch(`${url}head`, { method: 'POST', body: JSON.stringify({}) })).json();
    assert.deepEqual(moved, { moved: true, ref: 'main', head: hex('b') });
    await new Promise(done => setTimeout(done, 100));
    assert.match(events.join(''), new RegExp(`event: head[\\s\\S]*${hex('b')}`));
    const plan = await (await fetch(`${url}plan.json`)).json();
    assert.equal(plan.head, hex('b'));
    assert.equal(plan.generation, 2);
    assert.deepEqual(plan.operations.map(item => [item.op, item.segment]), [['change-segment', 'two']]);
    assert.equal((await (await fetch(`${url}preview.mp4`)).text()), 'preview');
    assert.equal((await fetch(`${url}m/m99`)).status, 404);
    await reader.cancel().catch(() => {});
    await pump;
    assert.equal(typeof follow, 'function');
  } finally { server.closeAllConnections(); server.close(); }
});

test('a page names the ref it watches: each ref has its own head, and moving one moves no other', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'player-refs-'));
  const at = { main: hex('a'), 'try/x': hex('a') };
  const edits = new Map([[hex('a'), editA], [hex('b'), editB]]);
  const reads = {
    readHead: ({ ref }) => {
      const head = ref.startsWith('1f:') ? ref : at[ref];
      return { thing: 'project_folder:p', ref, head, generation: head === hex('a') ? 1 : 2, parent: head === hex('a') ? null : hex('a'), parentEditIdentity: head === hex('a') ? null : identityOf(editA), files: {}, editIdentity: identityOf(edits.get(head)) };
    },
    readSmall: identity => Buffer.from(identity === identityOf(editA) ? editA : editB),
    startStream: async () => ({ address: identity => identity, stop() {} }),
    preparePreview: prepared(async () => { const file = join(cache, `${Math.random()}.mp4`); writeFileSync(file, 'x'); return { out: file, segments: 2, segments_reused: 2, rendered: [], flat_reused: true, bytes: 1, mbps: 0.1 }; }),
  };
  const { server, url } = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache }, reads);
  try {
    const plan = async ref => (await (await fetch(`${url}plan.json${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`)).json());
    assert.equal((await plan()).ref, 'main');
    assert.equal((await plan('try/x')).ref, 'try/x');
    at['try/x'] = hex('b');
    const moved = await (await fetch(`${url}head`, { method: 'POST', body: JSON.stringify({ ref: 'try/x' }) })).json();
    assert.deepEqual(moved, { moved: true, ref: 'try/x', head: hex('b') });
    assert.equal((await plan('try/x')).head, hex('b'));
    assert.equal((await plan()).head, hex('a'));
  } finally { server.closeAllConnections(); server.close(); }
});

test('a page is told a head\'s pieces before any renders, and is served each piece of the line\'s own head', { timeout: 60000 }, async () => {
  const cache = mkdtempSync(join(tmpdir(), 'player-pieces-'));
  const picture = join(cache, 'one.mp4');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=270x480:rate=30:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', picture]);
  const asked = [];
  let finishes = 0;
  const reads = {
    readHead: ({ ref }) => ({ thing: 'project_folder:p', ref, head: hex('a'), generation: 1, parent: null, parentEditIdentity: null, files: {}, editIdentity: identityOf(editA) }),
    readSmall: () => Buffer.from(editA),
    startStream: async () => ({ address: identity => identity, stop() {} }),
    preparePreview: async () => ({
      seconds: 2, pieces: [{ id: 'one', key: 'k1', start: 0, seconds: 1 }, { id: 'two', key: 'k2', start: 1, seconds: 1 }], sound: null, used: [],
      segment: async index => { asked.push(index); return picture; },
      soundFile: async () => { throw new Error('no sound'); },
      finish: async () => { finishes++; return { out: picture, segments: 2, segments_reused: 2, rendered: [], flat_reused: true, bytes: 1, mbps: 0.1 }; },
    }),
  };
  const { server, url } = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache }, reads);
  try {
    const plan = await (await fetch(`${url}plan.json`)).json();
    assert.deepEqual(plan.pieces, [{ key: 'k1', start: 0, seconds: 1 }, { key: 'k2', start: 1, seconds: 1 }]);
    assert.equal(plan.sound, false);
    const piece = await fetch(`${url}piece.mp4?head=${hex('a')}&key=k2`);
    assert.equal(piece.status, 200);
    assert.ok(Buffer.from(await piece.arrayBuffer()).includes(Buffer.from('moof')));
    assert.deepEqual(asked, [1], 'only the piece asked for');
    assert.equal((await fetch(`${url}piece.mp4?head=${hex('b')}&key=k2`)).status, 409, 'a head the line is not at');
    assert.equal((await fetch(`${url}piece.mp4?head=${hex('a')}&key=nope`)).status, 404, 'a key that is not a piece of the head');
    assert.equal((await fetch(`${url}sound.mp4?head=${hex('a')}`)).status, 404, 'a head with no sound');
    assert.equal(finishes, 1, 'the flat file is made once');
  } finally { server.closeAllConnections(); server.close(); }
});

test('the player hears a ref move from the database, swaps only that ref, and reads again after a lost connection', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'player-hear-'));
  const at = { main: hex('a'), 'try/x': hex('a') };
  const edits = new Map([[hex('a'), editA], [hex('b'), editB]]);
  const asked = [];
  let rows = [];
  let heard = null;
  const reads = {
    readHead: ({ ref }) => {
      const head = ref.startsWith('1f:') ? ref : at[ref];
      return { thing: 'project_folder:p', ref, head, generation: head === hex('a') ? 1 : 2, parent: head === hex('a') ? null : hex('a'), parentEditIdentity: head === hex('a') ? null : identityOf(editA), files: {}, editIdentity: identityOf(edits.get(head)) };
    },
    readSmall: identity => Buffer.from(identity === identityOf(editA) ? editA : editB),
    startStream: async () => ({ address: identity => identity, stop() {} }),
    preparePreview: prepared(async () => { const file = join(cache, `${Math.random()}.mp4`); writeFileSync(file, 'x'); return { out: file, segments: 2, segments_reused: 2, rendered: [], flat_reused: true, bytes: 1, mbps: 0.1 }; }),
    // The move's read answers the moved refs and, for each open line a ref of it moved, the head it is at now (readMovedHeads).
    ask: async (database, sql, params) => {
      asked.push({ sql, params });
      if (/max\(position\)/.test(sql)) return [{ top: 10 }];
      const open = params[1].map((thing, index) => ({ thing, ref: params[2][index], shown: params[3][index] }));
      const heads = open.filter(line => rows.some(row => row.source === `ref:${line.thing}#${line.ref}` && row.ref === line.ref) && at[line.ref] !== line.shown)
        .map(line => ({ kind: 'head', thing: line.thing, ref: line.ref, id: at[line.ref] }));
      return [...rows.map(row => ({ kind: 'moved', ...row })), ...heads];
    },
    listen: handlers => { heard = handlers; return { stop() { heard.stopped = true; } }; },
  };
  const { server, url } = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache }, reads);
  const head = async ref => (await (await fetch(`${url}plan.json?ref=${encodeURIComponent(ref)}`)).json()).head;
  try {
    assert.equal(await head('try/x'), hex('a'));
    await heard.onOpen();

    // A move of an open ref, announced by its position, swaps that ref and no other.
    at['try/x'] = hex('b');
    rows = [{ position: 11, ref: 'try/x', source: 'ref:project_folder:p#try/x' }];
    await heard.onNotify(11);
    assert.equal(await head('try/x'), hex('b'));
    assert.equal(await head('main'), hex('a'));
    const asking = asked.at(-1);
    assert.match(asking.sql, /place' = 'refs'/);
    assert.match(asking.sql, /like 'ref:project_folder:%'/);
    assert.deepEqual(asking.params[2].slice().sort(), ['main', 'try/x'], 'every open line is asked for its head in the same read');
    assert.equal(asked.filter(one => !/max\(position\)/.test(one.sql)).length, 1, 'one read for the move');

    // A ref no page watches, the same ref name on another piece, and a notice that names no ref, move nothing.
    rows = [{ position: 12, ref: 'try/nobody-watches', source: 'ref:project_folder:p#try/nobody-watches' }];
    await heard.onNotify(12);
    at['try/x'] = hex('a');
    rows = [{ position: 12, ref: 'try/x', source: 'ref:project_folder:other#try/x' }];
    await heard.onNotify(12);
    assert.equal(await head('try/x'), hex('b'), 'a move of another piece\'s ref of the same name moves nothing here');
    await heard.onNotify(12);
    rows = [];
    await heard.onNotify(13);
    assert.equal(await head('main'), hex('a'));

    // The connection was lost and main moved while nothing listened: the next LISTEN reads every open ref once.
    at.main = hex('b');
    await heard.onOpen();
    assert.equal(await head('main'), hex('b'));
  } finally { server.closeAllConnections(); server.close(); }
  await new Promise(done => setTimeout(done, 50));
  assert.equal(heard.stopped, true);
});

test('the row listener listens again after the connection is lost, and says when each LISTEN is in force', async () => {
  const { listenForRows } = await import('../do-work/row-listener.mjs');
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const children = [];
  const start = () => { const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {}; children.push(child); return child; };
  const seen = [];
  const listener = listenForRows({ database: 'd', onOpen: () => seen.push('open'), onNotify: position => seen.push(`notify ${position}`), onTrouble: error => seen.push(`trouble ${error.message.slice(0, 22)}`) }, start);
  children[0].stdout.write('{"listening": true}\n{"channel": "row_changes", "payload": "4112"}\nnot json\n');
  await new Promise(done => setTimeout(done, 50));
  children[0].emit('exit', 1);
  await new Promise(done => setTimeout(done, 1100));
  assert.equal(children.length, 2);
  children[1].stdout.write('{"listening": true}\n');
  await new Promise(done => setTimeout(done, 50));
  listener.stop();
  assert.deepEqual(seen, ['open', 'notify 4112', 'trouble The row listener stopp', 'open']);
  assert.throws(() => listenForRows({ database: 'a b' }, start), /Name the database/);
});

test('the page lists every line of the piece and the versions of the line it is on, kept until a ref moves, and a version id opens as its own line', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'player-pick-'));
  const asked = [];
  let lines = [{ ref: 'main', head: hex('a'), generation: 21, label: 'v30' }, { ref: 'try/v31-federer', head: hex('b'), generation: 22, label: null }];
  let notify = null;
  const reads = {
    readHead: ({ ref }) => ({ thing: 'project_folder:p', ref, head: ref.startsWith('1f:') ? ref : hex('a'), generation: 1, parent: null, parentEditIdentity: null, files: {}, editIdentity: identityOf(editA) }),
    readSmall: () => Buffer.from(editA),
    startStream: async () => ({ address: identity => identity, stop() {} }),
    preparePreview: prepared(async () => { const file = join(cache, `${Math.random()}.mp4`); writeFileSync(file, 'x'); return { out: file, segments: 2, segments_reused: 2, rendered: [], flat_reused: true, bytes: 1, mbps: 0.1 }; }),
    listen: ({ onNotify }) => { notify = onNotify; return { stop() {} }; },
    ask: async (database, sql, params) => {
      if (/max\(position\)/.test(sql)) return [{ top: 5 }];
      if (/from row_changes/.test(sql)) return [{ position: 6, ref: 'try/v31-gap', source: 'ref:project_folder:p#try/v31-gap' }];
      asked.push({ sql, params });
      if (/from ref_heads/.test(sql)) return lines;
      assert.deepEqual(params, ['project_folder:p', params[1]]);
      return params[1] === hex('b')
        ? [{ id: hex('b'), generation: 22, label: null, made_by: 'x', made_at: '2026-12-09T22:00:00Z' }, { id: hex('a'), generation: 21, label: 'v30', made_by: 'x', made_at: '2026-12-09T20:00:00Z' }]
        : [{ id: hex('a'), generation: 21, label: 'v30', made_by: 'x', made_at: '2026-12-09T20:00:00Z' }];
    },
  };
  const { server, url } = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache }, reads);
  const choicesAt = async query => (await (await fetch(`${url}versions.json${query}`)).json());
  try {
    const main = await choicesAt('');
    assert.deepEqual(main.refs.map(item => item.ref), ['main', 'try/v31-federer']);
    assert.deepEqual(main.versions.map(item => item.label), ['v30']);
    const federer = await choicesAt(`?ref=${encodeURIComponent('try/v31-federer')}`);
    assert.deepEqual(federer.versions.map(item => item.id), [hex('b'), hex('a')]);
    assert.equal((await choicesAt(`?ref=${encodeURIComponent(hex('b'))}`)).versions.length, 2);
    assert.deepEqual((await choicesAt('?ref=no/such/line')).versions, []);
    await choicesAt('');
    assert.equal(asked.filter(item => /from ref_heads/.test(item.sql)).length, 1, 'the lines are read once until a ref moves');
    assert.equal(asked.filter(item => /recursive/.test(item.sql)).length, 2, 'each head\'s versions are read once');
    // A ref of the piece moves: every open page is told, and the lines are read again.
    const events = await fetch(`${url}events`);
    const reader = events.body.getReader();
    await reader.read();
    lines = [...lines, { ref: 'try/v31-gap', head: hex('c'), generation: 23, label: null }];
    await notify(6);
    const heard = new TextDecoder().decode((await reader.read()).value);
    assert.match(heard, /event: choices/);
    assert.deepEqual((await choicesAt('')).refs.map(item => item.ref), ['main', 'try/v31-federer', 'try/v31-gap']);
    await reader.cancel();
    assert.equal((await (await fetch(`${url}plan.json?ref=${encodeURIComponent(hex('c'))}`)).json()).head, hex('c'));
  } finally { server.closeAllConnections(); server.close(); }
});

test('small files are read through the open Files stream, one local read each, and a large one is refused', async () => {
  const { readSmallFromStream, SMALL_BYTES } = await import('../do-work/files-road.mjs');
  const { createServer } = await import('node:http');
  const body = Buffer.from('{"spine":{}}');
  const server = createServer((request, response) => {
    if (request.url.endsWith(hex('9'))) { response.writeHead(403, { 'x-files-refusal': 'caller_not_released' }); response.end(); return; }
    if (request.url.endsWith(hex('8'))) { response.writeHead(200, { 'content-length': String(SMALL_BYTES + 1) }); response.end(); return; }
    response.writeHead(200, { 'content-length': String(body.length) });
    response.end(body);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const stream = { address: identity => `http://127.0.0.1:${server.address().port}/x/${identity}` };
  try {
    assert.deepEqual(await readSmallFromStream(hex('1'), stream), body);
    await assert.rejects(readSmallFromStream(hex('9'), stream), /refused .* 403 caller_not_released/);
    await assert.rejects(readSmallFromStream(hex('8'), stream), /is streamed, not read whole/);
    await assert.rejects(readSmallFromStream('nope', stream), /A Files identity is 1f:/);
  } finally { server.closeAllConnections(); server.close(); }
});

test('parity reads the last SSIM summary of a span, and a span it cannot read is a failure, never a skip', async () => {
  const { parseSsim, spanSimilarity, checkParity, SSIM_THRESHOLD } = await import('../do-work/parity-check.mjs');
  assert.equal(parseSsim('x\n[Parsed_ssim_3 @ 0x1] SSIM Y:0.9 U:0.9 V:0.9 All:0.912345 (10.5)\n'), 0.912345);
  assert.equal(parseSsim('[Parsed_ssim_3] SSIM All:0.5 (3)\n[Parsed_ssim_3] SSIM All:0.987654 (19)\n'), 0.987654);
  assert.equal(parseSsim('no summary here'), null);
  const asked = [];
  const run = (program, args) => { asked.push(args.join(' ')); return { stderr: 'SSIM Y:1 U:1 V:1 All:0.99 (20)' }; };
  assert.equal(spanSimilarity('a.mp4', 'b.mp4', 3, 2, run), 0.99);
  assert.match(asked[0], /trim=start=3:end=5/);
  assert.equal(SSIM_THRESHOLD, 0.97);
  await assert.rejects(checkParity({ head: hex('a'), preview: 'p.mp4', plan: { segments: [] }, recipe: { edit: JSON.parse(editA), root: '.', resolveFile: () => null } }, { cache: mkdtempSync(join(tmpdir(), 'parity-')), swap: ['nope', 'one'] }), /has no segment nope/);
});

test('the cache is kept inside its budget by removing the least recently played files, never one a page plays', async () => {
  const { evictToBudget, touchPlayed, cacheFiles } = await import('../do-work/cache-budget.mjs');
  const { linkSync, utimesSync, existsSync } = await import('node:fs');
  const folder = mkdtempSync(join(tmpdir(), 'cache-budget-'));
  const make = (name, bytes, ageSeconds) => { const path = join(folder, name); writeFileSync(path, Buffer.alloc(bytes, 1)); const when = new Date(Date.now() - ageSeconds * 1000); utimesSync(path, when, when); return path; };
  const oldest = make('oldest.mp4', 400, 500);
  const middle = make('middle.mp4', 400, 300);
  const playing = make('playing.mp4', 400, 900);
  const newest = make('newest.mp4', 400, 10);
  const table = make('table.cube', 300, 1000);
  linkSync(table, join(folder, 'table-link.cube'));
  assert.equal(cacheFiles(folder).reduce((sum, file) => sum + file.bytes, 0), 400 * 4 + 300, 'a hard link is counted once');

  const result = evictToBudget({ folder, budgetBytes: 1100, protect: new Set([playing]) });
  assert.equal(result.met, true);
  assert.deepEqual(result.evicted.map(item => item.path), [oldest, middle].slice(0, result.evicted.length), 'the oldest played go first');
  assert.equal(existsSync(playing), true, 'a file a page plays is kept however old');
  assert.equal(existsSync(table), true, 'a file with another name is not a candidate');
  assert.equal(existsSync(newest), true);

  // Playing a file makes it the most recent, so it outlives a file that was written after it.
  const first = make('first.mp4', 400, 200);
  const second = make('second.mp4', 400, 100);
  touchPlayed([first]);
  const again = evictToBudget({ folder, budgetBytes: 1500, protect: new Set([playing]) });
  assert.equal(existsSync(first), true, 'the file just played outlives an older one');
  assert.equal(existsSync(second), false, 'the one played longer ago went instead');
  assert.equal(again.met, true);

  // When the protected files alone are over the budget, it is reported as not met and nothing protected is removed.
  const stuck = evictToBudget({ folder, budgetBytes: 10, protect: new Set([playing, first]) });
  assert.equal(stuck.met, false);
  assert.equal(existsSync(playing) && existsSync(first), true);
  assert.throws(() => evictToBudget({ folder, budgetBytes: -1 }), /budget is a number of bytes/);
});

test('a new head is refused, and the reason read back, when the files pages play are over the cache budget by themselves', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'player-budget-'));
  const reads = {
    readHead: ({ ref }) => ({ thing: 'project_folder:p', ref, head: hex('a'), generation: 1, parent: null, parentEditIdentity: null, files: {}, editIdentity: identityOf(editA) }),
    readSmall: () => Buffer.from(editA),
    startStream: async () => ({ address: identity => identity, stop() {} }),
    preparePreview: prepared(async () => { const file = join(cache, `${Math.random()}.mp4`); writeFileSync(file, Buffer.alloc(50, 1)); return { out: file, files_used: [file], segments: 2, segments_reused: 2, rendered: [], flat_reused: true, bytes: 50, mbps: 0.1 }; }),
  };
  // 20 bytes of budget, and the one open page plays a 50-byte file: nothing can be evicted to make room.
  const { server, url } = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache, budgetBytes: 20 }, reads);
  try {
    assert.equal((await fetch(`${url}plan.json`)).status, 200, 'the open page keeps playing');
    const refused = await fetch(`${url}plan.json?ref=try/new`);
    assert.equal(refused.status, 500);
    assert.match((await refused.json()).error, /holds 0\.0 MB that open pages are playing, over its 0 MB budget, so a new head is refused/);
  } finally { server.closeAllConnections(); server.close(); }
});

test('narration placements are made as stems only when none ducks and nothing but narration is in the graph', async () => {
  const { independentPlacements } = await import('../do-work/preview-segments.mjs');
  const row = { artifact: 'a.wav', start: 0 };
  assert.equal(independentPlacements({ narration: [row, { ...row, start: 2 }] }), true);
  assert.equal(independentPlacements({ narration: [row] }), false, 'one placement is one mix already');
  assert.equal(independentPlacements({ narration: [row, { ...row, duck: true }] }), false, 'a ducked placement is keyed by the others');
  assert.equal(independentPlacements({ narration: [row, row], music_bed: { artifact: 'm.wav' } }), false);
});

test('the player opens one Files stream and names the recordings of each later head to it', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'player-stream-'));
  const at = { main: hex('a'), 'try/x': hex('b') };
  const edits = new Map([[hex('a'), editA], [hex('b'), editB]]);
  const started = [], admitted = [];
  let stopped = 0;
  const reads = {
    readHead: ({ ref }) => {
      const head = ref.startsWith('1f:') ? ref : at[ref];
      return { thing: 'project_folder:p', ref, head, generation: head === hex('a') ? 1 : 2, parent: null, parentEditIdentity: null, files: {}, editIdentity: identityOf(edits.get(head)) };
    },
    readSmall: identity => Buffer.from(identity === identityOf(editA) ? editA : editB),
    startStream: async identities => { started.push(identities); return { address: identity => identity, admit: more => admitted.push(more), alive: () => true, stop() { stopped += 1; } }; },
    preparePreview: prepared(async () => { const file = join(cache, `${Math.random()}.mp4`); writeFileSync(file, 'x'); return { out: file, segments: 2, segments_reused: 2, rendered: [], flat_reused: true, bytes: 1, mbps: 0.1 }; }),
  };
  const { server, url } = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache }, reads);
  try {
    await fetch(`${url}plan.json?ref=try%2Fx`);
    await fetch(`${url}head`, { method: 'POST', body: JSON.stringify({ ref: 'try/x', head: hex('b') }) });
    assert.equal(started.length, 1, 'one stream for every head');
    assert.deepEqual(admitted.at(-1), [identityOf(editB)]);
    assert.equal(stopped, 0, 'a head that is replaced does not stop the stream');
  } finally { server.closeAllConnections(); server.close(); }
  await new Promise(done => setTimeout(done, 50));
  assert.equal(stopped, 1, 'the stream stops with the player');
});

test('the Export route starts the accept workflow for the piece and the version asked, and reads the run back; it renders nothing', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'player-export-'));
  const started = [];
  const runId = '1796000000-1-workflow_accept-a-version-and-render-its-final';
  let stages = [{ piece: 'p', title: 'project_folder:p', head: hex('a'), generation: 1, done: false, checking: false }];
  let heard = null;
  const reads = {
    readHead: ({ ref }) => ({ thing: 'project_folder:p', ref, head: hex('a'), generation: 1, parent: null, parentEditIdentity: null, files: {}, editIdentity: identityOf(editA) }),
    readSmall: () => Buffer.from(editA),
    startStream: async () => ({ address: identity => identity, stop() {} }),
    preparePreview: prepared(async () => { const file = join(cache, `${Math.random()}.mp4`); writeFileSync(file, 'x'); return { out: file, segments: 2, segments_reused: 2, rendered: [], flat_reused: true, bytes: 1, mbps: 0.1 }; }),
    ask: async (database, sql) => (/max\(position\)/.test(sql) ? [{ top: 0 }] : /from row_changes/.test(sql) ? [{ position: 1, ref: 'release/accepted/aaaaaaaa', source: 'ref:project_folder:p#release/accepted/aaaaaaaa' }] : /release\/accepted/.test(sql) ? stages : []),
    listen: handlers => { heard = handlers; return { stop() {} }; },
    exporter: {
      start: async input => { started.push(input); return { run: runId }; },
      status: async run => {
        if (run !== runId) throw new Error('This player did not start that export.');
        return { run, status: 'paused', waiting: ['render'], failed: [], link: null };
      },
    },
  };
  const { server, url } = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache }, reads);
  try {
    // Only an approved piece is exported: one that is not done is refused, and nothing starts.
    const early = await fetch(`${url}export?ref=${encodeURIComponent(hex('a'))}`, { method: 'POST' });
    assert.equal(early.status, 409);
    assert.deepEqual(started, []);
    // The piece is accepted (its ref moves): the home list is read again once, and Export starts.
    stages = [{ ...stages[0], done: true }];
    await heard.onNotify(1);
    const run = await (await fetch(`${url}export?ref=${encodeURIComponent(hex('a'))}`, { method: 'POST' })).json();
    assert.deepEqual(started, [{ database: 'd', piece: 'p', ref: hex('a') }]);
    const refused = await fetch(`${url}export.json?run=1796000000-2-workflow_make-one-piece-edit`);
    assert.equal(refused.status, 500);
    assert.deepEqual(await refused.json(), { error: 'This player did not start that export.' });
    const now = await (await fetch(`${url}export.json?run=${run.run}`)).json();
    assert.deepEqual({ status: now.status, waiting: now.waiting }, { status: 'paused', waiting: ['render'] });
    assert.equal((await fetch(`${url}export.json?run=${encodeURIComponent('../etc')}`)).status, 400, 'a run id is the id of a run, never a path');
    assert.equal((await fetch(`${url}export`)).status, 404, 'a GET starts nothing');
  } finally { server.closeAllConnections(); server.close(); }
});

test('an export run is read for the page: its step, its failures and the share link it made', async () => {
  const { exportStatus, workflowExporter, EXPORT_WORKFLOW } = await import('../do-work/exporter.mjs');
  assert.deepEqual(exportStatus({ run: '/x/runs/1-2-w', status: 'paused', waiting: [{ step: 'render' }], failed: [] }), { run: '1-2-w', status: 'paused', waiting: ['render'], failed: [], link: null });
  assert.deepEqual(exportStatus({ run: '/x/runs/1-2-w', status: 'failed', failed: [{ step: 'keep', error: 'refused' }] }).failed, ['keep: refused']);
  const run = '/x/runs/1-2-workflow_accept-a-version-and-render-its-final';
  const input = { database: 'd', piece: 'p', ref: hex('a') };
  const url = 'https://example.test/share/abcd/key';
  const share = { result: { structuredContent: { url } } };
  let status = 'paused';
  const calls = [];
  const exporter = workflowExporter({ database: 'd', piece: 'p', call: async (_program, args) => {
    calls.push(args);
    if (args[0] === 'start') return `run ${run}\n`;
    if (args[0] === 'runs') return JSON.stringify({ run, workflow: EXPORT_WORKFLOW, status, waiting: [], failed: [], answered: { share: '2026-12-10T12:00:00Z' } });
    return JSON.stringify({ workflow: EXPORT_WORKFLOW, input, answers: { selected: { share: { answer: share } } } });
  } });
  await assert.rejects(exporter.start({ ref: 'main' }), /exact version/);
  await assert.rejects(exporter.status('1-2-other'), /did not start/);
  const started = await exporter.start({ ref: input.ref });
  assert.equal((await exporter.status(started.run)).link, null);
  assert.deepEqual(calls.map(args => args[0]), ['start', 'runs'], 'a running export needs only status');
  status = 'completed';
  assert.equal((await exporter.status(started.run)).link, url);
  assert.deepEqual(JSON.parse(calls.at(-1)[2]), { sections: ['input'], limit: 1, answers: ['share'] });
  input.ref = hex('b');
  await assert.rejects(exporter.status(started.run), /different version/);
  assert.equal(exportStatus({ status: 'completed' }, { url: 'https://example.test/help' }).link, null);
});

test('each piece reads under its own label and keeps its own cache beside the started piece\'s', () => {
  const first = readLabel('part-4');
  assert.equal(labelOfPiece('part-4', undefined), first);
  assert.equal(labelOfPiece('part-4', `${readLabel('part-3')}:sm5,${first}:home`), `${first}:home`);
  assert.equal(labelOfPiece('part-4', `${readLabel('part-40')}:x`), first, 'a label of a piece whose name only starts the same is not this piece\'s');
  assert.equal(cacheOfPiece({ piece: 'part-3', cache: '/w/.git/scratch/part-3/preview-cache' }, 'part-3'), '/w/.git/scratch/part-3/preview-cache');
  assert.equal(cacheOfPiece({ piece: 'part-3', cache: '/w/.git/scratch/part-3/preview-cache' }, 'part-4'), '/w/.git/scratch/part-4/preview-cache');
  assert.throws(() => cacheOfPiece({ piece: 'part-3', cache: '/tmp/somewhere' }, 'part-4'), /Only part-3 can be played/);
});

test('the home list is every piece in stage order, done first, then in progress, then being checked, each with one short name', () => {
  const rows = [
    { piece: 'c', title: 'project_folder:c', head: hex('c'), generation: '3', made_at: '3', done: false, checking: true },
    { piece: 'part-1-series', title: 'project_folder:part-1-series', head: hex('a'), generation: '9', made_at: '2', done: false, checking: false },
    { piece: 'six', title: 'Six Forehand Tips', head: hex('b'), generation: '7', made_at: '1', done: true, checking: true },
  ];
  assert.deepEqual(piecesOfRows(rows).map(item => [item.piece, item.stage, item.name]),
    [['six', 'done', 'Six Forehand Tips'], ['part-1-series', 'working', 'Part 1 series'], ['c', 'checking', 'C']]);
  assert.equal(nameOfPiece({ piece: 'x', title: 'project_folder:x' }), 'X');
});

test('one server shows every piece: the bare address is home, a named piece plays from its own cache and label, and the list is read once until a ref moves', async () => {
  const root = mkdtempSync(join(tmpdir(), 'player-home-'));
  const cache = join(root, 'p', 'preview-cache');
  const loads = [];
  let asks = 0;
  let notify = null;
  const reads = {
    readHead: ({ piece, ref }) => {
      if (piece === 'broken') throw new Error('project_folder:broken has no version at main.');
      return { thing: `project_folder:${piece}`, ref, head: hex(piece === 'p' ? 'a' : 'b'), generation: 1, parent: null, parentEditIdentity: null, files: {}, editIdentity: identityOf(editA) };
    },
    readSmall: () => Buffer.from(editA),
    startStream: async (identities, label) => ({ address: identity => identity, stop() {}, label }),
    preparePreview: prepared(async ({ cache: folder }) => { loads.push(folder); const file = join(folder, `${loads.length}.mp4`); writeFileSync(file, 'x'); return { out: file, segments: 2, segments_reused: 2, rendered: [], flat_reused: true, bytes: 1, mbps: 0.1 }; }),
    listen: ({ onNotify }) => { notify = onNotify; return { stop() {} }; },
    ask: async (database, sql) => {
      if (/max\(position\)/.test(sql)) return [{ top: 0 }];
      if (/from row_changes/.test(sql)) return [{ position: 2, ref: 'main', source: 'ref:project_folder:q#main' }];
      asks += 1;
      return [{ piece: 'q', title: 'Q piece', head: hex('b'), generation: 2, made_at: '2', done: true, checking: false },
        { piece: 'p', title: 'project_folder:p', head: hex('a'), generation: 1, made_at: '1', done: false, checking: false }];
    },
  };
  const { server, url } = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache }, reads);
  try {
    const page = await (await fetch(url)).text();
    assert.match(page, /id="home"/);
    const home = await (await fetch(`${url}home.json`)).json();
    assert.deepEqual(home.pieces.map(item => [item.piece, item.stage, item.name]), [['q', 'done', 'Q piece'], ['p', 'working', 'P']]);
    await fetch(`${url}home.json`);
    assert.equal(asks, 1, 'the home list is read once until a ref moves');
    // The started piece still answers with no piece named (a page opened at ?ref=, the keep check's plan.json).
    assert.equal((await (await fetch(`${url}plan.json`)).json()).piece, 'project_folder:p');
    const other = await (await fetch(`${url}plan.json?piece=q`)).json();
    assert.equal(other.piece, 'project_folder:q');
    assert.equal(loads.at(-1), join(root, 'q', 'preview-cache'), 'another piece keeps its own cache beside the started one');
    assert.equal((await fetch(`${url}preview.mp4?piece=q`)).status, 200);
    // A piece that cannot load answers its reason, and is not loaded again on every ask.
    const broken = await fetch(`${url}preview.mp4?piece=broken`);
    assert.equal(broken.status, 500);
    assert.match((await broken.json()).error, /no version at main/);
    assert.equal((await fetch(`${url}plan.json?piece=..%2Fx`)).status, 500, 'a piece name is never a path');
    // A ref of any piece moves: the home list is read again.
    await notify(2);
    await fetch(`${url}home.json`);
    assert.equal(asks, 2);
  } finally { server.closeAllConnections(); server.close(); }
});

test('a home tile plays only a preview already made for its head: it never renders and never reads Files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'player-tile-'));
  const cache = join(root, 'p', 'preview-cache');
  const other = join(root, 'q', 'preview-cache');
  const loads = [];
  const reads = {
    readHead: ({ piece, ref }) => ({ thing: `project_folder:${piece}`, ref, head: hex(piece === 'p' ? 'a' : 'b'), generation: 1, parent: null, parentEditIdentity: null, files: {}, editIdentity: identityOf(editA) }),
    readSmall: () => Buffer.from(editA),
    startStream: async () => ({ address: identity => identity, stop() {} }),
    preparePreview: prepared(async ({ cache: folder }) => { loads.push(folder); const file = join(folder, `flat-1f-${String(loads.length).repeat(64).slice(0, 64)}.mp4`); writeFileSync(file, 'picture'); return { out: file, segments: 1, segments_reused: 1, rendered: [], flat_reused: true, bytes: 7, mbps: 0.1 }; }),
  };
  const { server, url } = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache }, reads);
  try {
    // The started piece was loaded, so its head's preview is named in its cache and the tile plays it.
    assert.equal((await fetch(`${url}tile.mp4?head=${hex('a')}`)).status, 200);
    // Another piece that nobody opened has no preview: the tile is refused, and nothing is loaded or rendered for it.
    const before = loads.length;
    assert.equal((await fetch(`${url}tile.mp4?piece=q&head=${hex('b')}`)).status, 404);
    assert.equal(loads.length, before);
    // An edit run's preview, named by its made-from record, is a tile's too.
    mkdirSync(other, { recursive: true });
    const made = join(other, `flat-1f-${'c'.repeat(64)}.mp4`);
    writeFileSync(made, 'made by the edit run');
    writeFileSync(`${made}.made-from.json`, JSON.stringify({ version: hex('b') }));
    const tile = await fetch(`${url}tile.mp4?piece=q&head=${hex('b')}`);
    assert.equal(tile.status, 200);
    assert.equal(await tile.text(), 'made by the edit run');
    assert.equal(loads.length, before);
    assert.equal(keptPreviewOf(other, 'not a head'), null);
    notePreviewOf(other, hex('d'), '/elsewhere/flat-1f-x.mp4');
    assert.equal(keptPreviewOf(other, hex('d')), null, 'a preview outside the piece\'s cache is never named');
  } finally { server.closeAllConnections(); server.close(); }
});

test('a piece whose final is kept is done, and its final is relayed from the Files stream by the range asked, never rendered', async () => {
  assert.deepEqual(piecesOfRows([{ piece: 'four', title: 'project_folder:four', head: hex('a'), generation: 4, made_at: '1', done: false, checking: false, final: hex('f') }]).map(item => [item.stage, item.final]), [['done', hex('f')]]);
  assert.equal(piecesOfRows([{ piece: 'x', title: 'x', head: hex('a'), generation: 1, made_at: '1', done: false, checking: false, final: 'not an identity' }])[0].stage, 'working');
  const { createServer } = await import('node:http');
  const bytes = Buffer.from('0123456789');
  const ranges = [];
  const files = createServer((request, response) => {
    ranges.push(request.headers.range ?? null);
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(request.headers.range ?? 'bytes=0-9');
    response.writeHead(206, { 'content-range': `bytes ${start}-${end}/10`, 'content-length': Number(end) - Number(start) + 1 });
    response.end(bytes.subarray(Number(start), Number(end) + 1));
  }).listen(0, '127.0.0.1');
  await new Promise(done => files.once('listening', done));
  const root = mkdtempSync(join(tmpdir(), 'player-final-'));
  const labels = [];
  const loads = [];
  const reads = {
    readHead: ({ piece, ref }) => ({ thing: `project_folder:${piece}`, ref, head: hex('a'), generation: 1, parent: null, parentEditIdentity: null, files: {}, editIdentity: identityOf(editA) }),
    readSmall: () => Buffer.from(editA),
    startStream: async (identities, label) => { labels.push(label); return { address: identity => `http://127.0.0.1:${files.address().port}/${identity}`, stop() {} }; },
    preparePreview: prepared(async ({ cache: folder }) => { loads.push(folder); const file = join(folder, `flat-1f-${'e'.repeat(64)}.mp4`); writeFileSync(file, 'x'); return { out: file, segments: 1, segments_reused: 1, rendered: [], flat_reused: true, bytes: 1, mbps: 0.1 }; }),
    ask: async () => [{ piece: 'four', title: 'Part 4', head: hex('b'), generation: 4, made_at: '1', done: false, checking: false, final: hex('f') }],
  };
  const { server, url } = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache: join(root, 'p', 'preview-cache') }, reads);
  try {
    const before = loads.length;
    const final = await fetch(`${url}final.mp4?piece=four`, { headers: { Range: 'bytes=2-5' } });
    assert.equal(final.status, 206);
    assert.equal(final.headers.get('content-range'), 'bytes 2-5/10');
    assert.equal(await final.text(), '2345');
    assert.deepEqual(ranges, ['bytes=2-5']);
    assert.equal(labels.at(-1), readLabel('four'), 'the final is read under the piece\'s own label');
    assert.equal(loads.length, before, 'nothing is loaded or rendered for a final');
    assert.equal((await fetch(`${url}final.mp4?piece=p`)).status, 404, 'a piece with no final has none to play');
  } finally { server.closeAllConnections(); server.close(); files.close(); }
});

test('a comment is kept as one seed naming the front door\'s person, the piece, the version and the second; without sign-in nothing is kept', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'player-feedback-'));
  const written = [];
  const reads = {
    readHead: ({ ref }) => ({ thing: 'project_folder:p', ref, head: hex('a'), generation: 1, parent: null, parentEditIdentity: null, files: {}, editIdentity: identityOf(editA) }),
    readSmall: () => Buffer.from(editA),
    startStream: async () => ({ address: identity => identity, stop() {} }),
    preparePreview: prepared(async () => { const file = join(cache, `${Math.random()}.mp4`); writeFileSync(file, 'x'); return { out: file, segments: 2, segments_reused: 2, rendered: [], flat_reused: true, bytes: 1, mbps: 0.1 }; }),
    ask: async () => [],
    listen: () => ({ stop() {} }),
    write: async (database, sql, params) => { written.push({ database, sql, params }); return [{ id: params[0], kept_at: '2026-12-11 17:00:00+00', matches: true }]; },
  };
  const send = (url, body, headers = {}) => fetch(`${url}feedback`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const comment = { client_id: '0f8e2c4a-1111-4b6e-9c3d-222233334444', piece: 'p', ref: 'main', version: hex('a'), seconds: 12.3456, words: '  the second swing is late  ' };
  const off = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache }, reads);
  try {
    assert.deepEqual(await (await fetch(`${off.url}feedback.json`)).json(), { on: false });
    assert.equal((await send(off.url, comment, { 'X-Signed-In-Email': 'reviewer-one' })).status, 404);
  } finally { off.server.closeAllConnections(); off.server.close(); }
  const { server, url } = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache, feedbackDatabase: 'owners_own_database', personHeader: 'X-Signed-In-Email' }, reads);
  try {
    assert.deepEqual(await (await fetch(`${url}feedback.json`)).json(), { on: true });
    const unsigned = await send(url, { ...comment, person: 'someone-else' });
    assert.equal(unsigned.status, 401);
    assert.equal(written.length, 0);
    assert.equal((await send(url, { ...comment, seconds: -1 }, { 'X-Signed-In-Email': 'reviewer-one' })).status, 400);
    assert.equal((await send(url, { ...comment, version: 'main' }, { 'X-Signed-In-Email': 'reviewer-one' })).status, 400);
    assert.equal((await send(url, { ...comment, words: ' ' }, { 'X-Signed-In-Email': 'reviewer-one' })).status, 400);
    assert.equal(written.length, 0);
    const kept = await send(url, comment, { 'X-Signed-In-Email': 'reviewer-one' });
    assert.equal(kept.status, 200);
    assert.deepEqual(await kept.json(), { id: `review:${comment.client_id}`, kept_at: '2026-12-11 17:00:00+00' });
    assert.equal(written.length, 1);
    const [{ database, sql, params }] = written;
    assert.equal(database, 'owners_own_database');
    assert.match(sql, /^with ins as \(insert into seeds \(id, words, came_from, at, kept_at\)/);
    assert.equal(params[0], `review:${comment.client_id}`);
    assert.equal(params[1], 'the second swing is late');
    const cameFrom = JSON.parse(params[2]);
    assert.equal(cameFrom.source, 'review-player');
    assert.equal(cameFrom.sender, 'reviewer-one');
    assert.equal(cameFrom.thing, 'project_folder:p');
    assert.equal(cameFrom.version, hex('a'));
    assert.equal(cameFrom.seconds, 12.346);
    assert.equal(cameFrom.at, params[3]);
    reads.write = async (_database, _sql, values) => [{ id: values[0], kept_at: 'earlier', matches: false }];
    const conflict = await send(url, { ...comment, words: 'different words under the same id' }, { 'X-Signed-In-Email': 'reviewer-one' });
    assert.equal(conflict.status, 409, 'an existing id is not acknowledgment of different words');
    assert.match((await conflict.json()).error, /different words/);
    reads.write = async (_database, _sql, values) => [{ id: values[0], kept_at: 'earlier' }];
    assert.equal((await send(url, comment, { 'X-Signed-In-Email': 'reviewer-one' })).status, 502, 'an unproved match is not success');
    reads.write = async () => [{ id: 'review:a-different-comment', kept_at: 'earlier', matches: true }];
    assert.equal((await send(url, comment, { 'X-Signed-In-Email': 'reviewer-one' })).status, 502, 'a different row cannot confirm this request');
  } finally { server.closeAllConnections(); server.close(); }
});

test('behind a door on another computer every request needs a session pass the sign-in signed, and a comment names the pass\'s person', async () => {
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const { passChecker, NOT_SHARED } = await import('../do-work/play-an-edit.mjs');
  const pair = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519');
  const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'k1' };
  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const pass = (payload, key = pair.privateKey, kid = 'k1') => {
    const body = `${b64({ alg: 'EdDSA', kid })}.${b64(payload)}`;
    return `Bearer ${body}.${sign(null, Buffer.from(body), key).toString('base64url')}`;
  };
  let reads = 0;
  const check = passChecker({ keys: 'https://door.example.test/api/auth/jwks', issuer: 'https://door.example.test', audience: 'https://door.example.test' }, async () => { reads++; return { keys: [jwk] }; });
  const later = Math.floor(Date.now() / 1000) + 600;
  const good = { sub: 'u1', email: 'reviewer-one', iss: 'https://door.example.test', aud: 'https://door.example.test', exp: later };
  assert.deepEqual(await check(pass(good)), { person: 'reviewer-one', subject: 'u1' });
  assert.equal(await check(pass(good, other.privateKey)), null);
  assert.equal(await check(pass({ ...good, exp: 10 })), null);
  assert.equal(await check(pass({ ...good, iss: 'https://elsewhere.test' })), null);
  assert.equal(await check(pass(good).replace('Bearer ', '')), null);
  assert.equal(await check(undefined), null);
  assert.equal(reads, 1);

  // A sign-in anyone may join: only the admitted addresses, and only once the address is proven.
  const only = passChecker({ keys: 'https://door.example.test/api/auth/jwks', issuer: 'https://door.example.test', audience: 'https://door.example.test', admit: ['Owner@Example.test'] }, async () => ({ keys: [jwk] }));
  const owner = { ...good, email: 'owner@example.test' };
  assert.deepEqual(await only(pass({ ...owner, emailVerified: true })), { person: 'owner@example.test', subject: 'u1' });
  assert.deepEqual(await only(pass({ ...owner, email_verified: true })), { person: 'owner@example.test', subject: 'u1' });
  // A valid pass of a person not admitted is signed in and refused (403), never told to sign in (401).
  const refusedOwner = { person: 'owner@example.test', subject: 'u1', granted: false };
  assert.deepEqual(await only(pass({ ...owner, emailVerified: false })), refusedOwner, 'an address typed but never proven');
  assert.deepEqual(await only(pass(owner)), refusedOwner);
  assert.deepEqual(await only(pass({ ...good, email: 'stranger@example.test', emailVerified: true })), { person: 'stranger@example.test', subject: 'u1', granted: false }, 'a proven address not admitted');
  assert.equal(await only(pass({ ...owner, emailVerified: true, iss: 'https://elsewhere.test' })), null, 'a pass the keys do not admit is not signed in');

  const cache = mkdtempSync(join(tmpdir(), 'player-pass-'));
  const written = [];
  const stand = {
    readHead: ({ ref }) => ({ thing: 'project_folder:p', ref, head: hex('a'), generation: 1, parent: null, parentEditIdentity: null, files: {}, editIdentity: identityOf(editA) }),
    readSmall: () => Buffer.from(editA),
    startStream: async () => ({ address: identity => identity, stop() {} }),
    preparePreview: prepared(async () => { const file = join(cache, `${Math.random()}.mp4`); writeFileSync(file, 'x'); return { out: file, segments: 2, segments_reused: 2, rendered: [], flat_reused: true, bytes: 1, mbps: 0.1 }; }),
    ask: async () => [], listen: () => ({ stop() {} }),
    write: async (database, sql, params) => { written.push(params); return [{ id: params[0], kept_at: 'now', matches: true }]; },
  };
  const { server, url } = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache, feedbackDatabase: 'owners_own_database', passCheck: check }, stand);
  try {
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(`${url}home.json`, { headers: { 'X-Signed-In-Email': 'someone-else' } })).status, 401);
    const signed = { Authorization: pass(good) };
    assert.equal((await fetch(url, { headers: signed })).status, 200);
    assert.deepEqual(await (await fetch(`${url}feedback.json`, { headers: signed })).json(), { on: true });
    const body = JSON.stringify({ client_id: '11112222-3333-4444-5555-666677778888', piece: 'p', version: hex('a'), seconds: 1, words: 'tighter here' });
    assert.equal((await fetch(`${url}feedback`, { method: 'POST', body })).status, 401);
    const kept = await fetch(`${url}feedback`, { method: 'POST', headers: { ...signed, 'X-Forwarded-For': '203.0.113.9' }, body });
    assert.equal(kept.status, 200);
    assert.equal(JSON.parse(written[0][2]).sender, 'reviewer-one');
    assert.equal((await fetch(`${url}head`, { method: 'POST', headers: { ...signed, 'X-Forwarded-For': '203.0.113.9' }, body: '{}' })).status, 403);
  } finally { server.closeAllConnections(); server.close(); }

  // A signed-in person the player does not admit (Dec 16 2026: the proof account on Brian's review link) is refused with
  // 403 and the plain words, on the screen access read and every other address, and reads nothing; the admitted owner plays.
  const admitting = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache, passCheck: only }, stand);
  try {
    const stranger = { Authorization: pass({ ...good, email: 'stranger@example.test', emailVerified: true }) };
    for (const path of ['', 'access.json', 'home.json', 'versions.json']) {
      const refused = await fetch(`${admitting.url}${path}`, { headers: stranger });
      assert.equal(refused.status, 403, path);
      assert.deepEqual(await refused.json(), { error: NOT_SHARED }, path);
    }
    assert.equal((await fetch(`${admitting.url}access.json`)).status, 401, 'no pass is still not signed in');
    const ownerAccess = await fetch(`${admitting.url}access.json`, { headers: { Authorization: pass({ ...owner, emailVerified: true }) } });
    assert.equal(ownerAccess.status, 200);
    assert.ok((await ownerAccess.json()).access_refs.includes('video.review'));
  } finally { admitting.server.closeAllConnections(); admitting.server.close(); }
});

test('where a version is in its making: each required check by its newest verdict, the runs that made and checked it, every version and every comment', async () => {
  assert.equal(checkState({ passed: true }), 'passed');
  assert.equal(checkState({ passed: null }), 'not-reached');
  assert.equal(checkState({ passed: false, status: 'not-run' }), 'not-run');
  assert.equal(checkState({ passed: false, status: 'failed' }), 'failed');
  assert.equal(runIdOf('/Users/x/.trillion/otfh/runs/1795574956-47809501412000-workflow_publish-swing-clips'), '1795574956-47809501412000-workflow_publish-swing-clips');
  assert.equal(runIdOf('not a run'), null);
  assert.equal(timeOfUuid7('msg_01a2623f-9e29-72c0-9562-0dda16f9b10e'), new Date(parseInt('01a2623f9e29', 16)).toISOString());
  assert.equal(timeOfUuid7('msg_01a2623f-9e29-42c0-9562-0dda16f9b10e'), null, 'only a UUIDv7 carries its time');
  assert.deepEqual(sourceMessagesOf({ source_message: 'a', follow_up_source_message: 'b', other: 'c', recovery_source_message: 3 }), ['a', 'b']);
  const asked = [];
  const ask = async (database, sql, params) => {
    asked.push({ database, sql, params });
    if (/from versions v where v.thing/.test(sql)) return [{ id: hex('b'), piece_id: 'thing:ethos:piece:p', note: { original_edit_run: '1-2-workflow_make-one-piece-edit' }, made_at: '2026-12-11T18:00:00Z' }];
    if (/piece_required_checks/.test(sql)) return [
      { check_id: 'breath-between-cuts', passed: true, run: '/x/runs/3-4-workflow_make-one-piece-checks', at: '2026-12-11T19:00:00Z' },
      { check_id: 'no-verbal-tics-kept', passed: false, status: 'not-run', run: '/x/runs/3-4-workflow_make-one-piece-checks' },
      { check_id: 'voice-and-mouth-in-sync', passed: null, run: null }];
    if (/kind = 'render'/.test(sql)) return [];
    if (/from versions where thing/.test(sql)) return [{ id: hex('a'), generation: 0, made_at: '2026-12-10T12:00:00Z', note: { source_message: 'msg_01a2623f-9e29-72c0-9562-0dda16f9b10e' } }, { id: hex('b'), generation: 1, made_at: '2026-12-11T18:00:00Z', note: {} }];
    if (/from wf_runs/.test(sql)) return params[0].map((run, index) => ({ run_id: run, workflow: 'w', status: index ? 'completed' : 'paused', started_at: '2026-12-11T17:00:00Z', updated_at: '2026-12-11T19:00:00Z' }));
    if (/from seeds/.test(sql)) return [{ id: 'review:abc12345', at: '2026-12-11T20:00:00Z', version: hex('b'), seconds: '12.5' }];
    throw new Error(`unexpected ${sql}`);
  };
  const made = await progressOf({ database: 'ethos', runsDatabase: 'runs', feedbackDatabase: 'seeds_db', piece: 'p', version: hex('b') }, ask);
  assert.deepEqual(made.checks.map(item => [item.check, item.state]), [['breath-between-cuts', 'passed'], ['no-verbal-tics-kept', 'not-run'], ['voice-and-mouth-in-sync', 'not-reached']]);
  assert.deepEqual(made.runs.map(item => item.run).sort(), ['1-2-workflow_make-one-piece-edit', '3-4-workflow_make-one-piece-checks']);
  assert.equal(asked.find(item => /from wf_runs/.test(item.sql))?.database, 'runs', 'runs are read from the runs database named');
  assert.equal(made.versions.length, 2);
  assert.deepEqual(made.feedback.map(item => [item.version, item.seconds]), [[hex('a'), null], [hex('b'), 12.5]]);
  const none = await progressOf({ database: 'ethos', piece: 'p', version: hex('b') }, ask);
  assert.deepEqual([none.runs, none.feedback.filter(item => item.id.startsWith('review:'))], [[], []], 'with no runs or feedback database named, neither is read');
  await assert.rejects(progressOf({ database: 'ethos', piece: 'p', version: hex('c') }, async () => []), /has no version/);
});

test('the page script parses: one name declared twice in a view stops the whole page', () => {
  const html = readFileSync(new URL('../do-work/player.html', import.meta.url), 'utf8');
  const script = html.split('<script type="module">')[1].split('</script>')[0];
  // The module's own top-level awaits are taken out; the rest is compiled as one async function body, as the browser compiles it.
  assert.doesNotThrow(() => new Function(`return async () => {${script.replace(/^if \(named\.piece[^\n]*$/m, '')}}`));
});

test('a tile with no preview of its head shows a still: the first clip framed as the edit frames it, else an earlier preview', async () => {
  assert.equal(stillFilterOf({ crop: { x: 1, y: 2, w: 300, h: 400 }, grade: 'lut3d=file=a.cube' }), 'crop=300:400:1:2,lut3d=file=a.cube,scale=-2:540,format=yuvj420p');
  assert.equal(stillFilterOf({}), 'scale=-2:540,format=yuvj420p');
  const folder = mkdtempSync(join(tmpdir(), 'still-'));
  try {
    assert.equal(newestPreviewOf(folder), null);
    await assert.rejects(stillOfVersion({ piece: 'p', cache: folder, ref: hex('a') }, { readHead: async () => { throw new Error('read allowance spent'); } }), /read allowance spent/, 'with no clip and no earlier preview there is no still, and the reason is kept');
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x96:d=0.2', '-pix_fmt', 'yuv420p', join(folder, `flat-${'b'.repeat(8)}.mp4`)]);
    assert.ok(newestPreviewOf(folder).endsWith(`flat-${'b'.repeat(8)}.mp4`));
    const still = await stillOfVersion({ piece: 'p', cache: folder, ref: hex('a') }, { readHead: async () => { throw new Error('read allowance spent'); } });
    assert.ok(still.endsWith(`still-1f-${'a'.repeat(64)}.jpg`) && statSync(still).size > 0);
    assert.ok(!readdirSync(folder).some(name => /\.\d+\.jpg/.test(name)), 'nothing is left under a pending name');
    assert.equal(await stillOfVersion({ cache: folder, ref: hex('a') }, {}), still, 'made once: the kept still is answered again');
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('no words under a home tile: the name is the link\'s accessible name only', () => {
  const html = readFileSync(new URL('../do-work/player.html', import.meta.url), 'utf8');
  const tile = html.split('<template id="tile">')[1].split('</template>')[0];
  assert.ok(!/<h[1-6]|class="name"/.test(tile), 'the tile template holds no visible name');
  assert.match(html, /link\.setAttribute\('aria-label', item\.name\)/);
});

test('on a computer with no engine command the edit is read through the Files stream, opened for the two edits first', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'player-no-engine-'));
  const opened = [];
  const reads = {
    readHead: ({ ref }) => ({ thing: 'project_folder:p', ref, head: hex('a'), generation: 1, parent: null, parentEditIdentity: null, files: {}, editIdentity: identityOf(editA) }),
    readSmall: () => { throw new Error('Files did not answer: '); },
    readSmallFromStream: async identity => Buffer.from(identity === identityOf(editA) ? editA : ''),
    startStream: async identities => { opened.push(identities); return { address: identity => identity, stop() {} }; },
    preparePreview: prepared(async () => { const file = join(cache, `${Math.random()}.mp4`); writeFileSync(file, 'x'); return { out: file, segments: 2, segments_reused: 2, rendered: [], flat_reused: true, bytes: 1, mbps: 0.1 }; }),
    ask: async () => [], listen: () => ({ stop() {} }),
  };
  const { server, url } = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache }, reads);
  try {
    const plan = await (await fetch(`${url}plan.json`)).json();
    assert.equal(plan.head, hex('a'));
    assert.deepEqual(opened[0], [identityOf(editA)], 'the first stream is opened for the edit alone');
  } finally { server.closeAllConnections(); server.close(); }
});

test('a piece\'s making as task-page data: the content run with its stages, the edit run under its edit stage, the checks and the comments', async () => {
  const asked = [];
  const content = '7-8-workflow_make-one-piece-of-content', edit = '1-2-workflow_make-one-piece-edit';
  const ask = async (database, sql, params) => {
    asked.push(database);
    if (/select distinct r from/.test(sql)) return [{ r: `/x/runs/${edit}` }];
    if (/from versions v where v.thing/.test(sql)) return [{ id: hex('b'), piece_id: 'thing:ethos:piece:p', note: {}, made_at: '2026-12-11T18:00:00Z' }];
    if (/piece_required_checks/.test(sql)) return [{ check_id: 'breath-between-cuts', passed: true, at: '2026-12-11T19:00:00Z' }, { check_id: 'voice-in-sync', passed: null }];
    if (/with named as/.test(sql)) {
      assert.deepEqual(params, [[edit], 'thing:ethos:piece:p', 'project_folder:p']);
      assert.match(sql, /select run_id from wf_runs where piece in \(\$2, \$3\)/, 'runs that keep their piece are found by it');
      return [{ data: {
        runs: [
          { run_id: edit, workflow: 'workflow:make-one-piece-edit', status: 'paused', waiting: ['edit#layers_iter_3/decide'], started_at: '2026-12-11T17:00:00Z', updated_at: '2026-12-11T17:30:00Z' },
          { run_id: content, workflow: 'workflow:make-one-piece-of-content', status: 'paused', waiting: ['script'], started_at: '2026-12-12T08:00:00Z', updated_at: '2026-12-12T08:30:00Z' }],
        definitions: [
          { recipe: 'workflow:make-one-piece-of-content', steps: [{ id: 'audience' }, { id: 'audience#goal' }, { id: 'script' }, { id: 'edit', config: { definition_id: 'workflow:make-one-piece-edit' } }, { id: 'checks' }] },
          { recipe: 'workflow:make-one-piece-edit', steps: [{ id: 'edit#clock' }, { id: 'edit' }, { id: 'review' }] }],
        answered: [{ run: content, step: 'audience#goal', at: '2026-12-12T08:05:00Z' }, { run: edit, step: 'edit#clock', at: '2026-12-11T17:05:00Z' }],
        statuses: [{ name: 'Done', mark: 'done', tone: null, counts_as_done: true, closed: true, place: 1 }],
      } }];
    }
    if (sql.startsWith('with scoped_tasks')) return [{ data: { tasks: [] } }];
    if (/from seeds/.test(sql)) return [{ id: 'review:abc12345', words: 'slow the swing here', at: '2026-12-11T20:00:00Z' }];
    throw new Error(`unexpected ${sql}`);
  };
  const data = await stagesOf({ database: 'ethos', runsDatabase: 'runs', feedbackDatabase: 'runs', piece: 'p', version: hex('b') }, ask);
  const byId = new Map(data.tasks.map(task => [task.id, task]));
  assert.equal(byId.get('piece:p').parent, null);
  assert.deepEqual([byId.get(`run:${content}`).parent, byId.get(`run:${content}`).status], ['piece:p', STATUS_OF.run.paused]);
  assert.deepEqual(data.tasks.filter(task => task.parent === `run:${content}`).map(task => [task.title, task.status]),
    [['audience', 'Done'], ['script', 'Waiting'], ['edit', 'Not started'], ['checks', 'Not started']], 'the content run\'s stages in its order, from its kept definition and the steps it answered');
  assert.equal(byId.get(`run:${edit}`).parent, `stage:${content}:edit`, 'the edit run sits under the content run\'s edit stage, whose step names its workflow');
  assert.deepEqual(data.tasks.filter(task => task.parent === `run:${edit}`).map(task => [task.title, task.status]), [['edit', 'Waiting'], ['review', 'Not started']]);
  assert.deepEqual([`check:${hex('b')}:breath-between-cuts`, `check:${hex('b')}:voice-in-sync`].map(id => byId.get(id).status), ['Done', 'Not started']);
  assert.equal(byId.get('comment:review:abc12345').title, 'slow the swing here');
  assert.ok(data.tasks.every(task => data.changes.some(change => change.task === task.id)), 'every task is made by a change, so both views draw it');
  assert.ok(data.tasks.every(task => task.parent === null || byId.has(task.parent)), 'every parent is in the tree');
  assert.deepEqual(data.changes.map(change => change.at), [...data.changes.map(change => change.at)].sort());
  assert.deepEqual(asked, ['ethos', 'ethos', 'ethos', 'runs', 'runs', 'runs'], 'each database is read in its own turn; scoped tasks are read after the permitted runs');
  const readCount = asked.length;
  const unavailable = await stagesOf({ database: 'ethos', piece: 'p', version: hex('b') }, ask);
  assert.deepEqual(unavailable.tasks, []);
  assert.match(unavailable.unread[0].error, /workflow progress source has not been configured/);
  assert.equal(asked.length, readCount, 'a missing runs owner is reported without guessing or reading another database');
});

test('a runs database whose wf_runs keeps no piece yet is read by the runs\' requests alone, learnt once', async () => {
  const sent = [];
  const ask = async (database, sql) => {
    if (database === 'ethos') return /from versions v where v.thing/.test(sql) ? [{ id: hex('b'), piece_id: 'thing:ethos:piece:p', note: {}, made_at: '2026-12-11T18:00:00Z' }] : [];
    if (sql.startsWith('with scoped_tasks')) return [{ data: { tasks: [] } }];
    sent.push(sql);
    if (/from wf_runs where piece in/.test(sql)) throw new Error('old-runs could not be read: column "piece" does not exist');
    return [{ data: { runs: [
      { run_id: '3-4-workflow_x', workflow: 'workflow:x', status: 'completed', waiting: [], started_at: '2026-12-11T17:00:00Z', request: 'Part (thing:ethos:piece:p) enters' },
      { run_id: '5-6-workflow_x', workflow: 'workflow:x', status: 'completed', waiting: [], started_at: '2026-12-11T17:00:00Z', request: 'Another (thing:ethos:piece:p-30) enters' }],
      definitions: [], answered: [], statuses: [] } }];
  };
  const first = await stagesOf({ database: 'ethos', runsDatabase: 'old-runs', piece: 'p', version: hex('b') }, ask);
  assert.deepEqual(first.tasks.filter(task => task.id.startsWith('run:')).map(task => task.id), ['run:3-4-workflow_x'], 'a request naming p-30 is not p\'s');
  await stagesOf({ database: 'ethos', runsDatabase: 'old-runs', piece: 'p', version: hex('b') }, ask);
  assert.deepEqual(sent.map(sql => /from wf_runs where piece in/.test(sql)), [true, false, false], 'the missing column is learnt once');
});



test('the player verdict tie chooses failure before pass at the same instant', () => {
  // The table can retain both polarities at the same timestamp; the newest
  // timestamp still takes precedence, with a failed check winning only a tie.
  assert.match(CHECKS_SQL, /order by at desc, passed asc limit 1/i);
});

test('the prompt view shows what to say next from the scripts and ideas, and only a signed-in person marks one recorded, once', async () => {
  const { PROMPTS_SQL, PROMPT_RECORDED_SQL, promptsOf } = await import('../do-work/play-an-edit.mjs');
  assert.deepEqual(promptsOf([
    { id: 'thing:a:script:one', kind: 'script', title: 'One', lines: ['Say this.', 'Then this.'] },
    { id: 'thing:a:content_idea:two', kind: 'content_idea', title: 'Two', lines: '["A hook.", null]' },
    { id: 'thing:a:script:empty', kind: 'script', title: 'Empty', lines: [null] },
  ]), [{ id: 'thing:a:script:one', kind: 'script', title: 'One', lines: ['Say this.', 'Then this.'] },
    { id: 'thing:a:content_idea:two', kind: 'content_idea', title: 'Two', lines: ['A hook.'] }]);
  const cache = mkdtempSync(join(tmpdir(), 'player-prompt-'));
  const written = [];
  const stand = {
    readHead: ({ ref }) => ({ thing: 'project_folder:p', ref, head: hex('a'), generation: 1, parent: null, parentEditIdentity: null, files: {}, editIdentity: identityOf(editA) }),
    readSmall: () => Buffer.from(editA),
    startStream: async () => ({ address: identity => identity, stop() {} }),
    preparePreview: prepared(async () => { const file = join(cache, `${Math.random()}.mp4`); writeFileSync(file, 'x'); return { out: file, segments: 2, segments_reused: 2, rendered: [], flat_reused: true, bytes: 1, mbps: 0.1 }; }),
    ask: async (database, sql) => (sql === PROMPTS_SQL ? [{ id: 'thing:a:script:one', kind: 'script', title: 'One', lines: ['Say this.'] }] : []),
    listen: () => ({ stop() {} }),
    write: async (database, sql, params) => { written.push({ database, sql, params }); return written.length === 1 ? [{ id: params[0], recorded_at: 'now' }] : []; },
  };
  const { server, url } = await startPlayer({ database: 'd', piece: 'p', ref: 'main', cache, personHeader: 'X-Person', feedbackDatabase: 'f' }, stand);
  try {
    const page = await fetch(`${url}prompt`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /id="prompt"/);
    assert.deepEqual((await (await fetch(`${url}prompts.json`)).json()).prompts.map(item => item.lines), [['Say this.']]);
    const mark = headers => fetch(`${url}prompts/recorded`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ id: 'thing:a:script:one' }) });
    assert.equal((await mark({})).status, 401, 'nobody signed in marks nothing');
    assert.equal(written.length, 0);
    const first = await mark({ 'X-Person': 'reviewer-one' });
    assert.equal(first.status, 200);
    assert.deepEqual(written[0], { database: 'd', sql: PROMPT_RECORDED_SQL, params: ['thing:a:script:one', 'reviewer-one'] });
    assert.equal((await mark({ 'X-Person': 'reviewer-one' })).status, 409, 'a prompt already recorded is not marked again');
    assert.equal((await fetch(`${url}prompts/recorded`, { method: 'POST', headers: { 'X-Person': 'reviewer-one' }, body: '{"id":"drop table"}' })).status, 400);
  } finally { server.closeAllConnections(); server.close(); }
});
