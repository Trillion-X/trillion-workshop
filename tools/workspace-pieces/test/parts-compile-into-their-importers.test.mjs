// A part (a folder under tools/ with part.json and no tool card) has no page address, so the page build compiles a part's
// file into the page of the tool that imports it and never makes the part a page owner. Dec 8 2026: the Workshop's page
// build listed choose-and-publish-screen-looks (a part) as an owner because screen-look's start-owned-screen-look.ts imports
// its looks.json, and prepare-workspace-pages.mjs then failed reading that part's card, so no Mac page module was built.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildOwnedPage } from '../../screens/do-work/build-owned-page.mjs';
import { readPageDeclarations, buildOwnedWorkspacePages, checkCompiledEdges, compiledEdgesPastPublicFiles, TOOL_CARD } from '../scripts/build-owned-workspace-pages.mjs';

import { arrangedPage } from '../../screens/show/load-screen.mjs';
import { pageMounts, screenDiscovery, workshopShellImportsPlugin } from '../scripts/workshop-shell-imports.mjs';

const workshop = fileURLToPath(new URL('../../../', import.meta.url));
const { build, transform } = createRequire(join(workshop, 'package.json'))('esbuild');

test('a link answered { compile } is compiled into the page; any other object is refused', async () => {
  const tools = await mkdtemp(join(tmpdir(), 'parts-compile-'));
  await mkdir(join(tools, 'a-tool/show'), { recursive: true });
  await mkdir(join(tools, 'a-part/src'), { recursive: true });
  await writeFile(join(tools, 'a-part/src/words.json'), JSON.stringify({ hello: 'from the part' }));
  await writeFile(join(tools, 'a-tool/show/page.ts'), "import words from '../../a-part/src/words.json';\nexport const said = words.hello;\n");
  const page = answer => buildOwnedPage({ build, folder: join(tools, 'a-tool'), entries: { page: 'show/page.ts' }, outdir: join(tools, 'out'),
    link: async (request, lookup) => {
      const found = await lookup();
      return found.path.includes('/a-part/') ? answer(found.path) : undefined;
    } });
  const built = await page(path => ({ compile: path }));
  const text = built.outputFiles.map(file => file.text).join('\n');
  assert.match(text, /from the part/);
  await assert.rejects(page(() => ({ compile: 'relative/words.json' })), /page address or the absolute file to compile/);
  await assert.rejects(page(() => ({ address: '/pages/tool:a-part/built/words.mjs' })), /page address or the absolute file to compile/);
  // Without an answer the compiler still refuses a file outside the owner.
  await assert.rejects(page(() => undefined), /needs a shared page address to leave/);
});

/**
 * Whether `owner`'s card declares the files the page build lays in its show folder, as the engine reads it before it serves
 * /pages/tool:<owner>/<path> (trillion-x tools/screens/crates/declared): `invoke.pages` {package: owner, folder: 'show'} at
 * the card's top level (a library) or on the owner's own row `tool:<owner>`. Dec 9 2026: 19 owners the menu bar and guide
 * pages link declared none, so every link to them answered 404 and both pages drew nothing.
 */
async function servesItsPages(owner) {
  const text = await readFile(join(workshop, 'tools', owner, TOOL_CARD), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (text === undefined) return false;
  const card = JSON.parse(text);
  const own = (card.records ?? []).filter(row => row?.payload?.id === `tool:${owner}`).map(row => row.payload.invoke?.pages);
  return [card.invoke?.pages, ...own].some(pages => pages?.package === owner && pages?.folder === 'show');
}

test('the Workshop page build makes no part a page owner and every owner a tool whose card declares its pages', { timeout: 600_000 }, async () => {
  const part = join(workshop, 'tools/choose-and-publish-screen-looks');
  assert.ok(existsSync(join(part, 'part.json')) && !existsSync(join(part, TOOL_CARD)), 'choose-and-publish-screen-looks is a part');
  const stage = await mkdtemp(join(tmpdir(), 'workshop-owned-pages-test-'));
  const { owners } = await buildOwnedWorkspacePages(workshop, stage);
  // Managed tools:page regression fixture. The local listener could serve a 1,241,188 byte
  // guide dependency while the managed engine refused its base64 answer. Leave room for
  // the envelope, identity, path and media type within the 1,114,112 byte answer page.
  // Larger modules (e.g. inline WebAssembly) use the engine's byte pages. Fail if a
  // module would have fit in one answer simply by compiling it for production.
  const fits = size => 4 * Math.ceil(size / 3) + 4096 <= 1_114_112;
  const avoidable = [];
  for (const owner of owners) {
    const root = join(stage, owner, 'show');
    for (const file of await readdir(root, { recursive: true })) {
      if (!/\.m?js$/.test(file)) continue;
      const { size } = await stat(join(root, file));
      if (fits(size)) continue;
      const { code } = await transform(await readFile(join(root, file)), { format: 'esm', minify: true, keepNames: true });
      if (fits(Buffer.byteLength(code))) avoidable.push({ owner, file, size });
    }
  }
  assert.deepEqual(avoidable, [], 'Avoid unnecessary multi-page reads for browser modules');
  assert.ok(!owners.includes('choose-and-publish-screen-looks'), `a part became a page owner: ${owners.join(', ')}`);
  assert.ok(owners.includes('keep-goals-and-focus') && owners.includes('screen-look'), `owners: ${owners.join(', ')}`);
  const boot = await readFile(join(stage, 'screens/show/menu-bar-boot.mjs'), 'utf8');
  const { offeredRows, offeredScreens } = await screenDiscovery(workshop);
  const rows = offeredRows(workshop);
  const mounts = pageMounts(await readPageDeclarations(join(workshop, 'tools')), rows);
  await arrangedPage({ ...offeredScreens(workshop, rows), mounts }, '/pages/tool:screens/menu-bar.html',
    () => () => true, async ({ tool, address, name }) => {
      assert.ok(boot.includes(address), 'Missing owner binding ' + address);
      const file = join(stage, tool.slice(5), 'show', address.split('/built/')[1]);
      const info = await build({ entryPoints: [file], format: 'esm', write: false, metafile: true });
      assert.ok(Object.values(info.metafile.outputs).some(output => output.exports.includes(name)), address + ' must export ' + name);
      return () => {};
    });
  const undeclared = [];
  for (const owner of owners) if (!await servesItsPages(owner)) undeclared.push(owner);
  assert.deepEqual(undeclared, [], `these owners have no card, or a card that declares no invoke.pages {package: <owner>, folder: "show"}, so the engine answers 404 for their built files`);
  // The part's looks reach Screen Look's start module compiled in, from the part's own file.
  const looks = JSON.parse(await readFile(join(part, 'src/workspace/looks.json'), 'utf8'));
  const start = await readFile(join(stage, 'screen-look/show/start-owned-screen-look.mjs'), 'utf8');
  assert.ok(start.includes(JSON.stringify(looks.start_with)), 'the look Screen Look starts with is compiled into its start module');
  assert.ok(existsSync(join(stage, 'keep-goals-and-focus/show/open-page.mjs')));
  assert.ok(!existsSync(join(stage, 'choose-and-publish-screen-looks')));
});

// The page build records every import a compiled page makes into another tool's file (compiled-edges.json) and fails when one
// reaches a file its tool does not name public in part.json and test/imports-past-public-files.json does not list. Dec 8 2026:
// the file scan cannot see an import the build's shell homes answer with another tool's file (24 such imports were compiled
// into pages unseen), so the build judges the graph it compiled.
const edge = (from, to, spec = './x') => ({ from, spec, to, page: '/pages/tool:a-tool/built/screen.mjs' });

/** A throwaway Workshop: a-tool imports, b-tool owns and names show/open.ts public. */
async function workshopWith({ listed = [], compiled = [] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'compiled-edges-'));
  await mkdir(join(dir, 'tools/a-tool'), { recursive: true });
  await mkdir(join(dir, 'tools/b-tool'), { recursive: true });
  await mkdir(join(dir, 'test'));
  await symlink(join(workshop, 'test-helpers'), join(dir, 'test-helpers'));
  await writeFile(join(dir, 'tools/b-tool/part.json'), JSON.stringify({ public: ['show/open.ts'] }));
  await writeFile(join(dir, 'test/imports-past-public-files.json'), JSON.stringify({ edges: listed, compiled_edges: compiled }));
  return dir;
}

test('a compiled import of a file its tool names public passes; of a private file it is refused', async () => {
  const dir = await workshopWith();
  await checkCompiledEdges(dir, [edge('tools/a-tool/show/page.ts', 'tools/b-tool/show/open.ts')]);
  await assert.rejects(checkCompiledEdges(dir, [edge('tools/a-tool/show/page.ts', 'tools/b-tool/show/private.ts')]),
    /1 compiled import\(s\) reach a file its tool does not name public[\s\S]*tools\/b-tool\/show\/private\.ts/);
});

test('a planted import is refused until the list holds it, in either list', async () => {
  const planted = edge('tools/a-tool/show/page.ts', 'tools/b-tool/do-work/inside.mjs');
  const listing = { from: planted.from, spec: planted.spec, to: planted.to };
  await assert.rejects(checkCompiledEdges(await workshopWith(), [planted]), /do-work\/inside\.mjs/);
  await checkCompiledEdges(await workshopWith({ listed: [listing] }), [planted]);
  await checkCompiledEdges(await workshopWith({ compiled: [listing] }), [planted]);
  // The same file imported from another file is another import, and is refused.
  await assert.rejects(checkCompiledEdges(await workshopWith({ compiled: [listing] }),
    [edge('tools/a-tool/show/other.ts', planted.to)]), /show\/other\.ts imports/);
});

test('the judge is a function of the edges, the owners\' public files and the list', () => {
  const publicOf = owner => ({ 'b-tool': inside => inside === 'show/open.ts' })[owner];
  const edges = [edge('tools/a-tool/p.ts', 'tools/b-tool/show/open.ts'), edge('tools/a-tool/p.ts', 'tools/b-tool/part.json'), edge('tools/a-tool/p.ts', 'tools/b-tool/x.ts')];
  assert.deepEqual(compiledEdgesPastPublicFiles(edges, { publicOf, listed: [] }).map(item => item.to), ['tools/b-tool/x.ts']);
});

test('an independent page discovers a new screen without using the old snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'offered-pages-'));
  const owner = join(dir, 'tools', 'discovery');
  await mkdir(owner, {recursive: true});
  await writeFile(join(owner, 'part.json'), JSON.stringify({
    roles: { 'native-screens': 'offers' }, exports: { offers: 'offers.mjs' },
  }));
  await writeFile(join(owner, 'offers.mjs'), 'export const offeredRows = () => []; export const offeredScreens = () => ({ surfaces: [{id:"new-page",page_address:"/pages/tool:sample/index.html"}] });');
  await writeFile(join(owner, 'native-screen-program.json'), '{"surfaces":[{"id":"stale-page"}]}');
  const result = await build({
    stdin: {contents: 'import rows from "./native-screen-program.json"; console.log(rows);', resolveDir: owner},
    bundle: true, write: false,
    plugins: [workshopShellImportsPlugin(join(workshop, 'tools/workspace-screens/web'), {workshop: dir})],
  });
  const text = result.outputFiles[0].text;
  assert.match(text, /new-page/);
  assert.match(text, /pages\/tool:sample\/index\.html/);
  assert.doesNotMatch(text, /stale-page/);
});

test('a page follows nested owner offers before loading any module', async () => {
  const { offeredScreens, offeredRows } = await screenDiscovery(workshop);
  const rows = offeredRows(workshop);
  const declarations = await readPageDeclarations(join(workshop, 'tools'));
  const address = '/pages/tool:screens/menu-bar.html';
  const program = () => ({ ...offeredScreens(workshop, rows), mounts: pageMounts(declarations, rows) });
  const allow = () => () => true;
  const loaded = new Set();
  const load = ({ address }) => { loaded.add(address); return () => address; };
  const original = await arrangedPage(program(), address, allow, load);
  assert.ok(original.offered.some(row => row.id === 'trillion.home.greeting'));
  assert.ok(!original.offered.some(row => row.id === 'trillion.home'));
  const id = 'sample-' + crypto.randomUUID();
  const folder = 'sample';
  declarations.set(folder, { outputs: [{ source: 'show/sample.ts', file: 'sample.mjs' }] });
  rows.push({ id, offeredBy: folder, screen: { kind: 'module', module: { package: folder, entry: 'show/sample.ts' },
    surface: { id, required_access_ref: id } } });
  const group = rows.find(row => row.screen?.surface?.id === 'trillion.screens');
  group.screen.surface.surface_input.arrangement.children.push({ kind: 'pane', surfaces: [id, id] });
  loaded.clear();
  await assert.rejects(arrangedPage(program(), address, () => row => !row.required_access_ref, load), /needs access/);
  assert.equal(loaded.size, 0);
  const { mounts, offered } = await arrangedPage(program(), address, allow, load);
  assert.equal(offered.length, original.offered.length + 1);
  assert.equal(mounts[id](), '/pages/tool:sample/built/sample.mjs');
  declarations.delete(folder);
  await assert.rejects(arrangedPage(program(), address, allow, load), /Missing page output/);
});
