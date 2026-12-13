// The nginx front door of an engine door: its address map comes from the screen offers themselves (each offer's screen.page at
// its surface's route_paths and under its route_prefix), one address draws one page, and the site file it writes names the
// engine, the sign-in and the session pass the unit gives.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pagesMap, prepare, screenOffers } from '../prepare-an-nginx-engine-front.mjs';

const toolsWith = parts => {
  const tools = mkdtempSync(join(tmpdir(), 'nginx-front-'));
  for (const [tool, offers] of Object.entries(parts)) {
    mkdirSync(join(tools, tool));
    writeFileSync(join(tools, tool, 'part.json'), JSON.stringify({ offers }));
  }
  return tools;
};
const screen = (id, page, route_paths, route_prefix) => ({ id, screen: { page, surface: { route_paths, route_prefix } } });

test('each offer that names a tool page is answered at its exact addresses and under its prefix; an offer with no page is not', () => {
  const tools = toolsWith({
    'say-next': [screen('tool:say', '/pages/tool:say-next/index.html', ['/prompt'], '/prompt/')],
    'numbers': [screen('tool:numbers', '/pages/tool:numbers/progress.html', ['/progress', '/progress.v2'], null)],
    'old-workspace': [{ id: 'tool:home', screen: { module: { entry: 'show/home.tsx' }, surface: { route_paths: ['/home'] } } }],
  });
  assert.equal(pagesMap(screenOffers(tools)), [
    '  ~^/progress$ /pages/tool:numbers/progress.html;',
    '  ~^/progress\\.v2$ /pages/tool:numbers/progress.html;',
    '  ~^/prompt$ /pages/tool:say-next/index.html;',
    '  ~^/prompt/ /pages/tool:say-next/index.html;',
  ].join('\n'));
});

test('one address two offers name for different pages is refused; the same page named twice is kept once', () => {
  const twice = toolsWith({ a: [screen('tool:a', '/pages/tool:a/index.html', ['/x'])], b: [screen('tool:b', '/pages/tool:b/index.html', ['/x'])] });
  assert.throws(() => pagesMap(screenOffers(twice)), /\/x is named by tool:a .* and tool:b .*one address draws one page/);
  const same = toolsWith({ a: [screen('tool:a', '/pages/tool:a/index.html', ['/x']), screen('tool:a2', '/pages/tool:a/index.html', ['/x'])] });
  assert.equal(pagesMap(screenOffers(same)), '  ~^/x$ /pages/tool:a/index.html;');
});

test('a page that is not a tool page, or an address that is not a plain path, is refused', () => {
  assert.throws(() => screenOffers(toolsWith({ a: [screen('tool:a', 'https://elsewhere.example/x', ['/x'])] })), /is not a tool page/);
  assert.throws(() => screenOffers(toolsWith({ a: [screen('tool:a', '/pages/tool:a/index.html', ['/x;return 200'])] })), /is not an address path/);
});

test('the prepared unit carries the site file built from the Workshop it runs from, and keeps its other files', async () => {
  const then = [['nginx', '-t'], ['nginx', '-s', 'reload']];
  const unit = { unit: 'sign-in.service', files: [{ path: '/etc/sign-in/hosts', text: 'x' }, { path: '/etc/nginx/conf.d/app.conf', text: 'old' }],
    nginx_front: { path: '/etc/nginx/conf.d/app.conf', server_name: 'app.example.test', sign_in: '127.0.0.1:8898', session_pass: '127.0.0.1:8899/session/pass',
      engine: '172.17.0.1:7198', pages_map_name: 'app_example_page', then } };
  const { unit: made } = await prepare(unit);
  assert.equal(made.nginx_front, undefined);
  assert.deepEqual(made.files.map(file => file.path), ['/etc/sign-in/hosts', '/etc/nginx/conf.d/app.conf']);
  const site = made.files[1];
  assert.deepEqual([site.mode, site.then], ['0644', then]);
  for (const line of ['server_name app.example.test;', 'proxy_pass http://127.0.0.1:8898;', 'proxy_pass http://127.0.0.1:8899/session/pass;',
    'proxy_pass http://172.17.0.1:7198;', 'map $uri $app_example_page {', 'if ($app_example_page) { rewrite ^ $app_example_page last; }',
    '~^/prompt$ /pages/tool:record-video-with-teleprompter/index.html;']) {
    assert.ok(site.text.includes(line), `the site file holds ${line}`);
  }
  assert.doesNotMatch(site.text, /\{[a-z_]+\}/, 'no field is left unfilled');
});

test('a unit that names this prepare without its nginx_front, or with a field missing, is refused', async () => {
  await assert.rejects(prepare({ unit: 'u.service' }), /gives no nginx_front/);
  await assert.rejects(prepare({ unit: 'u.service', nginx_front: { path: '/x' } }), /needs server_name, sign_in, session_pass, engine, pages_map_name, then/);
});
