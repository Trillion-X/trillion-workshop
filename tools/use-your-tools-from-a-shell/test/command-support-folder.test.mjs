// tools/use-your-tools-from-a-shell/test/command-support-folder.test.mjs
//
// Every place the command keeps is under one support folder per computer (command.json `support`, {support} in a path): the folder
// {CLI}_SUPPORT names, else macOS's Library/Application Support/{site_name}, Linux's XDG state folder, Windows' LOCALAPPDATA. The
// command finds its site there by the site's own name, and an older install's state is moved there once, by rename.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { carryAgainAfterMove, expand, installedCli, installedSites, moveOlderState, namesOfStateFolder, siteOf, speakFor, supportFolder } from '../do-work/command.mjs';
import settings from '../do-work/command.json' with { type: 'json' };

const unfilled = () => structuredClone(settings);
const filled = (site = { cli: 'acmeco', site_name: 'Acme Co' }) => { const rules = unfilled(); speakFor(site, rules); return rules; };
const home = t => { const folder = mkdtempSync(join(tmpdir(), 'support-home-')); t.after(() => rmSync(folder, { recursive: true, force: true })); return folder; };
const keepSite = (folder, site) => { mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, 'site.json'), JSON.stringify(site)); return folder; };

test('the support folder is the platform\'s own, and {CLI}_SUPPORT, when it is an absolute path, comes first', t => {
  const rules = filled(), person = home(t);
  const at = (platform, env = {}) => supportFolder({ rules, home: person, env, platform });
  assert.equal(at('darwin'), join(person, 'Library/Application Support/Acme Co'));
  assert.equal(at('linux'), join(person, '.local/state/acmeco'));
  assert.equal(at('linux', { XDG_STATE_HOME: join(person, 'state') }), join(person, 'state/acmeco'));
  assert.equal(at('linux', { XDG_STATE_HOME: 'relative/state' }), join(person, '.local/state/acmeco'), 'a relative XDG_STATE_HOME is ignored, as XDG says');
  assert.equal(at('win32', { LOCALAPPDATA: join(person, 'local') }), join(person, 'local/Acme Co'));
  assert.equal(at('win32'), join(person, 'AppData/Local/Acme Co'));
  assert.equal(at('freebsd'), join(person, '.local/state/acmeco'), 'a platform not listed takes `other`');
  for (const platform of ['darwin', 'linux', 'win32']) assert.equal(at(platform, { ACMECO_SUPPORT: join(person, 'acme') }), join(person, 'acme'), platform);
  assert.equal(at('darwin', { ACMECO_SUPPORT: 'not/absolute' }), join(person, 'Library/Application Support/Acme Co'));
});

test('every place the settings keep under {support} is resolved there, and ~ is still the home folder', t => {
  const rules = filled(), person = home(t);
  const where = { rules, env: {}, platform: 'darwin' };
  const support = join(person, 'Library/Application Support/Acme Co');
  assert.equal(expand(rules.state_folder, person, where), join(support, 'cli'));
  assert.equal(expand(rules.key_file, person, where), join(support, 'cli/key'));
  assert.equal(expand(rules.install.folder, person, where), join(support, 'cli/program'));
  assert.equal(expand(rules.install.link, person, where), join(person, '.local/bin/acmeco'));
  assert.equal(expand(join(person, 'kept'), person, where), join(person, 'kept'));
  for (const place of [settings.state_folder, settings.key_file, settings.install.folder]) assert.ok(place.startsWith('{support}/'), place);
});

test('a state folder\'s own path names its site: macOS by the site\'s name, Linux by its command', t => {
  const rules = unfilled(), person = home(t);
  assert.deepEqual(namesOfStateFolder(join(person, 'Library/Application Support/Acme Co/cli'), { rules, home: person, env: {}, platform: 'darwin' }), { site_name: 'Acme Co' });
  assert.deepEqual(namesOfStateFolder(join(person, '.local/state/acmeco/cli'), { rules, home: person, env: {}, platform: 'linux' }), { cli: 'acmeco' });
  assert.deepEqual(namesOfStateFolder(join(person, 'xdg/acmeco/cli'), { rules, home: person, env: { XDG_STATE_HOME: join(person, 'xdg') }, platform: 'linux' }), { cli: 'acmeco' });
  assert.deepEqual(namesOfStateFolder(join(person, 'elsewhere/acmeco/cli'), { rules, home: person, env: {}, platform: 'linux' }), {});
});

test('the site is found where the support folder keeps it, by its command word, whatever the folder is named', t => {
  const person = home(t);
  const mac = { rules: unfilled(), home: person, env: {}, platform: 'darwin' };
  assert.deepEqual(siteOf({ invoked: 'acmeco', ...mac }), { cli: 'acmeco', site_name: 'acmeco' }, 'no site installed: the name it was run by');
  assert.equal(installedCli(mac), null);
  const state = keepSite(join(person, 'Library/Application Support/Acme Co/cli'), { origin: 'https://acme.test', site_name: 'Acme Co', cli: 'acmeco' });
  assert.deepEqual(siteOf({ invoked: 'acmeco', ...mac }), { cli: 'acmeco', site_name: 'Acme Co' });
  assert.deepEqual(siteOf({ invoked: 'othercli', ...mac }), { cli: 'othercli', site_name: 'othercli' }, 'another command word is not this site');
  assert.equal(installedCli(mac), 'acmeco');
  assert.deepEqual(installedSites(mac).map(row => [row.folder, row.site_name]), [[state, 'Acme Co']]);
  // The installed program, run by its link, reads the site of the state folder it is in.
  mkdirSync(join(state, 'program'), { recursive: true });
  writeFileSync(join(state, 'program/command.mjs'), '');
  mkdirSync(join(person, 'bin'));
  symlinkSync(join(state, 'program/command.mjs'), join(person, 'bin/acme-link'));
  assert.deepEqual(siteOf({ invoked: join(person, 'bin/acme-link'), ...mac }), { cli: 'acmeco', site_name: 'Acme Co' });
  // A second site: a tool run under its own name never guesses between them.
  keepSite(join(person, 'Library/Application Support/Beta/cli'), { origin: 'https://beta.test', site_name: 'Beta', cli: 'beta' });
  assert.equal(installedCli(mac), null);
  assert.deepEqual(siteOf({ invoked: 'beta', ...mac }), { cli: 'beta', site_name: 'Beta' });
});

test('on Linux the site is in the XDG state folder named for its command, and {CLI}_SUPPORT moves one site elsewhere', t => {
  const person = home(t);
  const linux = { rules: unfilled(), home: person, env: {}, platform: 'linux' };
  keepSite(join(person, '.local/state/acmeco/cli'), { site_name: 'Acme Co', cli: 'acmeco' });
  assert.equal(installedCli(linux), 'acmeco');
  assert.deepEqual(siteOf({ invoked: 'acmeco', ...linux }), { cli: 'acmeco', site_name: 'Acme Co' });
  const xdg = join(person, 'xdg');
  keepSite(join(xdg, 'acmeco/cli'), { site_name: 'Acme Co XDG', cli: 'acmeco' });
  assert.deepEqual(siteOf({ invoked: 'acmeco', ...linux, env: { XDG_STATE_HOME: xdg } }), { cli: 'acmeco', site_name: 'Acme Co XDG' }, 'only the first platform way that stands here is read');
  const elsewhere = keepSite(join(person, 'elsewhere/cli'), { site_name: 'Moved', cli: 'acmeco' });
  const moved = { ...linux, env: { ACMECO_SUPPORT: join(person, 'elsewhere') } };
  assert.deepEqual(siteOf({ invoked: 'acmeco', ...moved }), { cli: 'acmeco', site_name: 'Moved' });
  assert.ok(installedSites(moved).some(row => row.folder === elsewhere && row.cli === 'acmeco'));
});

test('until its state has moved, a site is found in the older folder, and never once the support folder holds one', t => {
  const person = home(t);
  const mac = { rules: unfilled(), home: person, env: {}, platform: 'darwin' };
  keepSite(join(person, '.acmeco/cli'), { site_name: 'Acme Co', cli: 'acmeco' });
  assert.deepEqual(siteOf({ invoked: 'acmeco', ...mac }), { cli: 'acmeco', site_name: 'Acme Co' });
  assert.equal(installedCli(mac), 'acmeco');
  keepSite(join(person, 'Library/Application Support/Acme Co/cli'), { site_name: 'Acme Co', cli: 'acmeco' });
  assert.deepEqual(installedSites(mac).map(row => row.folder), [join(person, 'Library/Application Support/Acme Co/cli')]);
});

test('an older install\'s state moves into the support folder once, by rename, with its link; a thing both hold stays and is named', t => {
  const person = home(t);
  const rules = filled();
  const mac = { rules, home: person, env: {}, platform: 'darwin' };
  const older = join(person, '.acmeco/cli');
  mkdirSync(join(older, 'program'), { recursive: true });
  writeFileSync(join(older, 'program/command.mjs'), '// installed\n');
  writeFileSync(join(older, 'key'), 'key bytes', { mode: 0o600 });
  writeFileSync(join(older, 'held.json'), '{"held":1}');
  mkdirSync(join(person, '.local/bin'), { recursive: true });
  symlinkSync(join(older, 'program/command.mjs'), join(person, '.local/bin/acmeco'));
  const inode = statSync(join(older, 'key')).ino;
  const to = expand(rules.state_folder, person, mac);
  assert.deepEqual(moveOlderState(mac), [{ from: older, to, outcome: 'moved', moved: ['*'], link: join(person, '.local/bin/acmeco') }]);
  assert.equal(statSync(join(to, 'key')).ino, inode, 'moved by rename: the same file');
  assert.equal(readFileSync(join(to, 'held.json'), 'utf8'), '{"held":1}');
  assert.ok(!existsSync(join(person, '.acmeco')), 'the emptied folders are removed');
  assert.ok(existsSync(person), 'never the home folder');
  assert.equal(readlinkSync(join(person, '.local/bin/acmeco')), join(to, 'program/command.mjs'));
  assert.deepEqual(moveOlderState(mac), [], 'once: nothing is left to move');

  // Both hold a thing: the new one is kept, the older one stays where it was and is named; the rest moves.
  mkdirSync(older, { recursive: true });
  writeFileSync(join(older, 'key'), 'an older key');
  writeFileSync(join(older, 'run-untils.json'), '{}');
  const [row] = moveOlderState(mac);
  assert.deepEqual([row.outcome, row.left], ['moved_except', ['key']]);
  assert.equal(readFileSync(join(to, 'key'), 'utf8'), 'key bytes');
  assert.ok(existsSync(join(to, 'run-untils.json')));
  assert.equal(readFileSync(join(older, 'key'), 'utf8'), 'an older key');
});

test('many first runs at once: exactly one moves each thing, and none fails', async t => {
  const person = home(t);
  const older = join(person, '.acmeco/cli');
  mkdirSync(join(older, 'program'), { recursive: true });
  for (let n = 0; n < 200; n += 1) writeFileSync(join(older, `state-${n}.json`), `{"n":${n}}`);
  writeFileSync(join(older, 'key'), 'key bytes', { mode: 0o600 });
  // Every run starts its move at the same moment (the next whole 1.5 s), as the mover's readbacks did: with the first version
  // 5 of 128 such runs died with ENOENT renaming the folder another run had just moved.
  const script = `const m = await import(${JSON.stringify(new URL('../do-work/command.mjs', import.meta.url).href)});
const rules = structuredClone((await import(${JSON.stringify(new URL('../do-work/command.json', import.meta.url).href)}, { with: { type: 'json' } })).default);
m.speakFor({ cli: 'acmeco', site_name: 'Acme Co' }, rules);
await new Promise(done => setTimeout(done, 1500 - (Date.now() % 1500)));
process.stdout.write(JSON.stringify(m.moveOlderState({ rules, home: process.argv[1], env: {}, platform: 'darwin' })));`;
  const runs = await Promise.all(Array.from({ length: 12 }, () => new Promise(done => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, person], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', status => done({ status, out, err }));
  })));
  for (const run of runs) assert.equal(run.status, 0, run.err);
  const to = expand(filled().state_folder, person, { rules: filled(), env: {}, platform: 'darwin' });
  assert.equal(readFileSync(join(to, 'key'), 'utf8'), 'key bytes');
  for (let n = 0; n < 200; n += 1) assert.equal(readFileSync(join(to, `state-${n}.json`), 'utf8'), `{"n":${n}}`);
  assert.ok(!existsSync(join(person, '.acmeco')), 'the older folder is gone');
  assert.ok(runs.every(run => JSON.parse(run.out).every(row => !row.left)), 'no run names a thing left behind');
});

test('a carrier that ran from the moved folder is installed again from the new place, run as the command\'s link', async t => {
  const person = home(t);
  const rules = filled();
  const state = expand(rules.state_folder, person, { rules });
  const asked = [];
  const carry = async (context, options) => { asked.push({ site: context.state.site(), program: options.program }); return { installed: true }; };
  assert.equal(await carryAgainAfterMove([], { rules, home: person, carry }), null, 'nothing moved: nothing installed again');
  mkdirSync(join(state, rules.carry.state), { recursive: true });
  writeFileSync(join(state, rules.site_file), JSON.stringify({ origin: 'https://acme.test', site_name: 'Acme Co', cli: 'acmeco' }));
  assert.equal(await carryAgainAfterMove([{ outcome: 'moved', moved: ['run-untils.json', 'kept-connection.sock'] }], { rules, home: person, carry }), null,
    'an older program\'s files moved again never reinstall the carrier');
  assert.equal(asked.length, 0);
  assert.deepEqual(await carryAgainAfterMove([{ outcome: 'moved', moved: [rules.carry.state] }], { rules, home: person, carry }), { installed: true });
  assert.deepEqual(await carryAgainAfterMove([{ outcome: 'moved', moved: ['*'] }], { rules, home: person, carry }), { installed: true });
  assert.equal(asked[0].site, 'https://acme.test');
  assert.equal(asked[0].program.at(-1), join(person, '.local/bin/acmeco'));
  const failing = async () => { throw new Error('no init row'); };
  assert.equal(await carryAgainAfterMove([{ outcome: 'moved', moved: ['*'] }], { rules, home: person, carry: failing }), null, 'a carrier that cannot be installed again leaves the move standing');
});

test('the published resolver names any tool\'s place under the support folder, as the command names its own', async t => {
  const person = home(t);
  const part = JSON.parse(readFileSync(new URL('../part.json', import.meta.url), 'utf8'));
  assert.ok(part.public.includes('read-data/support-folder.mjs'), 'other tools import it by its published address');
  // Its own process: the resolver speaks for the site installed in that process's home, as a tool run on a computer does.
  keepSite(join(person, '.local/state/example/cli'), { origin: 'https://example.test', site_name: 'Example', cli: 'example' });
  const script = `const m = await import(${JSON.stringify(new URL('../read-data/support-folder.mjs', import.meta.url).href)});
const where = { platform: 'linux', env: {} };
process.stdout.write(JSON.stringify([m.supportRoot(where), m.supportPlace('{support}/hearing/sessions.json', where), m.commandPlace('key_file', where)]));`;
  const ran = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { HOME: person, PATH: process.env.PATH }, encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  const root = join(person, '.local/state/example');
  assert.deepEqual(JSON.parse(ran.stdout), [root, join(root, 'hearing/sessions.json'), join(root, 'cli/key')]);
});

test('a tool\'s place takes what the older install kept there, once, by rename; a place that holds something keeps it', async t => {
  const { supportPlaceMovedFrom } = await import('../read-data/support-folder.mjs');
  const person = home(t);
  keepSite(join(person, '.local/state/example/cli'), { cli: 'example', site_name: 'Example' });
  const where = { home: person, env: {}, platform: 'linux' };
  const root = join(person, '.local/state/example');
  // Nothing older: nothing moves, and the place is answered.
  assert.deepEqual(supportPlaceMovedFrom('{support}/listening', '~/.example/listening', where), { place: join(root, 'listening'), moved: false, left: null });
  // The older folder, with a cursor in it, is moved whole; the second ask finds it moved.
  mkdirSync(join(person, '.example/keep-written-files'), { recursive: true });
  writeFileSync(join(person, '.example/keep-written-files/sent.json'), '{"sent":1}');
  assert.deepEqual(supportPlaceMovedFrom('{support}/keep-written-files', '~/.example/keep-written-files', where), { place: join(root, 'keep-written-files'), moved: true, left: null });
  assert.equal(readFileSync(join(root, 'keep-written-files/sent.json'), 'utf8'), '{"sent":1}');
  assert.equal(existsSync(join(person, '.example/keep-written-files')), false);
  assert.equal(supportPlaceMovedFrom('{support}/keep-written-files', '~/.example/keep-written-files', where).moved, false);
  // A place the new code already made and left empty takes the older one.
  mkdirSync(join(root, 'work-consumer'), { recursive: true });
  mkdirSync(join(person, '.example/work-consumer'), { recursive: true });
  writeFileSync(join(person, '.example/work-consumer/claude.json'), '[1]');
  assert.equal(supportPlaceMovedFrom('{support}/work-consumer', '~/.example/work-consumer', where).moved, true);
  assert.equal(readFileSync(join(root, 'work-consumer/claude.json'), 'utf8'), '[1]');
  // A place that already holds state keeps it, and the older one stays and is named.
  mkdirSync(join(root, 'take-open-work'), { recursive: true });
  writeFileSync(join(root, 'take-open-work/resting.json'), 'new');
  mkdirSync(join(person, '.example/take-open-work'), { recursive: true });
  writeFileSync(join(person, '.example/take-open-work/resting.json'), 'old');
  assert.deepEqual(supportPlaceMovedFrom('{support}/take-open-work', '~/.example/take-open-work', where),
    { place: join(root, 'take-open-work'), moved: false, left: join(person, '.example/take-open-work') });
  assert.equal(readFileSync(join(root, 'take-open-work/resting.json'), 'utf8'), 'new');
  // A held place takes each thing it lacks from the older one, one by one; a thing both hold stays in both places, as found
  // (Dec 17 2026: record-every-message's place held 7,559 cursors and 20 more were only in ~/.trillion/record-every-message).
  mkdirSync(join(root, 'record-every-message'), { recursive: true });
  writeFileSync(join(root, 'record-every-message/a.json'), 'new a');
  mkdirSync(join(person, '.example/record-every-message'), { recursive: true });
  writeFileSync(join(person, '.example/record-every-message/a.json'), 'old a');
  writeFileSync(join(person, '.example/record-every-message/b.json'), 'old b');
  assert.deepEqual(supportPlaceMovedFrom('{support}/record-every-message', '~/.example/record-every-message', where),
    { place: join(root, 'record-every-message'), moved: true, things: ['b.json'], left: join(person, '.example/record-every-message') });
  assert.equal(readFileSync(join(root, 'record-every-message/a.json'), 'utf8'), 'new a');
  assert.equal(readFileSync(join(root, 'record-every-message/b.json'), 'utf8'), 'old b');
  assert.equal(readFileSync(join(person, '.example/record-every-message/a.json'), 'utf8'), 'old a');
  assert.equal(existsSync(join(person, '.example/record-every-message/b.json')), false);
  assert.deepEqual(supportPlaceMovedFrom('{support}/record-every-message', '~/.example/record-every-message', where),
    { place: join(root, 'record-every-message'), moved: false, left: join(person, '.example/record-every-message') }, 'once: nothing more to take');
  // With no older place named, the older place is the installed command's home dot-folder: ~/.<cli>/<name>.
  mkdirSync(join(person, '.example/agent-receiver'), { recursive: true });
  writeFileSync(join(person, '.example/agent-receiver/inbox.json'), '[]');
  assert.deepEqual(supportPlaceMovedFrom('{support}/agent-receiver', undefined, where), { place: join(root, 'agent-receiver'), moved: true, left: null });
  assert.equal(readFileSync(join(root, 'agent-receiver/inbox.json'), 'utf8'), '[]');
  // A file moves as a folder does.
  writeFileSync(join(person, '.example/installed-programs.json'), '{}');
  assert.equal(supportPlaceMovedFrom('{support}/installed-programs.json', '~/.example/installed-programs.json', where).moved, true);
  assert.equal(readFileSync(join(root, 'installed-programs.json'), 'utf8'), '{}');
});

test('many first runs of a tool at once: exactly one moves its older place, and none fails', async t => {
  const person = home(t);
  keepSite(join(person, '.local/state/example/cli'), { cli: 'example', site_name: 'Example' });
  mkdirSync(join(person, '.example/listening'), { recursive: true });
  writeFileSync(join(person, '.example/listening/on.json'), 'true');
  const script = `const m = await import(${JSON.stringify(new URL('../read-data/support-folder.mjs', import.meta.url).href)});
process.stdout.write(JSON.stringify(m.supportPlaceMovedFrom('{support}/listening', '~/.example/listening', { platform: 'linux', env: {} })));`;
  const runs = Array.from({ length: 8 }, () => new Promise(done => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { HOME: person, PATH: process.env.PATH } });
    let out = '', err = '';
    child.stdout.on('data', bytes => { out += bytes; });
    child.stderr.on('data', bytes => { err += bytes; });
    child.on('exit', code => done({ code, out, err }));
  }));
  const answers = await Promise.all(runs);
  for (const { code, err } of answers) assert.equal(code, 0, err);
  assert.equal(answers.filter(({ out }) => JSON.parse(out).moved).length, 1);
  assert.equal(readFileSync(join(person, '.local/state/example/listening/on.json'), 'utf8'), 'true');
});

test('with no older folder, or a link that is not this command\'s, nothing is moved or changed', t => {
  const person = home(t);
  const mac = { rules: filled(), home: person, env: {}, platform: 'darwin' };
  assert.deepEqual(moveOlderState(mac), []);
  mkdirSync(join(person, '.acmeco/cli'), { recursive: true });
  mkdirSync(join(person, '.local/bin'), { recursive: true });
  writeFileSync(join(person, '.local/bin/acmeco'), 'someone else\'s file');
  const [row] = moveOlderState(mac);
  assert.equal(row.outcome, 'moved');
  assert.equal(row.link, undefined);
  assert.equal(readFileSync(join(person, '.local/bin/acmeco'), 'utf8'), 'someone else\'s file');
});

test('the resolver has one source: support-folder.mjs and its json import only node and each other, and the command keeps no copy', () => {
  const source = readFileSync(new URL('../read-data/support-folder.mjs', import.meta.url), 'utf8');
  const imported = [...source.matchAll(/^import .* from '([^']+)'/gm)].map(match => match[1]);
  assert.deepEqual(imported.filter(name => !name.startsWith('node:')), ['./support-folder.json']);
  const own = JSON.parse(readFileSync(new URL('../do-work/command.json', import.meta.url), 'utf8'));
  for (const name of ['support', 'state_folder', 'site_file', 'key_file']) assert.equal(Object.hasOwn(own, name), false, `command.json keeps no ${name}`);
  const command = readFileSync(new URL('../do-work/command.mjs', import.meta.url), 'utf8');
  for (const name of ['supportWay', 'supportWays', 'NAME_PATTERNS', 'namePattern', 'named', 'fill', 'homePath']) {
    assert.equal(new RegExp(`^(export )?const ${name} =`, 'm').test(command), false, `command.mjs defines no top-level ${name}`);
  }
  for (const [packed, owner] of [['packs/tools/use-your-tools-from-a-shell/read-data/support-folder.mjs', 'support-folder.mjs'], ['packs/tools/use-your-tools-from-a-shell/read-data/support-folder.json', 'support-folder.json']]) {
    assert.equal(readFileSync(new URL(`../do-work/${packed}`, import.meta.url), 'utf8'), readFileSync(new URL(`../read-data/${owner}`, import.meta.url), 'utf8'), `${packed} is its owner's bytes`);
  }
});

test('a copy of the two files in another tool finds the installed site by itself, on macOS by its site name, with a space in the path', t => {
  const person = home(t);
  const tool = join(person, 'another-tool/read-data');
  mkdirSync(tool, { recursive: true });
  for (const name of ['support-folder.mjs', 'support-folder.json']) writeFileSync(join(tool, name), readFileSync(new URL(`../read-data/${name}`, import.meta.url)));
  keepSite(join(person, 'Library/Application Support/Acme Co/cli'), { origin: 'https://acme.test', site_name: 'Acme Co', cli: 'acmeco' });
  const script = `const m = await import(${JSON.stringify(new URL(`file://${join(tool, 'support-folder.mjs')}`).href)});
const where = { platform: 'darwin', env: {} };
process.stdout.write(JSON.stringify([m.supportRoot(where), m.commandPlace('key_file', where), m.supportRoot({ platform: 'darwin', env: { ACMECO_SUPPORT: '/elsewhere/acme' } })]));`;
  const ran = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { HOME: person, PATH: process.env.PATH }, encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  const root = join(person, 'Library/Application Support/Acme Co');
  assert.deepEqual(JSON.parse(ran.stdout), [root, join(root, 'cli/key'), '/elsewhere/acme']);
  // No site, or two, names no folder: a copy never guesses.
  keepSite(join(person, 'Library/Application Support/Other/cli'), { site_name: 'Other', cli: 'other' });
  const two = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { HOME: person, PATH: process.env.PATH }, encoding: 'utf8' });
  assert.notEqual(two.status, 0);
  assert.match(two.stderr, /More than one site is installed/);
});
