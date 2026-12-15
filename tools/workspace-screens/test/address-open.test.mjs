// tools/workspace-screens/test/address-open.test.mjs
//
// An address that names a tool's own screen opens it once that screen is offered, even when the tools' answer arrived
// after the page's first read (the first read offers no tool screen, so a fallback to Home was shown before).
import test from 'node:test';
import assert from 'node:assert/strict';
import { addressOpener } from '../web/src/workspace/address-open.mjs';
import sidebar from '../../organize-the-sidebar/part.json' with { type: 'json' };
import tours from '../../tours-screen/part.json' with { type: 'json' };
import { pickAScreenForWords } from '../../pick-a-screen-as-you-type/do-work/pick-a-screen-as-you-type.mjs';
import { catalogueRows } from '../web/src/workspace/tool-catalogue-rows.mjs';
import { routedRequests } from '../web/src/workspace/routed-open.mjs';
import { screenAt, screenOfAddress, placeOfAddress } from '../../hand-off-jobs-between-agents/src/workspace/addresses.mjs';

const home = { id: 'screen.home', route_paths: ['/'] };
const grants = { id: 'screen.grants', route_paths: ['/grants'], surface_input: { screen: 'grants' } };
const address = '/grants';
const search = '?computer=box-1&ask=abc';

test('an unfamiliar offer opens with the same inputs from a declared address and split browser fields', () => {
  const offered = {
    id: 'example.unknown', route_paths: ['/?panel=measure&unit=m'],
    route_query_on_path: { sample: 'sampleId' }, surface_input: { mode: 'read' },
  };
  const query = '?panel=measure&unit=m&sample=ice%20water&mode=write';
  const address = '/' + query;
  const open = addressOpener();
  assert.deepEqual(open([], address), []);
  const requests = open([offered], address);
  assert.deepEqual(requests, addressOpener()([offered], '/', query));
  assert.equal(requests[0].surfaceInput.sampleId, 'ice water');
  assert.equal(requests[0].surfaceInput.mode, 'read');
  assert.deepEqual(addressOpener()([], address), []);
});

test('an address opens nothing while its tool screen is not offered yet (the first read, before the tools answer)', () => {
  const opener = addressOpener();
  assert.equal(screenAt([home], address, search), null);
  assert.deepEqual(opener([home], address, search), []);
});

test('the same address opens its tool screen once that screen is offered, with the address query as its input', () => {
  const opener = addressOpener();
  opener([home], address, search);
  const requests = opener([home, grants], address, search);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].id, 'screen.grants');
  assert.equal(requests[0].surfaceInput.screen, 'grants');
  assert.equal(requests[0].surfaceInput.ask, 'abc');
  assert.equal(requests[0].surfaceInput.computer, 'box-1');
});

test('an address opens its screens only once: a later offer does not open them again', () => {
  const opener = addressOpener();
  assert.equal(opener([home, grants], address, search).length, 1);
  assert.deepEqual(opener([home, grants], address, search), []);
});

test('an address that the first read already answered is not reopened when the tools arrive', () => {
  const opener = addressOpener();
  assert.equal(opener([home, grants], address, search).length, 1);
  assert.deepEqual(opener([home], address, search), []);
});

test('the account root opens the offered Board on the requested destination after a restart', () => {
  const board = sidebar.offers.find(tool => tool.id === 'tool:screen-board');
  const rows = [home, ...catalogueRows([board])];
  const selected = board.screen.surface.id;
  for (const field of ['board_id', 'space_id']) {
    const search = '?' + field + '=a%26b&screen=board';
    const request = routedRequests(rows, '/', search);
    assert.equal(request.length, 1);
    assert.equal(request[0].id, selected);
    assert.equal(request[0].surfaceInput[field], 'a&b');
    assert.equal(request[0].surfaceInput.tool_id, board.id);
    assert.deepEqual(addressOpener()(rows, '/' + search), request);
    assert.deepEqual(addressOpener()([], '/' + search), []);
  }
  for (const extra of ['board_id=', 'space_id=%20', 'board_id=a&%62oard_id=a', 'board_id=a&space_id=b']) {
    assert.deepEqual(routedRequests(rows, '/', '?screen=board&' + extra), []);
  }
  for (const search of ['?screen=account', '?screen=board&screen=board', '?screen=board&screen=account']) {
    assert.ok(!routedRequests(rows, '/', search).some(request => request.id === selected));
  }
});

test('only an unambiguous offered destination opens, including after refusal or restart', () => {
  const board = sidebar.offers.find(tool => tool.id === 'tool:screen-board');
  const rows = catalogueRows([board]);
  const origin = 'https://example.invalid';
  for (const search of ['?board_id=', '?space_id=%20', '?board_id=a&board_id=b',
    '?%62oard_id=a&board_id=a', '?space_id=a&space_id=', '?space_id=s&board_id=b', '?board_id=b&space_id=s']) {
    const open = addressOpener();
    assert.deepEqual(open(rows, '/draw' + search), []);
    assert.deepEqual(routedRequests(rows, '/draw', search), []);
    assert.equal(placeOfAddress(rows, '/draw' + search, origin), null);
    assert.equal(screenOfAddress(rows, '/draw' + search), null);
    const good = '/draw?board_id=a%26b&tag=one&tag=two';
    const request = open(rows, good);
    assert.equal(request[0].surfaceInput.board_id, 'a&b');
    assert.equal(request[0].surfaceInput.tool_id, board.id);
    assert.deepEqual(open(rows, good), []);
    assert.deepEqual(addressOpener()(rows, good), request);
    assert.deepEqual(addressOpener()(catalogueRows([], rows), good), []);
  }
  assert.equal(routedRequests(rows, '/draw')[0].id, board.screen.surface.id);
  assert.equal(routedRequests(rows, '/draw?space_id=a')[0].surfaceInput.space_id, 'a');
  const other = [{ id: 'reader', route_paths: ['/read'], route_exclusive_inputs: ['page', 'chapter'] }];
  assert.deepEqual(routedRequests(other, '/read?page=a&chapter=b'), []);
  assert.equal(routedRequests(other, '/read?page=3')[0].surfaceInput.page, '3');
  other[0].route_query_on_path = { p: 'page' };
  assert.deepEqual(routedRequests(other, '/read?p=a&p=b'), []);
  assert.deepEqual(routedRequests(other, '/read?p=a&page=b'), []);
  assert.equal(routedRequests(other, '/read?p=3')[0].surfaceInput.page, '3');
});

import { buildSync } from 'esbuild'
import { fileURLToPath } from 'node:url'

const bundle = buildSync({ entryPoints: [fileURLToPath(new URL('../../sidebar/show/CollectionSections.ts', import.meta.url))],
  bundle: true, format: 'esm', platform: 'node', write: false })
const { buildCollectionSections } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
import { readSurfaceCollections } from '../../organize-the-sidebar/read-data/read-surface-collections.ts'
import { applyGroupOp } from '../../organize-the-sidebar/do-work/group-op-transitions.ts'
import { createListOps, addRowOps, rowMemberId, patchRowOps } from '../../organize-the-sidebar/do-work/surface-collection-ops.ts'
import { emptyGraph } from '../../ui/show/group/group-graph.ts'

test('a named list entry keeps its target on reload and disappears when its screen leaves', () => {
  const screen = { id: 'library', label: 'Library', surfaceInput: { tool_id: 'reader' },
    destination: { route_paths: ['/read'], route_exclusive_inputs: ['chapter', 'page'] } }
  const link = '/read?chapter=a%26b'
  const refs = ['library', link, '/read?page=2', '/read?chapter=', '/read?page=3&page=4',
    '/read?page=1&chapter=a', '/read?page=1&tool_id=other', '/read', '/read?other=x', 'https://other.invalid/read?page=2']
  const ops = [...createListOps('study', 'Study'), ...refs.flatMap(id => addRowOps('study', id)),
    ...patchRowOps('study', rowMemberId(link), { name: 'A and B' })]
  const graph = ops.reduce((state, op) => applyGroupOp(state, op), emptyGraph())
  const lists = readSurfaceCollections(JSON.parse(JSON.stringify({ graph })))
  const rows = (...current) => buildCollectionSections(lists, new Map(current.map(item => [item.id, item])),
    { mode: 'show-all', collapsed: {} }, false).flatMap(section => section.items)
  assert.deepEqual(rows(), [])
  const shown = rows(screen)
  assert.deepEqual(shown.map(item => item.surfaceInput), [
    { tool_id: 'reader' }, { tool_id: 'reader', chapter: 'a&b' }, { tool_id: 'reader', page: '2' },
  ])
  assert.equal(shown[1].surfaceId, 'library')
  assert.equal(shown[1].label, 'A and B')
  assert.equal(shown[1].collectionAddress, link)
  assert.deepEqual(rows({ ...screen, destination: undefined }).map(item => item.surfaceInput), [screen.surfaceInput])
  assert.deepEqual(rows(screen, { ...screen, id: 'other' }).map(item => item.surfaceInput), [screen.surfaceInput])
  assert.deepEqual(rows({ ...screen, disabled: true }).map(item => item.surfaceInput), [screen.surfaceInput])
  assert.deepEqual(rows(screen), shown)
  assert.deepEqual(screen.surfaceInput, { tool_id: 'reader' })
  assert.deepEqual(rows(), [])
})

test('screen search distinguishes a board from editing a screen and respects the offered rows', () => {
  const board = sidebar.offers.find(row => row.id === 'tool:screen-board');
  const editor = tours.offers.find(row => row.id === 'tool:screen-canvas-edit');
  const pick = (rows, words) => pickAScreenForWords({ rows, words }).memory.shown?.entry.screen;
  const request = 'open my canvas from my sidebar and display the pictures and links on my board';
  for (const rows of [[editor, board], [board, editor]]) {
    assert.equal(pick(rows, request), board.id);
    assert.equal(pick(rows, 'my posts on my canvas'), board.id);
    assert.equal(pick(rows, 'edit on canvas'), editor.id);
    assert.equal(pick(rows, 'draw'), board.id);
  }
  const offered = catalogueRows([board]);
  assert.equal(pick(offered, request), board.screen.surface.id);
  assert.equal(pick([], request), undefined);
  assert.equal(pick([{ ...board, listed: false }, editor], request), undefined);
});

test('aliases cannot replace the inputs fixed by a screen owner in either host', () => {
  const offered = {
    id: 'fresh', route_paths: ['/?panel=fresh'], surface_input: { mode: 'read' },
    route_query_on_path: { as: 'mode', item: 'object' },
    route_query: { other: 'mode', extra: 'detail' },
  };
  const address = '/?panel=fresh&as=edit&other=changed&item=a%2Fb&extra=one';
  const expected = { panel: 'fresh', mode: 'read', object: 'a/b', detail: 'one' };
  assert.deepEqual(routedRequests([offered], address)[0].surfaceInput, expected);
  assert.deepEqual(placeOfAddress([offered], address, 'https://example.invalid').input, expected);
  assert.deepEqual(routedRequests([offered], '/elsewhere?other=edit&extra=two')[0].surfaceInput,
    { mode: 'read', detail: 'two' });
  assert.deepEqual(routedRequests([offered], '/elsewhere?other=edit')[0].surfaceInput, { mode: 'read' });
  assert.deepEqual(routedRequests([], address), []);
});

test('a malformed item cannot prevent subsequent valid addresses from opening', () => {
  const rows = [{ id: 'fresh', route_prefix: '/read/', route_input: 'collection', route_item_input: 'item' }];
  for (const invalid of ['/read/%ZZ', '/read/a/%E0%A4']) {
    assert.deepEqual(routedRequests(rows, invalid), []);
    assert.equal(placeOfAddress(rows, invalid, 'https://example.invalid'), null);
  }
  assert.deepEqual(routedRequests(rows, '/read/a/b%2Fc')[0].surfaceInput, { collection: 'a', item: 'b/c' });
});
