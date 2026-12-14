// tools/workspace-screens/test/address-open.test.mjs
//
// An address that names a tool's own screen opens it once that screen is offered, even when the tools' answer arrived
// after the page's first read (the first read offers no tool screen, so a fallback to Home was shown before).
import test from 'node:test';
import assert from 'node:assert/strict';
import { addressOpener } from '../web/src/workspace/address-open.mjs';
import sidebar from '../../organize-the-sidebar/part.json' with { type: 'json' };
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
