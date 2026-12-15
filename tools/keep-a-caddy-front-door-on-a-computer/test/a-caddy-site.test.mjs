// tools/keep-a-caddy-front-door-on-a-computer/test/a-caddy-site.test.mjs
//
// A Caddy unit's `site` made into the files the computer runs: one block per name, or a whole site file (sites/) filled from the
// site, each {{field}} the site's value, {{routes}} its routes, Caddy's own {placeholders} untouched; the pages it answers; the
// pools and inner doors; and how each file is applied (the site file checked by the site's Caddy, then a reload).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { prepare } from '../prepare-a-caddy-site.mjs';

// The pages a request hands in (the person's own folder): this kit holds none.
const PAGES = [
  { name: 'privacy.html', bytes: Buffer.from('<html><body>Example privacy page</body></html>') },
  { name: 'assets/site.css', bytes: Buffer.from('body { margin: 0 }') },
  { name: 'icon.png', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]) },
];
const ENGINE = 'tools/keep-an-engine-on-a-computer/caddy-route-engine.caddy';
const filesOf = async (site, pages = PAGES) => (await prepare({ unit: 'caddy.service', user: 'caddy', site }, { pages })).unit.files;
const siteFile = async (site, pages) => (await filesOf(site, pages))[0];

test('an account workspace replaces the home redirect and still serves the sign-in routes', async () => {
  const route = 'tools/better-auth-official/on-a-computer/caddy-route-account-workspace.caddy';
  const site = { ...single, workspace_root: '/var/lib/example-workspace', workspace_assets: ['/app.js', '/app.css'],
    routes: single.routes.map(path => path.endsWith('-home.caddy') ? route : path) };
  const { text } = await siteFile(site);
  assert.ok(text.includes('redir @account_entry /?screen=account 302'));
  assert.ok(text.includes('path /account /account/ /accounts /accounts/'));
  assert.ok(text.includes('@workspace_assets path /app.js /app.css'));
  assert.ok(text.includes('handle /api/auth/*'));
  assert.ok(!text.includes('redir * /workspace'));
  if (spawnSync('caddy', ['version']).status === 0) {
    const result = spawnSync('caddy', ['adapt', '--config', '-', '--adapter', 'caddyfile'], { input: text, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
});

const BLOCK = readFileSync(new URL('../sites/one-block-per-name.caddy', import.meta.url), 'utf8').trimEnd();
const REFUSE = readFileSync(new URL('../sites/refuse-other-hosts.caddy', import.meta.url), 'utf8').trimEnd();
const names = { site_hosts: ['place.example.test', 'www.example.test'], port: 7199 };
const auth = { auth: { listen: ['127.0.0.1:7201'], health_uri: '/readyz', health_interval: '1s', try_duration: '5s' } };

test('the site file is one block per name, with the port, checked by the site\'s Caddy and applied by a reload', async () => {
  const file = await siteFile(names);
  assert.equal(file.path, '/etc/caddy/Caddyfile');
  const block = host => `${BLOCK.replace('{SITE}', host).replace('{PORT}', '7199')}\n`;
  assert.equal(file.text, block('place.example.test') + block('www.example.test') + `${REFUSE}\n`);
  assert.deepEqual(file.check, ['caddy', 'validate', '--config', '{file}', '--adapter', 'caddyfile']);
  assert.deepEqual(file.then, [['systemctl', 'reload', 'caddy.service']]);
  assert.equal((await siteFile({ ...names, binary: '/opt/example/caddy' })).check[0], '/opt/example/caddy', 'the Caddy that checks is the one the site runs');
});

test('a Host no block names is refused at Caddy with 421, not answered by its empty 200, in the one-block and single-name shapes', async () => {
  const block = await siteFile(names);
  assert.match(block.text, /\nhttps:\/\/ \{\n\trespond 421\n\}\n$/, 'the catch-all is the last block of the one-block site');
  const single = await siteFile({ site_file: 'single-name-front-door', door_host: 'door.example.test', engine_paths: [], request_max: '4MB', upload_max: '32MiB', pages_root: '/var/lib/front-door-pages', routes: [], engine_routes: [], grace_period: '150s', pools: {} });
  assert.match(single.text, /^door\.example\.test \{$/m);
  assert.ok(single.text.endsWith(`}\n${REFUSE}\n`), 'the catch-all follows the front door block, so a stranger Host gets 421');
  assert.doesNotMatch(single.text, /\{\{/);
});

test('the unit keeps its own fields, and a unit with no site is refused', async () => {
  const { unit } = await prepare({ unit: 'caddy.service', user: 'caddy', drop_ins: ['example.conf'], storage_env: '/etc/example.env', site: names });
  assert.deepEqual(Object.keys(unit).sort(), ['drop_ins', 'files', 'storage_env', 'unit', 'user']);
  await assert.rejects(prepare({ unit: 'caddy.service' }), /unit caddy\.service needs site/);
});

test('the sign-in routes go first inside every block, sent to the pool the site names', async () => {
  const file = await siteFile({ ...names, routes: ['tools/better-auth-official/on-a-computer/caddy-route-better-auth.caddy', 'tools/better-auth-official/on-a-computer/caddy-route-better-auth-discovery.caddy'], pools: auth });
  for (const host of names.site_hosts) {
    const block = file.text.slice(file.text.indexOf(`${host} {`));
    assert.match(block, /^\thandle \/api\/auth\/\* \{\n\t\treverse_proxy 127\.0\.0\.1:7201 \{\n\t\t\tlb_policy first\n[\s\S]*?\n\t\t\}\n\t\}$/m);
    assert.match(block, /^\thandle \/\.well-known\/oauth-authorization-server\* \{\n\t\treverse_proxy 127\.0\.0\.1:7201 \{\n\t\t\tlb_policy first\n[\s\S]*?\n\t\t\}\n\t\}$/m);
    assert.ok(block.indexOf('handle /api/auth/*') < block.indexOf('reverse_proxy 127.0.0.1:7199'), 'the auth routes sit inside the block, before the catch-all');
  }
  assert.doesNotMatch((await siteFile(names)).text, /api\/auth/);
  await assert.rejects(siteFile({ ...names, routes: ['nope'] }), /names a file that does not exist: nope/);
  await assert.rejects(siteFile({ ...names, routes: ['tools/better-auth-official/on-a-computer/caddy-route-better-auth.caddy'] }), /caddy-route-better-auth\.caddy needs auth_proxy/);
});

test('better-auth-pages sends the sign-in tool every address its own routes file lists', async () => {
  const file = await siteFile({ ...names, routes: ['tools/better-auth-official/on-a-computer/caddy-route-better-auth.caddy', 'tools/better-auth-official/on-a-computer/caddy-route-better-auth-pages.mjs'], pools: auth });
  const matcher = file.text.match(/^\t@better_auth_pages path (.*)$/m)[1].split(' ');
  const listed = JSON.parse(readFileSync(new URL('../../better-auth-official/pages/routes.json', import.meta.url), 'utf8')).routes.map(({ path }) => path);
  for (const path of listed) assert.ok(matcher.includes(path) && matcher.includes(`${path}/*`), path);
  for (const path of ['/connected', '/consent', '/device', '/sign-in']) assert.ok(matcher.includes(path), `${path} is routed to the tool`);
});

test('an inner door is a loopback address Caddy holds for programs on this computer, sent to every slot of a pool', async () => {
  const pools = { internal: { listen: ['127.0.0.1:8794', '127.0.0.1:8795'], health_uri: '/readyz', health_interval: '1s', try_duration: '5s' } };
  assert.match((await siteFile({ ...names, pools, inner_doors: [{ listen: '127.0.0.1:8793', pool: 'internal' }] })).text, /\nhttp:\/\/:8793 \{\n\tbind 127\.0\.0\.1\n\treverse_proxy 127\.0\.0\.1:8794 127\.0\.0\.1:8795 \{\n\t\t\tlb_policy first\n/);
  await assert.rejects(siteFile({ ...names, pools, inner_doors: [{ listen: '0.0.0.0:8793', pool: 'internal' }] }), /loopback address only/);
  await assert.rejects(siteFile({ ...names, pools, inner_doors: [{ listen: '127.0.0.1:8793', pool: 'none' }] }), /names no pool/);
});

const single = {
  site_file: 'single-name-front-door', door_host: 'door.example.test', engine_paths: ['/a/*'], request_max: '4MB', upload_max: '32MiB',
  pages_root: '/var/lib/front-door-pages', routes: ['tools/better-auth-official/on-a-computer/caddy-route-better-auth.caddy', 'tools/better-auth-official/on-a-computer/caddy-route-better-auth-pages.mjs', 'tools/better-auth-official/on-a-computer/caddy-route-better-auth-discovery.caddy', 'tools/better-auth-official/on-a-computer/caddy-route-better-auth-home.caddy'], engine_routes: [ENGINE],
  grace_period: '150s', home_page: '/workspace', pools: { auth: { listen: ['127.0.0.1:8792'], health_uri: '/readyz', health_interval: '1s', try_duration: '5s' },
    engine: { listen: ['127.0.0.1:7199', '127.0.0.1:7198'], health_uri: '/readyz', health_interval: '1s', try_duration: '5s', lines: ['header_up Host {door_host}', 'flush_interval -1'] } },
};

test('a single-name front door renders its own name, pages, sign-in routes and engine paths, and no program, store or other host', async () => {
  const file = await siteFile(single);
  assert.equal(file.path, '/etc/caddy/Caddyfile');
  assert.doesNotMatch(file.text, /\{\{/);
  assert.match(file.text, /^door\.example\.test \{$/m);
  assert.match(file.text, /^\t\treverse_proxy 127\.0\.0\.1:7199 127\.0\.0\.1:7198 \{\n\t\t\theader_up Host door\.example\.test\n\t\t\tflush_interval -1\n\t\t\tlb_policy first\n\t\t\tlb_try_duration 5s\n\t\t\thealth_uri \/readyz\n\t\t\thealth_interval 1s\n/m,
    'every slot of the engine is an upstream; the first that answers its health page takes each call');
  assert.match(file.text, /^\t@engine path \/a\/\*\n\thandle @engine \{\n/m);
  assert.match(file.text, /^\tgrace_period 150s$/m);
  assert.match(file.text, /^\t\tencode zstd gzip$/m, 'pages are sent compressed');
  assert.match(file.text, /^\t\theader @named Cache-Control "public, max-age=31536000, immutable"$/m, 'a content-named file is kept for good');
  assert.match(file.text, /^\t\theader @not_named Cache-Control "public, max-age=300"$/m, 'any other page is asked again after 300 s');
  assert.match(file.text, /^\tlog default \{\n\t\texclude http\.handlers\.reverse_proxy\.health_checker\.active\n\t\}$/m, 'an idle slot\'s failing health page fills no journal');
  assert.match(file.text, /^\thandle \/api\/auth\/\* \{\n\t\treverse_proxy 127\.0\.0\.1:8792 \{\n\t\t\tlb_policy first\n[\s\S]*?\n\t\t\}\n\t\}$/m);
  assert.match(file.text, /^\thandle \/\.well-known\/oauth-authorization-server\* \{\n\t\treverse_proxy 127\.0\.0\.1:8792 \{\n\t\t\tlb_policy first\n[\s\S]*?\n\t\t\}\n\t\}$/m);
  assert.doesNotMatch(file.text, /oauth-protected-resource/, 'the protected-resource document is the engine\'s, carried, never the sign-in tool\'s');
  // The front page is the signed-in person's own page, the site's `home_page`: a sign-in that ends at / lands there, and a
  // signed-out visit is sent on to sign in and back (sign-in-client.mjs toSignIn). It went to /sign-in until Nov 20 2026, so a
  // finished sign-in landed on the email form again and the Mac app's window looped; then to /account, fixed in this file.
  assert.match(file.text, /^\thandle \/ \{\n\t\tredir \* \/workspace 302\n\t\}$/m);
  await assert.rejects(siteFile({ ...single, home_page: undefined }), /caddy-route-better-auth-home\.caddy needs home_page/);
  assert.doesNotMatch(file.text, /storage|on_demand|forwarder|old_site|trusted_proxies|tls_server_name/);
  assert.match(file.text, /^\t@page file \{\n\t\troot \/var\/lib\/front-door-pages\n/m);
  assert.match(file.text, /^\thandle \{\n\t\trespond "Not found" 404\n\t\}$/m);
  // the access log keeps a request's method, its address without the query and its status, and no header, client address or cookie
  assert.match(file.text, /^\tlog \{\n\t\toutput stdout\n\t\tformat filter \{\n\t\t\twrap json\n/m);
  assert.match(file.text, /request>uri regexp "\\\?\.\*" ""/);
  for (const field of ['request>headers', 'request>remote_ip', 'request>client_ip', 'resp_headers']) assert.match(file.text, new RegExp(`${field} delete`));
});

test('a single-name door can serve sign-in and carried calls without any own pages', async () => {
  const { pages_root, ...withoutRoot } = single;
  const site = { ...withoutRoot, home_page: '/sign-in', serve_own_pages: false };
  const { unit } = await prepare({ unit: 'caddy.service', user: 'caddy', site });
  assert.deepEqual(unit.files.map(file => file.path), ['/etc/caddy/Caddyfile']);
  assert.equal(unit.owned_folders, undefined);
  const [{ text }] = unit.files;
  assert.doesNotMatch(text, /front-door-pages|file_server|prefix_deep|prefix_one/);
  assert.match(text, /^\t\tredir \* \/sign-in 302$/m);
  assert.match(text, /^\thandle @better_auth_pages \{$/m);
  assert.match(text, /^\thandle @engine \{$/m);
  await assert.rejects(siteFile({ ...site, pages_root }), /must not name pages_root or made_pages/);
  await assert.rejects(siteFile({ ...site, made_pages: [] }), /must not name pages_root or made_pages/);
});

test('a screen\'s route_prefix address is answered by its prefix page, after the exact page and before the page handler', async () => {
  const text = (await siteFile(single)).text;
  const deep = text.indexOf('\t@prefix_deep {\n'), one = text.indexOf('\t@prefix_one {\n'), page = text.indexOf('\t@page file {\n');
  assert.ok(deep > 0 && one > deep && page > one, 'the two-segment prefix rule, then the one-segment rule, then the page matcher');
  assert.match(text, /^\t\tpath_regexp \^\/\[\^\/\]\+\/\[\^\/\]\+\/\[\^\/\]$/m, 'a third segment under two prefix segments');
  assert.match(text, /^\t\tpath_regexp \^\/\[\^\/\]\+\/\[\^\/\]$/m, 'a second segment under one prefix segment');
  assert.match(text, /^\trewrite @prefix_deep \/\{http\.request\.uri\.path\.0\}\.\{http\.request\.uri\.path\.1\}\.prefix\.html$/m);
  assert.match(text, /^\trewrite @prefix_one \/\{http\.request\.uri\.path\.0\}\.prefix\.html$/m);
  assert.equal((text.match(/^\t\tnot file \{$/gm) ?? []).length, 2, 'a page the path names exactly is never rewritten to a prefix page');
});

// dec8-e2, Dec 9 2026: a signed-in browser's page at the front door reaches the person's own engine. The browser holds only its
// session cookie: Caddy asks the sign-in's loopback listener for the person's pass first and puts it on the request to the engine.
const SIGNED_IN = 'tools/keep-an-engine-on-a-computer/caddy-route-engine-signed-in-pages.caddy';
const signedIn = { ...single, engine_routes: [ENGINE, SIGNED_IN], engine_signed_in_paths: ['/pages/*'], signed_in_pass_door: '127.0.0.1:8798', signed_in_pass_path: '/session/pass',
  signed_in_program_path: '/review', signed_in_program_origin: 'https://player.example.test' };

test('a signed-in page path asks the sign-in listener for the pass, then goes to the engine pool with it', async () => {
  const file = await siteFile(signedIn);
  assert.match(file.text, /^	@engine_signed_in \{\n\t\tmethod GET HEAD\n\t\tpath \/pages\/\*\n\t\}\n\thandle @engine_signed_in \{\n\t\tforward_auth 127\.0\.0\.1:8798 \{\n\t\t\turi \/session\/pass\?\n\t\t\tcopy_headers Authorization\n\t\t\}\n\t\treverse_proxy 127\.0\.0\.1:7199 127\.0\.0\.1:7198 \{/m);
  assert.ok(file.text.indexOf('@engine_signed_in') < file.text.indexOf('respond "Not found" 404'), 'before the catch-all');
  assert.match(file.text, /^\tredir \/review \/review\/ 308\n\thandle_path \/review\/\* \{\n\t\tforward_auth 127\.0\.0\.1:8798 \{\n\t\t\turi \/session\/pass\?\n\t\t\tcopy_headers Authorization\n\t\t\}\n\t\treverse_proxy https:\/\/player\.example\.test \{/m);
  for (const field of ['engine_signed_in_paths', 'signed_in_pass_door', 'signed_in_pass_path', 'signed_in_program_path', 'signed_in_program_origin']) {
    const { [field]: _, ...without } = signedIn;
    await assert.rejects(siteFile(without), new RegExp(`caddy-route-engine-signed-in-pages\\.caddy needs ${field}`));
  }
});

test('Caddy reads the signed-in page route: the pass check runs before the engine is asked', { skip: spawnSync('caddy', ['version']).status !== 0 && 'caddy is not installed' }, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'signed-in-pages-'));
  const path = join(folder, 'Caddyfile');
  writeFileSync(path, (await siteFile(signedIn)).text);
  const adapted = spawnSync('caddy', ['adapt', '--config', path, '--adapter', 'caddyfile'], { encoding: 'utf8' });
  assert.equal(adapted.status, 0, adapted.stderr);
  const routes = JSON.stringify(JSON.parse(adapted.stdout));
  const pass = routes.indexOf('"uri":"/session/pass?"'), engine = routes.indexOf('"dial":"127.0.0.1:7199"', pass);
  assert.ok(pass > 0 && engine > pass, 'the pass is asked first, then the engine');
  assert.match(routes, /"Authorization":\["\{http\.reverse_proxy\.header\.Authorization\}"\]/, 'the pass the sign-in answered is the one the engine gets');
});

test('a proxied name serves the same routes and preserves the product address', {skip: spawnSync('caddy', ['version']).status !== 0}, async t => {
  const { createServer, request } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const name = 'product.example.test';
  for (const proxied_hosts of [[name,name], ['*.example.test'], ['example.test/path'], [single.door_host], name]) {
    await assert.rejects(siteFile({...signedIn, proxied_hosts}), /proxied_hosts/);
  }
  const workspace = mkdtempSync(join(tmpdir(), 'product-workspace-'));
  writeFileSync(join(workspace,'index.html'),'shared workspace');
  const {text} = await siteFile({...signedIn, proxied_hosts:[name],
    workspace_root:workspace, workspace_assets:['/modules/*'],
    routes:single.routes.map(path=>path.endsWith('-home.caddy')
      ? 'tools/better-auth-official/on-a-computer/caddy-route-account-workspace.caddy' : path)});
  const free = createServer();
  await new Promise(resolve => free.listen(0, '127.0.0.1', resolve));
  const port = free.address().port;
  await new Promise(resolve => free.close(resolve));
  const path = join(mkdtempSync(join(tmpdir(), 'product-door-')), 'Caddyfile');
  writeFileSync(path, text);
  const adapted = spawnSync('caddy', ['adapt','--config',path], {encoding:'utf8'});
  assert.equal(adapted.status,0,adapted.stderr);
  // Use one loopback port for the primary and forwarded host in the test.
  writeFileSync(path, text.replace('admin localhost:2019','admin off\n\tauto_https off')
    .replace(single.door_host + ' {', 'http://' + single.door_host + ':' + port + ' {')
    .replace('\nhttps:// {','\nhttp://:' + port + ' {'));
  const child = spawn('caddy',['run','--config',path],{stdio:'ignore'});
  t.after(()=>child.kill());
  const read = (host, path='/?screen=sample') => new Promise((resolve,reject) => {
    request({host:'127.0.0.1',port,path,headers:{host}}, response => {
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve([response.statusCode,response.headers.location ?? body]));
    }).on('error',reject).end();
  });
  for (let attempt=0; ; attempt++) {
    try { assert.deepEqual(await read(name),[200,'shared workspace']); break; }
    catch (error) {
      if (error.code !== 'ECONNREFUSED' || attempt >= 60 || child.exitCode !== null) throw error;
      await new Promise(resolve => setTimeout(resolve,50));
    }
  }
  assert.deepEqual(await read(single.door_host),[200,'shared workspace']);
  assert.deepEqual(await read(name,'/account'),[302,'/?screen=account']);
  assert.equal((await read('other.example.test'))[0],421);
});

test('Caddy sends the query only to the signed-in page or program', { skip: spawnSync('caddy', ['version']).status !== 0 && 'caddy is not installed' }, async t => {
  const { createServer } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const listen = async handler => {
    const server = createServer(handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    return '127.0.0.1:' + server.address().port;
  };
  const asked = [];
  const authDoor = await listen((request, response) => {
    asked.push([request.method, request.url]);
    if (request.url !== '/session/pass') return response.writeHead(404).end();
    if (request.headers.cookie !== 'test_session=valid') return response.writeHead(401).end();
    response.writeHead(200, { authorization: 'Bearer test-pass' }).end();
  });
  const received = [];
  const upstream = await listen((request, response) => {
    if (request.url.startsWith('/private/media/')) assert.equal(request.headers.cookie, undefined);
    if (request.url !== '/readyz') received.push([request.method, request.url, request.headers.authorization]);
    response.writeHead(200).end();
  });
  const free = createServer();
  await new Promise(resolve => free.listen(0, '127.0.0.1', resolve));
  const door = 'http://127.0.0.1:' + free.address().port;
  await new Promise(resolve => free.close(resolve));
  const site = {
    ...signedIn, engine_paths: ['/mcp'], door_host: door, signed_in_pass_door: authDoor,
    signed_in_program_origin: 'http://' + upstream, signed_in_program_prefix: '/private/media',
    pools: { ...signedIn.pools, engine: { ...signedIn.pools.engine, listen: [upstream] } },
  };
  const rendered = (await siteFile(site)).text;
  const config = rendered.slice(0, rendered.lastIndexOf(REFUSE))
    .replace('admin localhost:2019', 'admin off\n\tauto_https off');
  const dir = mkdtempSync(join(tmpdir(), 'signed-in-query-'));
  const path = join(dir, 'Caddyfile');
  writeFileSync(path, config);
  const caddy = spawn('caddy', ['run', '--config', path, '--adapter', 'caddyfile'], { stdio: 'ignore' });
  t.after(() => caddy.kill());
  const guide = '/pages/tool:screens/guide.html?row=example.account';
  const signedInHeaders = { cookie: 'test_session=valid' };
  const out = await (async () => {
    for (let tries = 0; ; tries += 1) {
      try { return await fetch(door + guide); }
      catch (error) {
        if (tries >= 50 || caddy.exitCode !== null) throw error;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
  })();
  assert.equal(out.status, 401);
  assert.deepEqual(received, []);
  assert.equal((await fetch(door + guide, { headers: signedInHeaders })).status, 200);
  assert.equal((await fetch(door + guide, { method: 'HEAD', headers: signedInHeaders })).status, 200);
  assert.equal((await fetch(door + '/review/edit?id=one', { method: 'POST', headers: signedInHeaders })).status, 200);
  const call = headers => fetch(door + '/mcp', { method: 'POST', headers, body: '{}' });
  const page = { origin: door, 'x-account-page': '1', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
  assert.equal((await call(page)).status, 401);
  assert.equal((await call({ ...page, ...signedInHeaders })).status, 200);
  await call({ ...page, ...signedInHeaders, origin: 'https://elsewhere.example' });
  await call({ ...page, ...signedInHeaders, authorization: 'Bearer independent' });
  await call(signedInHeaders);
  assert.deepEqual(asked, Array.from({ length: 6 }, () => ['GET', '/session/pass']));
  assert.deepEqual(received, [
    ['GET', guide, 'Bearer test-pass'],
    ['HEAD', guide, 'Bearer test-pass'],
    ['POST', '/private/media/edit?id=one', 'Bearer test-pass'],
    ['POST', '/mcp', 'Bearer test-pass'],
    ['POST', '/mcp', undefined],
    ['POST', '/mcp', 'Bearer independent'],
    ['POST', '/mcp', undefined],
  ]);
});

test('a routes slot the site leaves empty is no line at all; a missing field or an unknown site file is refused', async () => {
  const { engine_paths, ...noPaths } = single;
  await assert.rejects(siteFile(noPaths), /caddy-route-engine\.caddy needs engine_paths/);
  const noEngine = await siteFile({ ...noPaths, engine_routes: [] });
  assert.doesNotMatch(noEngine.text, /@engine|7199/);
  assert.doesNotMatch(noEngine.text, /^\{\{engine_routes\}\}$/m);
  await assert.rejects(siteFile({ ...single, engine_routes: ['nope'] }), /names a file that does not exist: nope/);
  const { door_host, ...noHost } = single;
  await assert.rejects(siteFile({ ...noHost, engine_routes: [], pools: { auth: single.pools.auth } }), /caddy site file single-name-front-door needs door_host/);
  await assert.rejects(siteFile({ ...single, site_file: 'nope' }), /unknown site file nope/);
});

test('every page the request hands in lands under pages_root, byte for byte, binary ones as base64, and restarts nothing', async () => {
  const files = (await filesOf(single)).filter(file => file.path.startsWith('/var/lib/front-door-pages/'));
  assert.deepEqual(files.map(file => file.path), PAGES.map(page => `/var/lib/front-door-pages/${page.name}`).sort());
  for (const file of files) {
    const bytes = PAGES.find(page => file.path.endsWith(`/${page.name}`)).bytes;
    assert.ok((file.binary ? Buffer.from(file.text, 'base64') : Buffer.from(file.text, 'utf8')).equals(bytes), `${file.path} keeps its bytes`);
    assert.equal(Boolean(file.binary), !/\.(?:html|css|svg)$/.test(file.path));
    assert.deepEqual(file.then, [], 'a page is applied by being written');
  }
  await assert.rejects(prepare({ unit: 'caddy.service', site: single }), /needs the pages the request gives/);
  await assert.rejects(filesOf(single, []), /needs the pages the request gives/);
  const { pages_root, ...noRoot } = single;
  await assert.rejects(siteFile(noRoot), /needs pages_root/);
});

test('an existing pages folder still serves the same routes and is never pruned by an apply', async () => {
  const unit = { unit: 'caddy.service', site: single };
  const original = (await prepare(unit, { pages: PAGES })).unit;
  const site = { ...single, keep_existing_pages: true };
  const kept = (await prepare({ ...unit, site })).unit;
  assert.deepEqual(kept.files, original.files.filter(file => file.path === '/etc/caddy/Caddyfile'));
  assert.deepEqual(original.owned_folders, [single.pages_root]);
  assert.deepEqual(kept.owned_folders ?? [], []);

  const withPages = (await prepare({ ...unit, site }, { pages: PAGES })).unit;
  assert.deepEqual(withPages.files, original.files);
  assert.deepEqual(withPages.owned_folders ?? [], []);
  await assert.rejects(prepare({ ...unit, site: { ...site, pages_root: undefined } }), /keep_existing_pages needs pages_root/);
});

test('a certificate-only site keeps the certificate of its name or address with its profile and serves nothing', async () => {
  const file = await siteFile({ site_file: 'certificate-only', door_host: '192.0.2.10', certificate_profile: 'shortlived', grace_period: '5s' });
  assert.match(file.text, /^192\.0\.2\.10 \{\n\ttls \{\n\t\tissuer acme \{\n\t\t\tprofile shortlived\n\t\t\}\n\t\}\n\trespond 404\n\}$/m);
  assert.doesNotMatch(file.text, /\{\{|reverse_proxy|file_server/);
  await assert.rejects(siteFile({ site_file: 'certificate-only', door_host: '192.0.2.10', grace_period: '5s' }), /certificate_profile/);
});

test('a made page is made at the apply by the module the site names, from this Workshop, and a page given twice is refused', async () => {
  const made = { module: 'tools/use-your-tools-from-a-shell/do-work/write-site-pages.mjs', export: 'sitePages', arguments: ['https://example.test', { name: 'Example', cli: 'example' }] };
  const files = (await filesOf({ ...single, made_pages: [made] })).filter(file => file.path.startsWith('/var/lib/front-door-pages/cli/'));
  const install = files.find(file => file.path === '/var/lib/front-door-pages/cli/install');
  assert.match(Buffer.from(install.text, 'base64').toString('utf8'), /https:\/\/example\.test\/cli\/install/, 'the install page is filled for the site');
  assert.ok(files.some(file => file.path === '/var/lib/front-door-pages/cli/program/command.mjs'), 'the program the command line runs is served');
  const staged = { ...single, keep_existing_pages: true, made_pages: [{ ...made, folder: 'release-1' }] };
  const kept = await filesOf(staged, PAGES);
  assert.deepEqual(kept.filter(file => file.path.startsWith(single.pages_root + '/release-1/cli/')),
    files.map(file => ({ ...file, path: file.path.replace('/cli/', '/release-1/cli/') })));
  assert.ok(!kept.some(file => file.path === install.path));
  for (const folder of ['..', '', '/absolute', 'a/b', null]) {
    await assert.rejects(filesOf({ ...single, made_pages: [{ ...made, folder }] }), /single folder/);
  }
  const twice = [...PAGES, { name: 'cli/install', bytes: Buffer.from('a kept copy') }];
  await assert.rejects(filesOf({ ...single, made_pages: [made] }, twice), /cli\/install is given twice/);
});

test('each name its own folder: the site file names no site, asks before each certificate, and serves pages_root/<name>', async () => {
  const pages = [{ name: 'place.example.test/index.html', bytes: Buffer.from('<p>place</p>') }];
  const files = await filesOf({ site_file: 'each-name-its-own-folder', door_host: '192.0.2.10', certificate_profile: 'shortlived', grace_period: '5s', pages_root: '/var/lib/example-sites', programs_root: '/run/example-sites' }, pages);
  const text = files[0].text;
  assert.match(text, /on_demand_tls \{\n\t\task http:\/\/127\.0\.0\.1:5601\/\n\t\}/);
  assert.match(text, /@has_folder file \/var\/lib\/example-sites\/\{site\}\/index\.html/);
  assert.match(text, /@has_program file \{\n\t\troot \/run\/example-sites\n\t\ttry_files \/\{site\}\/ \/\{site\}-slots\/\n\t\}\n\trespond @has_program 200/, 'a name whose program answers its first page, or runs in slots (<name>-slots), gets its certificate too');
  assert.match(text, /^192\.0\.2\.10 \{$/m);
  assert.match(text, /@program file \{\n\t\troot \/run\/example-sites\n\t\ttry_files \/\{site\}\/\n\t\}/, 'a site has a program when its folder exists under programs_root');
  assert.match(text, /reverse_proxy unix\/\/run\/example-sites\/\{site\}\/http\.sock/);
  // A request waits for a restarting program instead of failing.
  assert.match(text, /http\.sock \{\n\t+lb_try_duration 15s\n\t+lb_try_interval 250ms\n/);
  assert.doesNotMatch(text, /place\.example\.test|\{\{/, 'no site is named in the file');
  assert.ok(files.some(file => file.path === '/var/lib/example-sites/place.example.test/index.html'), 'a site is its folder');
  const https = text.slice(text.indexOf('https:// {'));
  assert.match(https, /^\tencode zstd gzip$/m, 'every page and program answer is sent compressed');
});

// A name the row's site_sockets lists goes to each of its program's sockets, the first that takes the call, after its pages and
// before the one-socket program route; a name it does not list keeps http.sock (Nov 21 2026: a site restarted in place stalled).
test('each name its own folder: a name the row lists in site_sockets is sent to every socket of its program, first that answers', async () => {
  const folders = { site_file: 'each-name-its-own-folder', door_host: '192.0.2.10', certificate_profile: 'shortlived', grace_period: '5s', pages_root: '/var/lib/example-sites', programs_root: '/run/example-sites' };
  const plain = (await siteFile(folders)).text;
  assert.doesNotMatch(plain, /@sockets_|site_sockets\}\}/, 'no listed name: no line at all');
  const text = (await siteFile({ ...folders, site_sockets: { 'place.example.test': ['/run/example-sites/place.example.test/http-a.sock', '/run/example-sites/place.example.test/http-b.sock'] } })).text;
  const https = text.slice(text.indexOf('https:// {'));
  assert.match(https, /\t@sockets_0 host place\.example\.test\n\thandle @sockets_0 \{\n\t\treverse_proxy unix\/\/run\/example-sites\/place\.example\.test\/http-a\.sock unix\/\/run\/example-sites\/place\.example\.test\/http-b\.sock \{\n\t\t\tlb_policy first\n/);
  assert.match(https, /lb_policy first\n\t\t\tlb_try_duration 15s\n\t\t\tlb_try_interval 250ms\n\t\t\tfail_duration 2s\n/);
  assert.ok(https.indexOf('handle @page') < https.indexOf('handle @sockets_0') && https.indexOf('handle @sockets_0') < https.indexOf('handle @program'), 'pages first, then a listed name\'s sockets, then the one-socket program');
  assert.match(https, /reverse_proxy unix\/\/run\/example-sites\/\{site\}\/http\.sock/, 'every other name keeps its one socket');
  for (const bad of [{ 'Place.Example': ['/run/x/http.sock'] }, { 'place.example.test': [] }, { 'place.example.test': ['relative/http.sock'] }, { 'place.example.test': ['/run/../etc/http.sock'] }]) {
    await assert.rejects(siteFile({ ...folders, site_sockets: bad }), /caddy\.site_sockets/);
  }
});

test('each name its own folder: a route_prefix address is answered by its prefix page in that name\'s folder, after the exact page', async () => {
  const folders = { site_file: 'each-name-its-own-folder', door_host: '192.0.2.10', certificate_profile: 'shortlived', grace_period: '5s', pages_root: '/var/lib/example-sites', programs_root: '/run/example-sites' };
  const text = (await siteFile(folders, [{ name: 'place.example.test/index.html', bytes: Buffer.from('<p>place</p>') }])).text;
  const https = text.slice(text.indexOf('https:// {'));
  const deep = https.indexOf('\t@prefix_deep {\n'), one = https.indexOf('\t@prefix_one {\n'), page = https.indexOf('\t@page {\n');
  assert.ok(deep > 0 && one > deep && page > one, 'the prefix rules come before the page matcher');
  assert.match(https, /^\trewrite @prefix_deep \/\{http\.request\.uri\.path\.0\}\.\{http\.request\.uri\.path\.1\}\.prefix\.html$/m);
  assert.match(https, /^\trewrite @prefix_one \/\{http\.request\.uri\.path\.0\}\.prefix\.html$/m);
  assert.equal((https.slice(deep, page).match(/^\t\t\troot \/var\/lib\/example-sites\/\{site\}$/gm) ?? []).length, 4, 'each prefix rule reads the folder of the name it is asked for');
  assert.doesNotMatch(https, /\{\{/);
});

test('each name its own folder: the engine answers some paths of some names first, and every other path stays the site\'s', async () => {
  const folders = { site_file: 'each-name-its-own-folder', door_host: '192.0.2.10', certificate_profile: 'shortlived', grace_period: '5s', pages_root: '/var/lib/example-sites', programs_root: '/run/example-sites' };
  const engine = { engine: { listen: ['127.0.0.1:7199', '127.0.0.1:7198'], health_uri: '/readyz', health_interval: '1s', try_duration: '5s' } };
  const text = (await siteFile({ ...folders, routes: ['tools/keep-an-engine-on-a-computer/caddy-route-engine-at-names.caddy'], engine_hosts: ['app.place.example.test'], engine_paths: ['/mcp', '/.well-known/oauth-protected-resource*'], pools: engine })).text;
  assert.match(text, /@engine_at_names \{\n\t\thost app\.place\.example\.test\n\t\tpath \/mcp \/\.well-known\/oauth-protected-resource\*\n\t\}/);
  const https = text.slice(text.indexOf('https:// {'));
  assert.ok(https.indexOf('handle @engine_at_names') > https.indexOf('redir @not_canonical') && https.indexOf('handle @engine_at_names') < https.indexOf('handle @page'), 'the engine route goes after the www redirect and before every page and program');
  assert.match(https, /handle @engine_at_names \{[\s\S]*reverse_proxy 127\.0\.0\.1:7199 127\.0\.0\.1:7198/);
  const none = (await siteFile({ ...folders, routes: [] })).text;
  assert.doesNotMatch(none, /engine_at_names|\{\{/, 'a site with no routes renders as before');
  await assert.rejects(siteFile({ ...folders, routes: ['tools/keep-an-engine-on-a-computer/caddy-route-engine-at-names.caddy'], engine_paths: ['/mcp'], pools: engine }), /needs engine_hosts/);
});

// A name the row's www_first_names lists answers at www.<name>, and its bare name is sent there; every other www.<name> is still
// sent to <name>. Both forms keep one folder and one program ({site} is the bare name) and both still get their certificate.
const wwwFolders = { site_file: 'each-name-its-own-folder', door_host: '192.0.2.10', certificate_profile: 'shortlived', grace_period: '5s', pages_root: '/var/lib/example-sites', programs_root: '/run/example-sites' };
const wwwCases = async () => ({
  absent: (await siteFile(wwwFolders)).text,
  empty: (await siteFile({ ...wwwFolders, www_first_names: [] })).text,
  one: (await siteFile({ ...wwwFolders, www_first_names: ['place.example.test'] })).text,
});
const canonicalLines = text => text.slice(text.indexOf('https:// {')).match(/\tmap \{host\} \{site\} \{canonical\} \{\n[\s\S]*?\n\t\}\n\t@not_canonical \{\n[\s\S]*?\n\t\}\n\tredir .*\n/)[0];
const askBlock = text => text.slice(text.indexOf(':5601 {'), text.indexOf('\n}\n', text.indexOf(':5601 {')));

test('each name its own folder: a name the row lists in www_first_names answers at www.<name>, and its bare name is sent there', async () => {
  const { absent, empty, one } = await wwwCases();
  assert.equal(empty, absent, 'an empty list is the same file as no list');
  assert.equal(canonicalLines(absent), [
    '\tmap {host} {site} {canonical} {',
    '\t\t~^www\\.(.+)$ ${1} ${1}',
    '\t\tdefault {host} {host}',
    '\t}',
    '\t@not_canonical {',
    "\t\t# An ACME HTTP-01 check is never sent on: Let's Encrypt asks it at the name it validates, and a check this computer",
    '\t\t# forwards (acme_challenge_elsewhere) must reach the other computer at that same name.',
    '\t\texpression {host} != {canonical}',
    '\t\tnot path /.well-known/acme-challenge/*',
    '\t}',
    '\tredir @not_canonical https://{canonical}{uri} 308',
    '',
  ].join('\n'), 'no listed name: every www.<name> is sent to <name>, path and query kept');
  assert.equal(canonicalLines(one), [
    '\tmap {host} {site} {canonical} {',
    '\t\tplace.example.test place.example.test www.place.example.test',
    '\t\twww.place.example.test place.example.test www.place.example.test',
    '\t\t~^www\\.(.+)$ ${1} ${1}',
    '\t\tdefault {host} {host}',
    '\t}',
    '\t@not_canonical {',
    "\t\t# An ACME HTTP-01 check is never sent on: Let's Encrypt asks it at the name it validates, and a check this computer",
    '\t\t# forwards (acme_challenge_elsewhere) must reach the other computer at that same name.',
    '\t\texpression {host} != {canonical}',
    '\t\tnot path /.well-known/acme-challenge/*',
    '\t}',
    '\tredir @not_canonical https://{canonical}{uri} 308',
    '',
  ].join('\n'), 'a listed name: its lines go first, so its bare name is sent to www.<name> and www.<name> answers from <name>');
  assert.equal(askBlock(one), askBlock(absent), 'the certificate question is the same for both forms of every name');
  assert.match(askBlock(absent), /^\t\t~\^www\\\.\(\.\+\)\$ \$\{1\}$/m);
  assert.doesNotMatch(absent + one, /\{\{/);
  assert.equal((one.match(/place\.example\.test/g) ?? []).length, 6, 'the listed name is named in its two map lines only');
  for (const bad of [['Place.Example.test'], ['www.place.example.test'], ['place'], [7], 'place.example.test']) {
    await assert.rejects(siteFile({ ...wwwFolders, www_first_names: bad }), /caddy\.www_first_names/);
  }
});

test('each name its own folder: Caddy reads the file with www_first_names absent, empty and holding one name', { skip: spawnSync('caddy', ['version']).status !== 0 && 'caddy is not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'www-first-names-'));
  for (const [name, text] of Object.entries(await wwwCases())) {
    const file = join(dir, `${name}.caddyfile`);
    writeFileSync(file, text);
    const adapted = spawnSync('caddy', ['adapt', '--config', file, '--adapter', 'caddyfile'], { encoding: 'utf8' });
    assert.equal(adapted.status, 0, `${name}: ${adapted.stderr}`);
  }
});

const logFolders = { site_file: 'each-name-its-own-folder', door_host: '192.0.2.10', certificate_profile: 'shortlived', grace_period: '5s', pages_root: '/var/lib/example-sites', programs_root: '/run/example-sites' };
const logFile = { path: '/var/log/caddy/example-access.log', roll_size: '10MiB', roll_keep: 10 };
const httpsOf = text => text.slice(text.indexOf('https:// {'));

test('each name its own folder: a site that asks for its request log gets one journal log in its https block, and a site that does not gets none', async () => {
  const absent = await siteFile(logFolders);
  assert.doesNotMatch(absent.text, /\tlog |access_log\}\}/, 'no access_log: no log and no leftover slot');
  assert.deepEqual(absent.then, [['systemctl', 'reload', 'caddy.service']]);
  const https = httpsOf((await siteFile({ ...logFolders, access_log: { keep_ip: true } })).text);
  assert.equal(https.split('\n').filter(line => /^\tlog /.test(line)).length, 1, 'one log, the journal');
  assert.match(https, /\tlog journal \{\n\t\toutput stdout\n\t\tformat filter \{\n\t\t\twrap json\n\t\t\tfields \{\n\t\t\t\trequest>uri regexp "\\\?\.\*" ""\n\t\t\t\trequest>headers delete\n/, 'the query and headers are removed');
  assert.doesNotMatch(https, /remote_ip delete|client_ip delete/, 'keep_ip keeps the client address');
  assert.ok(https.indexOf('encode zstd gzip') < https.indexOf('\tlog journal') && https.indexOf('\tlog journal') < https.indexOf('handle @page'), 'the log is in the https block before its handlers');
});

test('each name its own folder: a request log names its file, rolled at roll_size with roll_keep old files, and the client address is removed unless keep_ip', async () => {
  const file = await siteFile({ ...logFolders, access_log: { file: logFile } });
  const https = httpsOf(file.text);
  assert.match(https, /\tlog file \{\n\t\toutput file \/var\/log\/caddy\/example-access\.log \{\n\t\t\troll_size 10MiB\n\t\t\troll_keep 10\n\t\t\}\n\t\tformat filter \{\n\t\t\twrap json\n/);
  assert.match(https, /\tlog journal \{\n\t\toutput stdout\n/, 'the journal keeps its lines too, for the apply-checked fact');
  assert.equal((https.match(/request>remote_ip delete\n\t\t\t\trequest>client_ip delete/g) ?? []).length, 2, 'no keep_ip: both logs remove the client address');
  // caddy validate, run as root by the apply, makes the file owned by root; the unit's user gets the folder and file before the reload.
  assert.deepEqual(file.then, [['install', '-d', '-o', 'caddy', '-g', 'caddy', '-m', '0755', '/var/log/caddy'], ['chown', 'caddy:caddy', '/var/log/caddy/example-access.log'], ['systemctl', 'reload', 'caddy.service']]);
  const kept = httpsOf((await siteFile({ ...logFolders, access_log: { keep_ip: true, file: logFile } })).text);
  assert.doesNotMatch(kept, /remote_ip delete|client_ip delete/);
});

test('a request log that is not bounded, not in the log folder or not plainly asked is refused', async () => {
  const bad = [
    null, [], 'yes', { keep_ip: 'yes' }, { file: null },
    { file: { ...logFile, path: '/etc/caddy/access.log' } }, { file: { ...logFile, path: '/var/log/caddy/../access.log' } },
    { file: { ...logFile, path: '/var/log/caddy/access.txt' } }, { file: { ...logFile, path: '/var/log/caddy/sub/access.log' } },
    { file: { ...logFile, roll_size: undefined } }, { file: { ...logFile, roll_size: '10' } }, { file: { ...logFile, roll_size: '0MiB' } },
    { file: { ...logFile, roll_keep: 0 } }, { file: { ...logFile, roll_keep: 2.5 } }, { file: { ...logFile, roll_keep: undefined } },
  ];
  for (const access_log of bad) await assert.rejects(siteFile({ ...logFolders, access_log }), /caddy\.access_log/, JSON.stringify(access_log));
  await assert.rejects(prepare({ unit: 'caddy.service', site: { ...logFolders, access_log: { file: logFile } } }, { pages: PAGES }), /names the user Caddy runs as/);
});

test('each name its own folder: Caddy reads a request log to the journal and to a rolled file, each its own logger', { skip: spawnSync('caddy', ['version']).status !== 0 && 'caddy is not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'access-log-'));
  const path = join(dir, 'Caddyfile');
  writeFileSync(path, (await siteFile({ ...logFolders, access_log: { keep_ip: false, file: logFile } })).text);
  // adapt reads the file without opening the log file, so the folder need not exist here.
  const adapted = spawnSync('caddy', ['adapt', '--config', path, '--adapter', 'caddyfile'], { encoding: 'utf8' });
  assert.equal(adapted.status, 0, adapted.stderr);
  const { logs } = JSON.parse(adapted.stdout).logging;
  assert.deepEqual(logs.file.writer, { filename: '/var/log/caddy/example-access.log', output: 'file', roll_keep: 10, roll_size_mb: 10 });
  assert.deepEqual(logs.journal.writer, { output: 'stdout' });
  for (const name of ['file', 'journal']) {
    assert.deepEqual(logs[name].include, [`http.log.access.${name}`]);
    assert.equal(logs[name].encoder.fields['request>remote_ip'].filter, 'delete');
  }
});

// A name whose site moved to another computer (served_elsewhere) is sent there whole, with its own Host and TLS name, keeps its
// certificate here and is never redirected (Nov 25 2026: an old copy answered a page with 503 to stale-DNS visitors).
const elsewhereFolders = { site_file: 'each-name-its-own-folder', door_host: '192.0.2.10', certificate_profile: 'shortlived', grace_period: '5s', pages_root: '/var/lib/example-sites', programs_root: '/run/example-sites' };
const elsewhere = { to: 'https://192.0.2.20', names: ['moved.example.test', 'www.moved.example.test'] };
test('each name its own folder: a name served elsewhere is sent there whole, keeps its certificate and is never redirected', async () => {
  const plain = (await siteFile(elsewhereFolders)).text;
  assert.doesNotMatch(plain, /@served_elsewhere|moved\.example/, 'absent: no line in any of the three places');
  const text = (await siteFile({ ...elsewhereFolders, served_elsewhere: elsewhere })).text;
  const ask = text.slice(text.indexOf('http://127.0.0.1:5601 {'), text.indexOf('192.0.2.10 {'));
  assert.match(ask, /\t@served_elsewhere expression \{query\.domain\} in \['moved\.example\.test', 'www\.moved\.example\.test'\]\n\trespond @served_elsewhere 200\n/);
  const https = text.slice(text.indexOf('https:// {'));
  assert.match(https, /map \{host\} \{site\} \{canonical\} \{\n\t\tmoved\.example\.test moved\.example\.test moved\.example\.test\n\t\twww\.moved\.example\.test www\.moved\.example\.test www\.moved\.example\.test\n/, 'each name is its own canonical name, so the www redirect never sends it on');
  assert.match(https, /\t@served_elsewhere host moved\.example\.test www\.moved\.example\.test\n\thandle @served_elsewhere \{\n\t\treverse_proxy https:\/\/192\.0\.2\.20 \{\n\t\t\theader_up Host \{http\.request\.host\}\n\t\t\ttransport http \{\n\t\t\t\ttls_server_name \{http\.request\.host\}\n/);
  assert.ok(https.indexOf('handle @served_elsewhere') < https.indexOf('handle @page'), 'before any page or program of this computer');
  assert.doesNotMatch(text, /\{\{/);
});

test('a served_elsewhere that is not one https address and host names, or names a name also served here, is refused', async () => {
  const bad = [null, [], { names: elsewhere.names }, { to: 'http://192.0.2.20', names: elsewhere.names }, { to: 'https://192.0.2.20/path', names: elsewhere.names },
    { to: elsewhere.to }, { to: elsewhere.to, names: [] }, { to: elsewhere.to, names: ['Moved.Example'] }];
  for (const served_elsewhere of bad) await assert.rejects(siteFile({ ...elsewhereFolders, served_elsewhere }), /caddy\.served_elsewhere/, JSON.stringify(served_elsewhere));
  await assert.rejects(siteFile({ ...elsewhereFolders, served_elsewhere: elsewhere, site_sockets: { 'moved.example.test': ['/run/example-sites/moved.example.test/http.sock'] } }), /served in one place/);
  await assert.rejects(siteFile({ ...elsewhereFolders, served_elsewhere: elsewhere, www_first_names: ['moved.example.test'] }), /served in one place/);
});

test('each name its own folder: Caddy reads a site with a name served elsewhere', { skip: spawnSync('caddy', ['version']).status !== 0 && 'caddy is not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'served-elsewhere-'));
  const path = join(dir, 'Caddyfile');
  writeFileSync(path, (await siteFile({ ...elsewhereFolders, served_elsewhere: elsewhere })).text);
  const adapted = spawnSync('caddy', ['adapt', '--config', path, '--adapter', 'caddyfile'], { encoding: 'utf8' });
  assert.equal(adapted.status, 0, adapted.stderr);
  const json = adapted.stdout;
  assert.match(json, /"tls":\{"server_name":"\{http\.request\.host\}"\}/);
  assert.match(json, /"dial":"192\.0\.2\.20:443"/);
});

// A name about to move (acme_challenge_elsewhere) sends only its ACME HTTP-01 check path to the other computer, with its own
// Host, so that computer gets its certificate while DNS still points here (Nov 25 2026: a name moved before its new host had a
// certificate and was locked out of new ones for an hour). Every other request is served here as before.
const challengeTo = { to: 'http://192.0.2.30', names: ['www.moving.example.test'] };
test('each name its own folder: a name about to move sends only its ACME check path there, before any page or program', async () => {
  const plain = (await siteFile(elsewhereFolders)).text;
  assert.doesNotMatch(plain, /@acme_challenge_elsewhere/, 'absent: no line');
  const text = (await siteFile({ ...elsewhereFolders, www_first_names: ['moving.example.test'], acme_challenge_elsewhere: challengeTo })).text;
  const https = text.slice(text.indexOf('https:// {'));
  assert.match(https, /\t@acme_challenge_elsewhere \{\n\t\thost www\.moving\.example\.test\n\t\tpath \/\.well-known\/acme-challenge\/\*\n\t\}\n\thandle @acme_challenge_elsewhere \{\n\t\treverse_proxy http:\/\/192\.0\.2\.30 \{\n\t\t\theader_up Host \{http\.request\.host\}\n/);
  assert.ok(https.indexOf('handle @acme_challenge_elsewhere') < https.indexOf('handle @page'), 'before any page or program of this computer');
  assert.doesNotMatch(text.slice(0, text.indexOf('https:// {')), /@acme_challenge_elsewhere/, 'the certificate question and the door address are unchanged');
  assert.doesNotMatch(text, /\{\{/);
});

test('an acme_challenge_elsewhere that is not one http address and host names, or names a name sent on or sent elsewhere, is refused', async () => {
  const bad = [null, [], { names: challengeTo.names }, { to: 'https://192.0.2.30', names: challengeTo.names }, { to: 'http://192.0.2.30/path', names: challengeTo.names },
    { to: challengeTo.to }, { to: challengeTo.to, names: [] }, { to: challengeTo.to, names: ['WWW.Moving.Example'] }];
  for (const acme_challenge_elsewhere of bad) await assert.rejects(siteFile({ ...elsewhereFolders, acme_challenge_elsewhere }), /caddy\.acme_challenge_elsewhere/, JSON.stringify(acme_challenge_elsewhere));
  await assert.rejects(siteFile({ ...elsewhereFolders, served_elsewhere: { to: 'https://192.0.2.20', names: ['www.moving.example.test'] }, acme_challenge_elsewhere: challengeTo }), /served_elsewhere/);
});

test('each name its own folder: Caddy reads a site with a name about to move, the check path proxied over plain HTTP', { skip: spawnSync('caddy', ['version']).status !== 0 && 'caddy is not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acme-challenge-elsewhere-'));
  const path = join(dir, 'Caddyfile');
  writeFileSync(path, (await siteFile({ ...elsewhereFolders, www_first_names: ['moving.example.test'], acme_challenge_elsewhere: challengeTo })).text);
  const adapted = spawnSync('caddy', ['adapt', '--config', path, '--adapter', 'caddyfile'], { encoding: 'utf8' });
  assert.equal(adapted.status, 0, adapted.stderr);
  const json = adapted.stdout;
  assert.match(json, /"path":\["\/\.well-known\/acme-challenge\/\*"\]/);
  assert.match(json, /"dial":"192\.0\.2\.30:80"/);
});

test('each name its own folder: the www redirect never takes an ACME check, so a name it sends on can have its check forwarded at its own name', async () => {
  const text = (await siteFile({ ...elsewhereFolders, acme_challenge_elsewhere: challengeTo })).text;
  const https = text.slice(text.indexOf('https:// {'));
  assert.match(https, /\t@not_canonical \{\n\t\t# An ACME[^\n]*\n\t\t# forwards[^\n]*\n\t\texpression \{host\} != \{canonical\}\n\t\tnot path \/\.well-known\/acme-challenge\/\*\n\t\}\n\tredir @not_canonical https:\/\/\{canonical\}\{uri\} 308/);
  assert.match(https, /host www\.moving\.example\.test\n\t\tpath \/\.well-known\/acme-challenge\/\*/, 'www.<name> of a bare name that answers itself is listed');
});

test('each name its own folder: Caddy reads the redirect that leaves out the ACME path', { skip: spawnSync('caddy', ['version']).status !== 0 && 'caddy is not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acme-not-redirected-'));
  const path = join(dir, 'Caddyfile');
  writeFileSync(path, (await siteFile({ ...elsewhereFolders, acme_challenge_elsewhere: challengeTo })).text);
  const adapted = spawnSync('caddy', ['adapt', '--config', path, '--adapter', 'caddyfile'], { encoding: 'utf8' });
  assert.equal(adapted.status, 0, adapted.stderr);
  assert.match(adapted.stdout, /"not":\[\{"path":\["\/\.well-known\/acme-challenge\/\*"\]\}\]/);
});

// A body past the front door's limit is refused by name, as the engine door refuses one past its own (Dec 2 2026, 4:16 PM CST: a
// 5 MB body got only Go's bare "Request Entity Too Large" at a front door, and its sender could not tell which hop, which
// limit or why). Run by the site's real Caddy, with an upstream that reads every body.
test('single name front door: a body past its limit is refused by name with the hop, both limits and the size sent', { skip: spawnSync('caddy', ['version']).status !== 0 && 'caddy is not installed' }, async () => {
  const { createServer } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const upstream = createServer((request, response) => { let length = 0; request.on('data', chunk => { length += chunk.length; }); request.on('end', () => response.end(JSON.stringify({ read: length }))); });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const free = createServer(); await new Promise(resolve => free.listen(0, '127.0.0.1', resolve));
  const port = free.address().port; await new Promise(resolve => free.close(resolve));
  const door = `http://127.0.0.1:${port}`;
  const rendered = (await siteFile({ site_file: 'single-name-front-door', door_host: door, engine_paths: [], request_max: '1KB', upload_max: '2KB', pages_root: '/var/lib/front-door-pages', routes: [], engine_routes: [], grace_period: '1s', pools: {} })).text;
  assert.match(rendered, /handle_errors 413 \{/);
  // Only what lets it run here changes: no admin port, no certificates, and the catch-all handler reads the body as the engine does.
  const text = rendered.slice(0, rendered.lastIndexOf(REFUSE)).replace('admin localhost:2019', 'admin off\n\tauto_https off')
    .replace('respond "Not found" 404', `reverse_proxy 127.0.0.1:${upstream.address().port}`);
  const dir = mkdtempSync(join(tmpdir(), 'front-door-413-'));
  writeFileSync(join(dir, 'Caddyfile'), text);
  const caddy = spawn('caddy', ['run', '--config', join(dir, 'Caddyfile'), '--adapter', 'caddyfile'], { stdio: 'ignore' });
  try {
    const post = async (bytes, type) => {
      for (let tries = 0; ; tries += 1) {
        try {
          const answer = await fetch(`${door}/a/thing`, { method: 'POST', headers: { 'content-type': type }, body: 'x'.repeat(bytes) });
          return { status: answer.status, type: answer.headers.get('content-type'), body: await answer.text() };
        } catch (error) { if (tries > 100) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
      }
    };
    const within = await post(500, 'application/json');
    assert.equal(within.status, 200, within.body);
    const refused = await post(5000, 'application/json');
    assert.equal(refused.status, 413);
    assert.equal(refused.type, 'application/json');
    const named = JSON.parse(refused.body);
    assert.equal(named.error, 'request_too_large');
    assert.equal(named.refused_by, `the front door at ${door}`);
    assert.equal(named.limit, '1KB');
    assert.equal(named.upload_limit, '2KB');
    assert.equal(named.sent_bytes, '5000', 'the size the caller said it sent');
    assert.match(named.said, /by reference/);
    const upload = await post(1500, 'application/octet-stream');
    assert.equal(upload.status, 200, 'a raw upload is held to upload_max, not request_max');
    const bigUpload = await post(5000, 'application/octet-stream');
    assert.equal(bigUpload.status, 413);
    assert.equal(JSON.parse(bigUpload.body).error, 'request_too_large');
  } finally {
    caddy.kill();
    upstream.close();
  }
});
