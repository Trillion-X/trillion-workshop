// tools/play-an-edit-from-its-recipe/test/page-module.test.mjs
// The workspace's Review screen plays with the page of the player it talks to: the player answers /page.mjs from its own
// player.html, and the screen imports that, never a copy built into the workspace.
// Known bad (Dec 16 2026, 12:29 AM CST): the workspace's copy of the page was the Workshop's of Dec 15 1:52 AM CST, asked for
// the whole preview.mp4, and the review link stayed at "Loading video..." for two minutes while the version rendered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PAGE_GLOBALS, pageModule } from '../do-work/player-document.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const read = path => readFileSync(join(here, '..', path), 'utf8');

test('the page module is the player page itself: its body, its stylesheet and its script, run with the pane\'s globals', async () => {
  const html = read('do-work/player.html');
  const page = await import(`data:text/javascript,${encodeURIComponent(pageModule(html))}`);
  assert.ok(html.includes(page.body), 'the body is the page\'s own markup');
  assert.ok(html.includes(page.css), 'the stylesheet is the page\'s own');
  assert.equal(typeof page.start, 'function');
  assert.ok(page.body.includes('id="media-status"'));
  const source = pageModule(html);
  assert.ok(source.includes(`export async function start({${PAGE_GLOBALS.join(',')}})`));
  assert.ok(source.includes(html.split('<script type="module">')[1].split('</script>')[0]), 'the script is not changed');
});

test('a page without a body, a stylesheet or a module script is refused', () => {
  for (const html of ['<style>a{}</style><body><p></p>', '<body><p></p><script type="module">x()</script>', '<style>a{}</style><script type="module">x()</script>'])
    assert.throws(() => pageModule(html), /needs a body, a stylesheet and one module script/);
});

test('the server answers /page.mjs from player.html, and the Review screen imports it from the player, never a built copy', () => {
  const server = read('do-work/play-an-edit.mjs');
  assert.match(server, /const pageScript = pageModule\(page\);/);
  assert.match(server, /url\.pathname === '\/page\.mjs'\) \{\n\s+response\.writeHead\(200, \{ 'Content-Type': 'text\/javascript; charset=utf-8', 'Cache-Control': 'no-store' \}\);\n\s+response\.end\(pageScript\);/);
  const screen = read('show/stages-view.tsx');
  assert.doesNotMatch(screen, /player\.html/, 'no copy of the page is imported into the workspace build');
  assert.match(screen, /import\([^)]*resource\('page\.mjs'\)\)/);
  // Known bad (Dec 16 2026, 2:18 AM CST): the pane's window had no MediaSource, so the page refused to play any version in the
  // workspace and stayed at Loading video; every window.X the page reads must be handed to it.
  const page = read('do-work/player.html').split('<script type="module">')[1];
  const used = new Set([...page.matchAll(/window\.([A-Za-z_]\w*)/g)].map(match => match[1]).filter(name => !name.startsWith('__')));
  const handed = screen.slice(screen.indexOf('window:{'));
  for (const name of used) assert.match(handed, new RegExp(`[{,\\s]${name}[:,]`), `the pane's window hands the page ${name}`);
  const build = readFileSync(join(here, '../../workspace-screens/web/examples/standalone-workspace/build.mjs'), 'utf8');
  assert.doesNotMatch(build, /\?document/, 'the workspace build has no way left to copy a page in');
});
