// The install line a site gives, run for real with sh against a stand-in site serving write-site-pages.mjs's pages:
// the command lands on PATH, the site file names that site, and `example sign-in` then needs no address.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import settings from '../do-work/command.json' with { type: 'json' };
import { sitePages, writeSitePages } from '../do-work/write-site-pages.mjs';
import { expand, speakFor } from '../do-work/command.mjs';

const serve = folder => new Promise(resolve => {
  const server = createServer((request, response) => {
    try { response.writeHead(200).end(readFileSync(join(folder, decodeURIComponent(new URL(request.url, 'http://x').pathname)))); }
    catch { response.writeHead(404).end(); }
  });
  server.listen(0, '127.0.0.1', () => resolve(server));
});

// Run without blocking: the stand-in site answers in this same process.
// A made-up site: the tool names no product, so the site's own name and command word are all its pages and its command wear.
const SITE = { name: 'Acme Co', cli: 'acmeco' };
// Where the installed command keeps its state on this computer: its site's support folder (command.json support), read with the
// environment the install runs in (HOME and PATH only).
const siteRules = structuredClone(settings);
speakFor({ cli: SITE.cli, site_name: SITE.name }, siteRules);
const stateIn = home => expand(siteRules.state_folder, home, { rules: siteRules, env: {} });

const run = (command, args, env) => new Promise(resolve => {
  const child = spawn(command, args, { env });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('close', status => resolve({ status, stdout, stderr }));
});
const install = (origin, home, path) => run('sh', ['-c', `curl -fsSL ${origin}/cli/install | sh`], { HOME: home, PATH: path, SHELL: '/bin/zsh' });

test('the site pages name only their own site, and carry every file the program needs', () => {
  const pages = sitePages('https://acme.test', SITE);
  const named = Object.fromEntries(pages.map(row => [row.page, row.bytes.toString('utf8')]));
  assert.equal(JSON.parse(named['cli/client.json']).client_id, 'https://acme.test/cli/client.json');
  assert.equal(JSON.parse(named['cli/client.json']).client_name, 'Acme Co command line');
  const pagesClient = JSON.parse(named['pages/tool:serve-the-task-pages/client.json']);
  assert.deepEqual([pagesClient.client_id, pagesClient.client_name, pagesClient.application_type], ['https://acme.test/pages/tool:serve-the-task-pages/client.json', 'Acme Co task pages', 'native']);
  assert.ok(pagesClient.redirect_uris.every(uri => /^http:\/\/127\.0\.0\.1\/pages\//.test(uri)), 'a loopback redirect with no port');
  assert.match(named['cli/install'], /^origin='https:\/\/acme\.test'$/m);
  assert.match(named['cli/install'], /^cli='acmeco'$/m);
  assert.ok(!/\{(origin|site|cli|program)\}/.test(named['cli/install']));
  assert.ok(!/example/i.test(named['cli/install'].split('\n').filter(line => !line.startsWith('#')).join('\n').replace(`'${settings.install.files[0]}'`, '')), 'the install line names no product but the site');
  assert.deepEqual(named['cli/program/files.txt'].trim().split('\n'), settings.install.files);
  for (const name of settings.install.files) assert.ok(pages.some(row => row.page === `cli/program/${name}`), name);
  for (const bad of ['http://acme.test', 'https://acme.test/path', 'acme.test']) assert.throws(() => sitePages(bad, SITE), /not an origin/, bad);
  for (const bad of [{ name: "O'Neil", cli: 'x' }, { name: 'X', cli: 'Bad Name' }, {}]) assert.throws(() => sitePages('https://acme.test', bad), /the site's (name|command word) must be/, JSON.stringify(bad));
});

test('the install line puts the site\'s command on PATH and names its site; run again it changes nothing it should not', async () => {
  const pages = tempFolder(join(tmpdir(), 'example-site-'));
  const server = await serve(pages);
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    writeSitePages(origin, SITE, pages);
    const home = tempFolder(join(tmpdir(), 'example-home-'));
    const bin = join(home, '.local/bin');
    mkdirSync(bin, { recursive: true });
    const other = join(home, 'another-programs-bin');
    mkdirSync(other);
    const path = `${other}:${bin}:/usr/bin:/bin:${join(process.execPath, '..')}`;
    const first = await install(origin, home, path);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout.trim(), 'Acme Co is installed. Now type: acmeco sign-in', '~/.local/bin is on PATH, so no new terminal');
    assert.ok(!existsSync(join(other, 'acmeco')), 'another program\'s folder on PATH is never used');
    assert.equal(readlinkSync(join(bin, 'acmeco')), join(stateIn(home), 'program', settings.install.files[0]));
    assert.deepEqual(JSON.parse(readFileSync(join(stateIn(home), settings.site_file), 'utf8')), { origin, site_name: 'Acme Co', cli: 'acmeco' });
    const help = await run(join(bin, 'acmeco'), ['help'], { HOME: home, PATH: path });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /^acmeco: .* your Acme Co's tools/);
    assert.match(help.stdout, /acmeco sign-in/);
    assert.ok(!/example/i.test(help.stdout), 'the installed command speaks only for its site');
    assert.equal((await install(origin, home, path)).status, 0, 'a second install replaces the first');
    // Another site whose site chose the same command word: it would take this one's link and state, so nothing changes.
    const otherPages = tempFolder(join(tmpdir(), 'other-site-'));
    const otherServer = await serve(otherPages);
    try {
      const otherOrigin = `http://127.0.0.1:${otherServer.address().port}`;
      writeSitePages(otherOrigin, SITE, otherPages);
      const refused = await install(otherOrigin, home, path);
      assert.equal(refused.status, 1);
      assert.match(refused.stdout, new RegExp(`acmeco on this computer is already the command of ${origin}`));
      assert.equal(JSON.parse(readFileSync(join(stateIn(home), settings.site_file), 'utf8')).origin, origin, 'the first site keeps its command');
    } finally { otherServer.close(); }
  } finally { server.close(); }
});

test('an install over an older one moves its state into the support folder once, by rename, and points its link there', async () => {
  const pages = tempFolder(join(tmpdir(), 'example-site-'));
  const server = await serve(pages);
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    writeSitePages(origin, SITE, pages);
    const home = tempFolder(join(tmpdir(), 'example-home-'));
    const bin = join(home, '.local/bin');
    mkdirSync(bin, { recursive: true });
    const path = `${bin}:/usr/bin:/bin:${join(process.execPath, '..')}`;
    // The older layout: the state in the folder named for the command in the home folder, the link pointing into it.
    const older = join(home, `.${SITE.cli}`, 'cli');
    mkdirSync(join(older, 'program'), { recursive: true });
    writeFileSync(join(older, 'program', settings.install.files[0]), '// an older program\n');
    writeFileSync(join(older, 'key'), 'held key bytes', { mode: 0o600 });
    writeFileSync(join(older, settings.held_file), '{"held":true}', { mode: 0o600 });
    writeFileSync(join(older, settings.site_file), JSON.stringify({ origin, site_name: SITE.name, cli: SITE.cli }));
    symlinkSync(join(older, 'program', settings.install.files[0]), join(bin, SITE.cli));
    const keyInode = statSync(join(older, 'key')).ino;
    const ran = await install(origin, home, path);
    assert.equal(ran.status, 0, ran.stderr);
    const state = stateIn(home);
    assert.equal(statSync(join(state, 'key')).ino, keyInode, 'the key is the same file, moved by rename');
    assert.equal(readFileSync(join(state, 'key'), 'utf8'), 'held key bytes');
    assert.equal(readFileSync(join(state, settings.held_file), 'utf8'), '{"held":true}', 'every held task is kept');
    assert.ok(!existsSync(join(home, `.${SITE.cli}`)), 'the older folder is gone');
    assert.equal(readlinkSync(join(bin, SITE.cli)), join(state, 'program', settings.install.files[0]));
    assert.deepEqual(readFileSync(join(state, 'program', settings.install.files[0])), readFileSync(new URL(`../do-work/${settings.install.files[0]}`, import.meta.url)), 'the new program replaced the older one');
    const help = await run(join(bin, SITE.cli), ['help'], { HOME: home, PATH: path });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /^acmeco: .* your Acme Co's tools/);
    assert.equal((await install(origin, home, path)).status, 0, 'run again, nothing is left to move');
    assert.equal(readFileSync(join(state, 'key'), 'utf8'), 'held key bytes');
  } finally { server.close(); }
});

test('a separate download site installs the command with its original sign-in identity', async () => {
  const pages = tempFolder(join('/tmp', 'separate-command-download-'));
  const server = await serve(pages);
  const download = 'http://127.0.0.1:' + server.address().port;
  const signIn = 'https://acme.test';
  try {
    writeSitePages(signIn, { ...SITE, download_origin: download }, pages);
    const home = tempFolder(join('/tmp', 'separate-command-home-'));
    const bin = join(home, '.local/bin');
    const ran = await install(download, home, bin + ':/usr/bin:/bin:' + join(process.execPath, '..'));
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(stateIn(home), settings.site_file), 'utf8')),
      { origin: signIn, site_name: SITE.name, cli: SITE.cli });
    assert.equal(JSON.parse(readFileSync(join(pages, 'cli/client.json'), 'utf8')).client_id, signIn + '/cli/client.json');
    assert.throws(() => sitePages(signIn, { ...SITE, download_origin: download + '/folder' }), /not an origin/);
  } finally { server.close(); }
});

test('with no folder of its own on PATH it adds ~/.local/bin to the shell\'s start file once and says to open a new terminal; a file it did not make is left alone', async () => {
  const pages = tempFolder(join(tmpdir(), 'example-site-'));
  const server = await serve(pages);
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    writeSitePages(origin, SITE, pages);
    const home = tempFolder(join(tmpdir(), 'example-home-'));
    const path = `/usr/bin:/bin:${join(process.execPath, '..')}`;
    const said = await install(origin, home, path);
    assert.equal(said.status, 0, said.stderr);
    assert.equal(said.stdout.trim(), 'Acme Co is installed. Open a new terminal, then type: acmeco sign-in');
    assert.ok(existsSync(join(home, '.local/bin/acmeco')));
    await install(origin, home, path);
    assert.equal(readFileSync(join(home, '.zshrc'), 'utf8').match(/\.local\/bin/g).length, 1, 'the start file gains the line once');
    const other = tempFolder(join(tmpdir(), 'example-home-'));
    mkdirSync(join(other, '.local/bin'), { recursive: true });
    writeFileSync(join(other, '.local/bin/acmeco'), 'someone else\'s');
    const refused = await install(origin, other, path);
    assert.equal(refused.status, 1);
    assert.equal(readFileSync(join(other, '.local/bin/acmeco'), 'utf8'), 'someone else\'s');
  } finally { server.close(); }
});

test('with no Node.js 22 the install line says where to get it and changes nothing', () => {
  const home = tempFolder(join(tmpdir(), 'example-home-'));
  const fakeBin = tempFolder(join(tmpdir(), 'old-node-'));
  writeFileSync(join(fakeBin, 'node'), '#!/bin/sh\necho 18\n', { mode: 0o755 });
  const script = sitePages('https://acme.test', SITE).find(row => row.page === 'cli/install').bytes.toString('utf8');
  const said = spawnSync('sh', ['-c', script], { env: { HOME: home, PATH: `${fakeBin}:/usr/bin:/bin` }, encoding: 'utf8' });
  assert.equal(said.status, 1);
  assert.match(said.stdout, /Node\.js 22 or newer.*nodejs\.org/);
  assert.ok(!existsSync(stateIn(home)));
});

test('a site named in any script gets its pages, and a name that could break the install line is refused', () => {
  for (const name of ['Café Lumière', '日本ラボ', 'Ωmega Co']) {
    const pages = sitePages('https://acme.test', { name, cli: 'acmeco' });
    assert.ok(pages.find(row => row.page === 'cli/client.json').bytes.toString('utf8').includes(name), name);
  }
  for (const name of ["it's", 'a"b', 'a\\b', 'a`b', 'a$b', 'a\nb', ' padded']) assert.throws(() => sitePages('https://acme.test', { name, cli: 'acmeco' }), /no quote/, JSON.stringify(name));
});
