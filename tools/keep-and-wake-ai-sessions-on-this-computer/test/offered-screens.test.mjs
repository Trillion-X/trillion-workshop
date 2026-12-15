// A tool that offers a screen in its own part.json appears in the workspace's screens with no other change, and a tool that
// offers a screen drawn from its inputs is refused. Synthetic Workshop folders only.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { offeredRows, offeredScreens, offeredScreenModules } from '../src/workspace/offered-screens.mjs';
import { surfaceOfScreenTool } from '../src/workspace/screens.mjs';

test('a module can open independently without registering a workspace placement', t => {
  const tool = row('tool:standalone-example');
  delete tool.screen.surface;
  const root = workshop(t, { example: { offers: [tool] } });
  const [offer] = offeredRows(root);
  const surface = surfaceOfScreenTool(offer);
  assert.equal(surface.id, tool.id);
  assert.deepEqual(surface.surface_input, { tool_id: tool.id });
  assert.ok(!offeredScreens(root).surfaces.some(item => item.id === tool.id));
});

const row = (id, kind = 'module') => ({ id, label: 'Synthetic', screen: { kind, icon: 'Box', module: { package: 'synthetic', entry: 'show.tsx' }, surface: { id, surface_id: id, kind: 'placeable-surface', sidebar_collection: 'synthetic-group', order: 5, route_paths: ['/synthetic'] } } });
const workshop = (t, tools) => {
  const root = tempFolder(join(tmpdir(), 'offered-screens-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, part] of Object.entries(tools)) { mkdirSync(join(root, 'tools', name), { recursive: true }); writeFileSync(join(root, 'tools', name, 'part.json'), JSON.stringify(part)); }
  return root;
};

test('a tool offering a screen in part.json appears in the screens with its own group, order and label', t => {
  const root = workshop(t, { 'synthetic-tool': { offers: [row('tool:synthetic-one')] }, 'quiet-tool': { exports: {} } });
  const found = offeredScreens(root).surfaces.find(surface => surface.id === 'tool:synthetic-one');
  assert.equal(found.label, 'Synthetic');
  assert.equal(found.sidebar_collection, 'synthetic-group');
  assert.equal(found.order, 5);
  assert.deepEqual(found.surface_input, { tool_id: 'tool:synthetic-one' });
});

test('a row with no screen.surface (an app-entry opened with its own input) is a tool, not a sidebar screen, and does not stop the read', t => {
  const { surface, ...screen } = row('tool:synthetic-errors', 'app-entry').screen;
  const root = workshop(t, { 'synthetic-tool': { offers: [{ id: 'tool:synthetic-errors', label: 'Errors', screen: { ...screen, entry: 'activity', input: { only: 'failed' } } }, row('tool:synthetic-one')] } });
  assert.equal(offeredRows(root).length, 2);
  assert.deepEqual(offeredScreens(root).surfaces.map(one => one.id), ['tool:synthetic-one']);
});

test('a screen drawn from a tool\'s description or inputs is refused', t => {
  assert.throws(() => offeredRows(workshop(t, { 'synthetic-tool': { offers: [row('tool:synthetic-two', 'described')] } })), /never one drawn from its description or inputs/);
});

test('an id offered twice, or already a screen row, is refused', t => {
  assert.throws(() => offeredScreens(workshop(t, { a: { offers: [row('tool:synthetic-three')] }, b: { offers: [row('tool:synthetic-three')] } })), /already a screen row/);
});

test('an unplaced module cannot shadow a placed screen in either order', t => {
  const placed = row('tool:example');
  const standalone = row(placed.id);
  delete standalone.screen.surface;
  for (const offers of [[placed, standalone], [standalone, placed]]) {
    assert.throws(() => offeredRows(workshop(t, { a: { offers } })), /already a screen row/);
  }
});

test('different tools cannot claim one placement id', t => {
  const first = row('tool:first');
  const second = { ...first, id: 'tool:second' };
  assert.throws(() => offeredScreens(workshop(t, { a: { offers: [first, second] } })), /already a screen row/);
});

test('a screen a tool declares in shared parts, with its own spec, is offered; a parts row with no spec is refused', t => {
  const parts = id => ({ id, label: 'Synthetic board', screen: { kind: 'parts', icon: 'Box', spec: { root: 'r', elements: { r: { type: 'Container', props: {}, children: [] } } }, requests: {}, surface: { id, surface_id: id, kind: 'placeable-surface', sidebar_collection: 'synthetic-group', order: 6, route_paths: ['/synthetic-board'] } } });
  const root = workshop(t, { 'synthetic-tool': { offers: [parts('tool:synthetic-board')] } });
  assert.ok(offeredScreens(root).surfaces.some(surface => surface.id === 'tool:synthetic-board'));
  const bare = parts('tool:synthetic-bare'); delete bare.screen.spec;
  assert.throws(() => offeredRows(workshop(t, { 'synthetic-tool': { offers: [bare] } })), /with no spec of its own/);
});

test('a compiled module belongs to its declaring tool and needs its declared addresses', t => {
  const item = row('tool:example');
  item.screen.module.requires = ['/required'];
  const root = workshop(t, { synthetic: {offers:[item]} });
  writeFileSync(join(root, 'tools/synthetic/show.tsx'), 'export function mount() {}');
  const absent = offeredScreenModules(root, () => false);
  assert.equal(absent.modules.size, 0);
  assert.deepEqual(absent.surfaces, []);
  assert.deepEqual(absent.rows, []);
  const available = offeredScreenModules(root, address => address === '/required');
  assert.match(available.modules.get(item.id), /synthetic\/show\.tsx$/);
  assert.equal(available.surfaces[0].id, item.id);
  const foreign = workshop(t, { another: {offers:[item]} });
  assert.throws(() => offeredScreenModules(foreign), /not offered by its owner/);
  item.screen.module.entry = '../synthetic/../other/part.json';
  const escape = workshop(t, { synthetic: {offers:[item]}, other:{} });
  assert.throws(() => offeredScreenModules(escape), /leaves its owner/);
});
