// A current offer supplies its own placement. Withdrawn offers leave no tab.
import test from 'node:test';
import assert from 'node:assert/strict';
import { routedRequests } from '../web/src/workspace/routed-open.mjs';
import { catalogueRows } from '../web/src/workspace/tool-catalogue-rows.mjs';
import { sidebarCollections } from '../../organize-the-sidebar/show/workspace/sidebar-lists.ts';

const ELSEWHERE = 'elsewhere/tool:hello-from-elsewhere';
const listRow = { id: ELSEWHERE, label: 'Hello from elsewhere', job: 'Say hello from another computer.' };
const described = {
  id: ELSEWHERE, label: 'Hello from elsewhere', runs_here: true,
  screen: { kind: 'parts', label: 'Hello', icon: 'Hand', group: 'elsewhere-folder', spec: { root: 'page', elements: {} }, requests: {} },
};

test('an operation is not a screen and a withdrawn screen disappears', () => {
  assert.deepEqual(catalogueRows([listRow]), []);
  assert.equal(catalogueRows([described]).length, 1);
  assert.deepEqual(catalogueRows([{ ...listRow, screen: {} }]), []);
  assert.deepEqual(catalogueRows([]), []);
});

test('a new declaration supplies its address and fixed input', () => {
  const tool = { ...described, screen: { ...described.screen, surface: {
    id: 'unseen', surface_id: 'unseen', route_paths: ['/?board=specimens'],
    route_query_on_path: { specimen: 'selection' }, surface_input: { mode: 'read' },
  } } };
  const address = '/?board=specimens&specimen=ice%20water&mode=write';
  const [request] = routedRequests(catalogueRows([tool]), address);
  assert.equal(request.id, 'unseen');
  assert.equal(request.surfaceInput.tool_id, ELSEWHERE);
  assert.equal(request.surfaceInput.mode, 'read');
  assert.equal(request.surfaceInput.selection, 'ice water');
  assert.deepEqual(routedRequests(catalogueRows([]), address), []);
});

test('a screen with no declared address gains no host-generated path', () => {
  const [row] = catalogueRows([described]);
  assert.equal(row.route_paths, undefined);
  assert.equal(row.label, 'Hello');
  assert.equal(row.icon, 'Hand');
  assert.equal(row.source.group, 'elsewhere-folder');
  assert.equal(row.surface_input.tool_id, ELSEWHERE);
});

test('the sidebar holds the tool in the folder its screen names, and in no other folder', () => {
  const rows = catalogueRows([described]);
  const data = {
    sidebar_content_host_by_section_id: {},
    sidebar_collections: [
      { id: 'folder', name: 'Folder', holds: { path: ['source', 'group'], equals: 'elsewhere-folder' } },
      { id: 'other', name: 'Other', holds: { path: ['source', 'group'], equals: 'something-else' } },
    ],
  };
  const nav = JSON.stringify(sidebarCollections(rows, data, 'stand-in-host'));
  assert.match(nav, /"id":"stand-in-host-folder"/);
  assert.match(nav, new RegExp(`"id":"${ELSEWHERE}"`));
  assert.doesNotMatch(nav, /"id":"stand-in-host-other"/);
});
