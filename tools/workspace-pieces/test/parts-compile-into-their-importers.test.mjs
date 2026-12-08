// A part (a folder under tools/ with part.json and no tool card) has no page address, so the page build compiles a part's
// file into the page of the tool that imports it and never makes the part a page owner. Dec 8 2026: the Workshop's page
// build listed choose-and-publish-screen-looks (a part) as an owner because screen-look's start-owned-screen-look.ts imports
// its looks.json, and prepare-workspace-pages.mjs then failed reading that part's card, so no Mac page module was built.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildOwnedPage } from '../../screens/do-work/build-owned-page.mjs';
import { buildOwnedWorkspacePages, TOOL_CARD } from '../scripts/build-owned-workspace-pages.mjs';

const workshop = fileURLToPath(new URL('../../../', import.meta.url));
const { build } = createRequire(join(workshop, 'package.json'))('esbuild');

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

test('the Workshop page build makes no part a page owner and every owner a tool with a card', { timeout: 600_000 }, async () => {
  const part = join(workshop, 'tools/choose-and-publish-screen-looks');
  assert.ok(existsSync(join(part, 'part.json')) && !existsSync(join(part, TOOL_CARD)), 'choose-and-publish-screen-looks is a part');
  const stage = await mkdtemp(join(tmpdir(), 'workshop-owned-pages-test-'));
  const { owners } = await buildOwnedWorkspacePages(workshop, stage);
  assert.ok(!owners.includes('choose-and-publish-screen-looks'), `a part became a page owner: ${owners.join(', ')}`);
  assert.ok(owners.includes('keep-goals-and-focus') && owners.includes('screen-look'), `owners: ${owners.join(', ')}`);
  for (const owner of owners) assert.ok(existsSync(join(workshop, 'tools', owner, TOOL_CARD)), `${owner} has no tool card`);
  // The part's looks reach Screen Look's start module compiled in, from the part's own file.
  const looks = JSON.parse(await readFile(join(part, 'src/workspace/looks.json'), 'utf8'));
  const start = await readFile(join(stage, 'screen-look/show/start-owned-screen-look.mjs'), 'utf8');
  assert.ok(start.includes(JSON.stringify(looks.start_with)), 'the look Screen Look starts with is compiled into its start module');
  assert.ok(existsSync(join(stage, 'keep-goals-and-focus/show/open-page.mjs')));
  assert.ok(!existsSync(join(stage, 'choose-and-publish-screen-looks')));
});
