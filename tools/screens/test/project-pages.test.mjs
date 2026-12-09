import assert from 'node:assert/strict';
import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { mkdtemp, mkdir, rename, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { a2uiDocument } from '../show/saved-screen.mjs';
import { openProjectPage, projectTool } from '../show/project-pages.mjs';

test('the browser loader opens as a shared part of the screen tool', async () => {
  const tools = fileURLToPath(new URL('../../', import.meta.url));
  const owner = projectTool(tools);
  const response = await openProjectPage(owner, 'tool:screens', ['load-screen.mjs']);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/javascript/);
  assert.match(await response.text(), /export async function loadScreen/);
});

test('a standalone host serves a customer’s built screen and admits their AI-written screen by identity', async () => {
  const project = await mkdtemp(join(tmpdir(), 'customer-screens-'));
  const tools = join(project, 'tools');
  const ownTool = join(tools, 'johns-invoices');
  const show = join(ownTool, 'show');
  await mkdir(show, { recursive: true });
  await writeFile(join(ownTool, 'private.txt'), 'not a screen');
  const custom = '<h1>AI-made invoice summary</h1>';
  await writeFile(join(ownTool, 'what-this-tool-does-and-how-to-run-it.json'), JSON.stringify({
    records: [{ payload: {
      kind: 'ai-tool-descriptor',
      id: 'tool:johns-invoices',
      invoke: { pages: {
        package: 'johns-invoices',
        folder: 'show',
        screens: { 'ai-summary.html': { level: 3, made_by: 'ai:writer' } },
      } },
    } }],
  }));
  await writeFile(join(show, 'index.html'), '<h1>John’s invoices</h1>');
  await writeFile(join(show, 'ai-summary.html'), custom);
  const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
  await writeFile(join(show, 'part.wasm'), wasm);
  await symlink(join(ownTool, 'private.txt'), join(show, 'linked.txt'));
  const owner = projectTool(tools);
  const address = 'tool:johns-invoices';
  const sharedPart = await openProjectPage(owner, address, ['part.wasm']);
  assert.equal(sharedPart.headers.get('content-type'), 'application/wasm');
  assert.deepEqual(Buffer.from(await sharedPart.arrayBuffer()), wasm);
  const approved = `1f:${bytesToHex(blake3(Buffer.from(custom)))}`;
  assert.equal((await openProjectPage(owner, address, ['ai-summary.html'])).status, 404);
  for (const [file, shown] of [
    ['index.html', 'John’s invoices'],
    ['ai-summary.html', 'AI-made invoice summary'],
  ]) {
    const response = await openProjectPage(owner, address, [file], {
      acceptCustomScreen: screen => screen.tool === address && screen.path === 'ai-summary.html'
        && screen.madeBy === 'ai:writer' && screen.blake3 === approved,
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    const policy = response.headers.get('content-security-policy');
    assert.doesNotMatch(policy, /'unsafe-eval'/);
    assert.equal(policy.startsWith("sandbox allow-scripts;"), file === 'ai-summary.html');
    assert.doesNotMatch(policy, /allow-same-origin/);
    assert.equal(policy.includes("'wasm-unsafe-eval'"), file === 'index.html');
    assert.match(await response.text(), new RegExp(shown));
  }
  for (const [tool, path] of [
    ['tool:johns-invoices', ['linked.txt']],
    ['tool:johns-invoices', ['..', 'private.txt']],
    ['tool:johns-invoices', ['..%2fprivate.txt']],
    ['tool:johns-invoices', ['show/index.html']],
    ['tool:absent', ['index.html']],
  ]) {
    assert.equal((await openProjectPage(owner, tool, path)).status, 404);
  }
});

test('adding a file to a show folder gives it an address without editing the tool card', async () => {
  const tools = await mkdtemp(join(tmpdir(), 'screen-file-by-address-'));
  const directory = join(tools, 'invoices');
  const show = join(directory, 'show');
  await mkdir(show, { recursive: true });
  await writeFile(join(directory, 'what-this-tool-does-and-how-to-run-it.json'), JSON.stringify({
    records: [{ payload: {
      id: 'tool:invoices',
      invoke: { pages: { package: 'invoices', folder: 'show' } },
    } }],
  }));
  const read = () => openProjectPage(projectTool(tools), 'tool:invoices', ['past-due.html']);
  assert.equal((await read()).status, 404);
  const file = join(show, 'past-due.html');
  const html = '<h1>Past due invoices</h1>';
  await writeFile(file, html);
  const added = await read();
  assert.equal(added.status, 200);
  assert.equal(await added.text(), html);
  const invoices = await projectTool(tools)('tool:invoices');
  assert.equal((await openProjectPage(() => invoices, 'tool:other', ['past-due.html'])).status, 404);
  await rename(file, join(tools, 'past-due.html'));
  assert.equal((await read()).status, 404);
  const archived = join(directory, 'archived');
  await rename(show, archived);
  await writeFile(join(archived, 'past-due.html'), html);
  await symlink(archived, show, 'dir');
  assert.equal((await read()).status, 404);
});

test('C10–C11: three owning tools can open their screens directly without an arrangement or chat adapter', async () => {
  const project = await mkdtemp(join(tmpdir(), 'screen-levels-'));
  const owner = projectTool(project);
  for (const [name, file, body, screen, expected] of [
    ['invoices', 'index.html', '<h1>Open invoices</h1>', { level: 1 }, /<h1>Open invoices<\/h1>/],
    ['balance', 'index.screen.json', JSON.stringify([
      { version: 'v0.9', createSurface: { surfaceId: 'balance', catalogId: 'urn:test:catalog' } },
      { version: 'v0.9', updateComponents: { surfaceId: 'balance', components: [{ id: 'root', component: 'BalanceHeading', text: 'Balance due' }] } },
    ]), { level: 2 }, /template id="a2ui-messages">.*Balance due/],
    ['summary', 'index.html', '<h1>Invoice summary</h1>', { level: 3, made_by: 'ai:writer' }, /<h1>Invoice summary<\/h1>/],
  ]) {
    const tool = join(project, name);
    await mkdir(join(tool, 'show'), { recursive: true });
    await writeFile(join(tool, 'show', file), body);
    await writeFile(join(tool, 'what-this-tool-does-and-how-to-run-it.json'), JSON.stringify({
      records: [{ payload: {
        id: `tool:${name}`,
        invoke: { pages: { package: name, folder: 'show', screens: { [file]: screen } } },
      } }],
    }));
    const id = `tool:${name}`;
    if (screen.level === 3) assert.equal((await openProjectPage(owner, id, [file])).status, 404);
    const allowed = `1f:${bytesToHex(blake3(Buffer.from(body)))}`;
    const response = await openProjectPage(owner, id, [file], {
      partsFor: address => address.tool === 'tool:balance' ? '/pages/tool:balance/boot.mjs' : undefined,
      acceptCustomScreen: candidate => candidate.tool === id && candidate.path === file
        && candidate.madeBy === 'ai:writer' && candidate.blake3 === allowed,
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.match(await response.text(), expected);
    if (screen.level === 2) {
      const saved = await openProjectPage(owner, id, [file]);
      assert.equal(saved.headers.get('content-type'), 'application/json');
      assert.equal(await saved.text(), body);
      for (const boot of [
        '/pages/tool:other/boot.mjs',
        '/pages/tool:balance/../boot.mjs',
        'https://example.invalid/boot.mjs',
      ]) {
        const wrongOwner = await openProjectPage(owner, id, [file], { partsFor: () => boot });
        assert.equal(wrongOwner.status, 404, boot);
      }
    }
  }
});

test('a saved label stays JSON text inside its A2UI document', () => {
  const words = String.fromCharCode(60) + '/template>& balance';
  const messages = [{ version: 'v0.9', updateDataModel: { value: words } }];
  const response = a2uiDocument(messages, 'tool:balance', '/pages/tool:balance/boot.mjs');
  const json = /template id="a2ui-messages">([^<]+)<\/template>/.exec(response)?.[1];
  assert.ok(json);
  assert.deepEqual(JSON.parse(json), messages);
  assert.equal(response.match(/<\/template>/g)?.length, 1);
});
