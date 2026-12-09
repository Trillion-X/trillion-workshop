// tool:keep-tool-copies-in-step: one landing in any copy reaches the other copy and lands there through the copy's own landing
// command (a stand-in here that lands the named files on main exactly as given, the way land_paths does from an export).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileDigest, identityOfDigests } from '../../content-identity/read-data/manifest.mjs';
import { adopt } from '../../add-a-tool-to-a-project/do-work/adopt.ts';
import { scratch } from '../../add-a-tool-to-a-project/test/fixtures.ts';
import { follow, remoteOf } from '../do-work/follow.ts';
import { plan } from '../do-work/sync.ts';
import { commitUpstream, git, makeUpstream, projectWith, writeRegistry } from './fixtures.ts';

const name = 'example-screen';
const folder = `tools/${name}`;
const file = 'show/card.mjs';
const path = `${folder}/${file}`;
const request = 'trillion-workshop/tools/ui/show/controls.mjs';
const list = 'tools/published-tools.json';
const raw = [`import { mount } from '${request}';`, '', '', '', 'const label = "First owner";', '', '', '',
  'export const render = () => mount(label, "Open");', ''].join('\n');
const inCopy = (text: string) => text.replace(request, '../../ui/show/controls.mjs');
const published = JSON.stringify({ projection: 'tools/notice-when-something-shows-up/source-projection/workshop.mjs',
  kinds: ['.mjs'], source_only: ['source-projection'], test_folders: ['test'], tools: [{ folder }] });
const manifest = JSON.stringify({ repository: 'https://example.test/workshop.git', revision: '0'.repeat(40),
  package: 'trillion-workshop', paths: ['tools/ui/show/controls.mjs'], test_paths: [] });

/** The stand-in landing owner: lands each --edit PATH=COMMAND's output and each --remove on --repo's main, refusing a file main
 *  changed since --base (as land_paths does), refusing a file named refused-by-checks (as a copy's push gates refuse what
 *  they judge), and says `landed SHA`. */
const LANDER = `
const { execFileSync } = require('node:child_process');
const { mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const args = process.argv.slice(2); const get = name => args[args.indexOf(name) + 1];
const repo = get('--repo'), base = get('--base'), message = get('--message-file');
const edits = [], removed = [];
for (let at = 0; at < args.length; at += 1) {
  if (args[at] === '--edit') { const [path, ...command] = args[at + 1].split('='); edits.push([path, command.join('=')]); }
  if (args[at] === '--remove') removed.push(args[at + 1]);
}
const git = (...words) => execFileSync('git', ['-C', repo, ...words], { encoding: 'utf8' }).trim();
git('fetch', '-q', 'origin', 'main'); git('checkout', '-q', '-B', 'main', 'origin/main');
// The stand-in for a copy's checks: a file named refused-by-checks is refused, as a push gate refuses what it judges.
const judged = edits.find(([path]) => path.includes('refused-by-checks'));
if (judged) { console.error('checks refuse ' + judged[0]); process.exit(1); }
for (const [path] of [...edits, ...removed.map(path => [path])]) {
  if (git('log', '--format=%H', base + '..origin/main', '--', path)) { console.error('land_paths: ' + path + ' changed on main since ' + base); process.exit(1); }
}
for (const [path, command] of edits) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), execFileSync('sh', ['-c', command]));
}
for (const path of removed) rmSync(join(repo, path));
git('add', '-A'); git('-c', 'user.name=Lander', '-c', 'user.email=lander', 'commit', '-q', '-F', message);
git('push', '-q', 'origin', 'HEAD:refs/heads/main');
console.log('land_paths: landed ' + git('rev-parse', 'HEAD'));
`;

/** A source publishing each named tool, a Workshop copy of each (its record line names the projection) and a checkout of each
 *  repository. */
function copies(names = [name]) {
  const at = (one: string) => `tools/${one}`;
  const files: Record<string, string> = { [list]: published.replace(`[{"folder":"${folder}"}]`, JSON.stringify(names.map(one => ({ folder: at(one) })))) };
  for (const one of names) Object.assign(files, { [`${at(one)}/${file}`]: raw, [`${at(one)}/workshop-imports.json`]: manifest });
  const source = makeUpstream(files);
  const lines = Object.fromEntries(names.map(one => {
    const digests = { [file]: fileDigest(Buffer.from(inCopy(raw))) };
    return [one, { at: at(one), from: { repo: source.bare, path: at(one), commit: source.commit }, synced: true, projection: { list },
      source: { repo: source.bare, path: at(one) }, copied_at_commit: source.commit, copied_at_files_blake3: identityOfDigests(digests),
      files: digests, needs_tools: [], executable_files: [] }];
  }));
  const workshopFiles: Record<string, string> = { 'tools/ui/show/controls.mjs': 'export const mount = (...w) => w.join(" ");\n',
    'tools/where-each-tool-comes-from.json': `${JSON.stringify({ _what: 'Where each copied tool comes from.', tools: lines }, null, 2)}\n` };
  for (const one of names) workshopFiles[`${at(one)}/${file}`] = inCopy(raw);
  const workshop = makeUpstream(workshopFiles);
  const checkout = (bare: string) => {
    const dir = scratch('checkout');
    execFileSync('git', ['clone', '-q', bare, dir]);
    return dir;
  };
  const lander = join(scratch('lander'), 'land.cjs');
  writeFileSync(lander, LANDER);
  const state = scratch('follow');
  const settings = { copies: [{ repo: source.bare, checkout: checkout(source.bare) }, { repo: workshop.bare, checkout: checkout(workshop.bare) }],
    land: [process.execPath, lander], lane: 'keep-tool-copies-in-step' };
  return { source, workshop, state, settings };
}

test('remotes compare by host and path, whatever address names them', () => {
  assert.equal(remoteOf('https://github.com/OWNER/NAME.git'), 'github.com/OWNER/NAME');
  assert.equal(remoteOf('ssh://github.com/OWNER/NAME.git'), 'github.com/OWNER/NAME');
  assert.equal(remoteOf('github.com/OWNER/NAME'), 'github.com/OWNER/NAME');
});

test('a source landing reaches the copy and lands on its main in the copy\'s words, and the copy\'s own landing ends the round', async () => {
  const { source, workshop, state, settings } = copies();
  const landed = commitUpstream(source, { [path]: raw.replace('First owner', 'New owner') });
  const done = await follow({ state, ...settings, landed: { remote: source.bare, commit: landed } });
  assert.deepEqual(done.conflicts, []);
  assert.deepEqual(done.refused, []);
  assert.equal(done.landed.length, 1, JSON.stringify(done));
  assert.equal(done.landed[0].from, 'upstream');
  assert.equal(git(workshop.bare, 'show', `main:${path}`), inCopy(raw.replace('First owner', 'New owner')).trim());
  assert.equal(JSON.parse(git(workshop.bare, 'show', 'main:tools/where-each-tool-comes-from.json')).tools[name].copied_at_commit, landed);
  const again = await follow({ state, ...settings, landed: { remote: workshop.bare, commit: git(workshop.bare, 'rev-parse', 'main') } });
  assert.deepEqual([again.offers, again.conflicts, again.refused], [[], [], []]);
});

test('a copy landing is proposed to its source, lands there in the source\'s words, and comes back as a record advance', async () => {
  const { source, workshop, state, settings } = copies();
  const landed = commitUpstream(workshop, { [path]: inCopy(raw).replace('"Open"', '"Show balance"') });
  const done = await follow({ state, ...settings, landed: { remote: workshop.bare, commit: landed } });
  assert.equal(done.landed.length, 1, JSON.stringify(done));
  assert.equal(done.landed[0].from, 'proposal');
  assert.equal(git(source.bare, 'show', `main:${path}`), raw.replace('"Open"', '"Show balance"').trim());
  const back = await follow({ state, ...settings, landed: { remote: source.bare, commit: git(source.bare, 'rev-parse', 'main') } });
  assert.equal(back.landed.length, 1, JSON.stringify(back));
  assert.equal(git(workshop.bare, 'show', `main:${path}`), inCopy(raw).replace('"Open"', '"Show balance"').trim());
  assert.equal(JSON.parse(git(workshop.bare, 'show', 'main:tools/where-each-tool-comes-from.json')).tools[name].copied_at_commit,
    git(source.bare, 'rev-parse', 'main'));
});

test('a conflict lands nothing and is answered with its diff; a landing in no copy reaches nothing', async () => {
  const { source, workshop, state, settings } = copies();
  commitUpstream(workshop, { [path]: inCopy(raw).replace('"Open"', '"Workshop title"') });
  const landed = commitUpstream(source, { [path]: raw.replace('"Open"', '"Source title"') });
  const before = [git(source.bare, 'rev-parse', 'main'), git(workshop.bare, 'rev-parse', 'main')];
  const done = await follow({ state, ...settings, landed: { remote: source.bare, commit: landed } });
  assert.deepEqual(done.landed, []);
  assert.deepEqual(done.conflicts.map(one => [one.repo, one.tool, one.path]), [[workshop.bare, name, file]]);
  assert.match(done.conflicts[0].diff, /Workshop title/);
  assert.deepEqual([git(source.bare, 'rev-parse', 'main'), git(workshop.bare, 'rev-parse', 'main')], before);
  const elsewhere = await follow({ state, ...settings, landed: { remote: 'https://example.test/other.git', commit: landed } });
  assert.equal(elsewhere.landed_copy, null);
  assert.deepEqual(elsewhere.offers, []);
});

test('one landing that changes two tools lands both copies together, with one record holding both advanced lines', async () => {
  const other = 'other-screen';
  const { source, workshop, state, settings } = copies([name, other]);
  const landed = commitUpstream(source, { [path]: raw.replace('First owner', 'New owner'), [`tools/${other}/${file}`]: raw.replace('"Open"', '"Go"') });
  const done = await follow({ state, ...settings, landed: { remote: source.bare, commit: landed } });
  assert.deepEqual(done.refused, []);
  assert.equal(done.landed.length, 2, JSON.stringify(done));
  assert.equal(done.landed[0].landed, done.landed[1].landed);
  const lines = JSON.parse(git(workshop.bare, 'show', 'main:tools/where-each-tool-comes-from.json')).tools;
  assert.deepEqual([lines[name].copied_at_commit, lines[other].copied_at_commit], [landed, landed]);
  assert.equal(git(workshop.bare, 'show', `main:tools/${other}/${file}`), inCopy(raw).replace('"Open"', '"Go"').trim());
});

test('a tool the copy\'s checks refuse does not hold back another tool of the same landing', async () => {
  const other = 'other-screen';
  const { source, workshop, state, settings } = copies([name, other]);
  const first = source.commit;
  const landed = commitUpstream(source, { [path]: raw.replace('First owner', 'New owner'),
    [`tools/${other}/show/refused-by-checks.mjs`]: 'export const refused = 1;\n' });
  const done = await follow({ state, ...settings, landed: { remote: source.bare, commit: landed } });
  assert.deepEqual(done.landed.map(one => one.tools), [[name]], JSON.stringify(done));
  assert.deepEqual(done.refused.map(one => [one.tools, one.why]), [[[other], 'landing-refused']], JSON.stringify(done));
  assert.match(done.refused[0].said, /checks refuse tools\/other-screen\/show\/refused-by-checks\.mjs/u);
  assert.equal(git(workshop.bare, 'show', `main:${path}`), inCopy(raw.replace('First owner', 'New owner')).trim());
  const lines = JSON.parse(git(workshop.bare, 'show', 'main:tools/where-each-tool-comes-from.json')).tools;
  assert.deepEqual([lines[name].copied_at_commit, lines[other].copied_at_commit], [landed, first]);
});

/** The stand-in Workshop's own program that makes a file from its tree: the tool files the landed commit holds, read through
 *  the checkout's git objects; run from an export of that commit, as the copy's `made` says. */
const LISTER = `import { execFileSync } from 'node:child_process';
const at = name => process.argv[process.argv.indexOf(name) + 1];
process.stdout.write(execFileSync('git', ['-C', at('--repo'), 'ls-tree', '-r', '--name-only', at('--ref'), '--', 'tools']));
`;

test('a file the copy makes from its tree lands in the same landing as the tools it follows; a program that fails lands nothing', async () => {
  const { source, workshop, state, settings } = copies();
  commitUpstream(workshop, { 'list-tools.mjs': LISTER, 'tools-files.txt': 'made before\n' });
  const made = [{ path: 'tools-files.txt', run: [process.execPath, 'list-tools.mjs'] }];
  const withMade = { ...settings, copies: [settings.copies[0], { ...settings.copies[1], made }] };
  const landed = commitUpstream(source, { [`${folder}/show/extra.mjs`]: 'export const extra = 1;\n' });
  const done = await follow({ state, ...withMade, landed: { remote: source.bare, commit: landed } });
  assert.deepEqual(done.refused, [], JSON.stringify(done));
  assert.equal(done.landed.length, 1, JSON.stringify(done));
  const tip = git(workshop.bare, 'rev-parse', 'main');
  assert.equal(git(workshop.bare, 'show', `${tip}:tools-files.txt`), git(workshop.bare, 'ls-tree', '-r', '--name-only', tip, '--', 'tools'));
  assert.match(git(workshop.bare, 'show', `${tip}:tools-files.txt`), /tools\/example-screen\/show\/extra\.mjs/u);
  assert.deepEqual(git(workshop.bare, 'diff-tree', '--no-commit-id', '--name-only', '-r', tip).split('\n').sort(),
    ['tools-files.txt', `${folder}/show/extra.mjs`, 'tools/where-each-tool-comes-from.json']);

  const failing = { ...settings, copies: [settings.copies[0], { ...settings.copies[1], made: [{ path: 'tools-files.txt', run: [process.execPath, '-e', 'console.error("cannot make it"); process.exit(3)'] }] }] };
  const next = commitUpstream(source, { [`${folder}/show/extra.mjs`]: 'export const extra = 2;\n' });
  const before = git(workshop.bare, 'rev-parse', 'main');
  const refused = await follow({ state, ...failing, landed: { remote: source.bare, commit: next } });
  assert.deepEqual(refused.landed, []);
  assert.match(refused.refused[0]?.said ?? '', /tools-files\.txt could not be made .*cannot make it/su);
  assert.equal(git(workshop.bare, 'rev-parse', 'main'), before);
});

test('a tool the source newly publishes arrives in the copy as a new line, then its files with the made file, in its words', async () => {
  const { source, workshop, state, settings } = copies();
  commitUpstream(workshop, { 'list-tools.mjs': LISTER, 'tools-files.txt': 'made before\n' });
  const withMade = { ...settings, copies: [settings.copies[0], { ...settings.copies[1], made: [{ path: 'tools-files.txt', run: [process.execPath, 'list-tools.mjs'] }] }] };
  const fresh = 'new-screen';
  const landed = commitUpstream(source, { [`tools/${fresh}/${file}`]: raw.replace('First owner', 'Fresh owner'),
    [`tools/${fresh}/workshop-imports.json`]: manifest,
    [list]: published.replace(`[{"folder":"${folder}"}]`, JSON.stringify([{ folder }, { folder: `tools/${fresh}` }])) });
  const done = await follow({ state, ...withMade, landed: { remote: source.bare, commit: landed } });
  assert.deepEqual(done.refused, [], JSON.stringify(done));
  assert.deepEqual(done.landed.map(one => one.tools), [[fresh]], JSON.stringify(done));
  const tip = git(workshop.bare, 'rev-parse', 'main');
  assert.equal(git(workshop.bare, 'show', `${tip}:tools/${fresh}/${file}`), inCopy(raw.replace('First owner', 'Fresh owner')).trim());
  assert.equal(git(workshop.bare, 'ls-tree', '-r', '--name-only', tip, '--', `tools/${fresh}`), `tools/${fresh}/${file}`);
  const line = JSON.parse(git(workshop.bare, 'show', `${tip}:tools/where-each-tool-comes-from.json`)).tools[fresh];
  assert.deepEqual([line.at, line.copied_at_commit, line.projection], [`tools/${fresh}`, landed, { list }]);
  assert.match(git(workshop.bare, 'show', `${tip}:tools-files.txt`), /tools\/new-screen\/show\/card\.mjs/u);
  assert.equal(git(workshop.bare, 'log', '-1', '--format=%s', `${tip}^`), `${fresh}: copied from ${source.bare.replace(/\.git$/u, '')}, which publishes it from ${landed}`);
});

test('a tool the copy holds as its own, adopted by the source and published, comes back to the copy as a line whose files are all the same, and its downstream copies say none-changed', async () => {
  const { source, workshop, state, settings } = copies();
  const moving = 'home-moves';
  const own = { [`tools/${moving}/what-this-tool-does-and-how-to-run-it.json`]: '{"records":[]}\n',
    [`tools/${moving}/do-work/run.mjs`]: 'export const home = "here";\n', [`tools/${moving}/test/run.test.mjs`]: "import '../do-work/run.mjs';\n" };
  const before = commitUpstream(workshop, own);
  // A project copies the tool from a registry that points at the Workshop, as the registry and Ethos do today.
  const downstream = await projectWith(workshop, [moving]);

  // The source repository becomes the tool's source: adopt by the registry's pointer (its files_blake3 is checked), then
  // publish it in its list with its imports manifest.
  const adopted = await adopt({ project: source.work, tool: moving, from: downstream.registry, clones: downstream.clones, record_at: 'tools', prepare: false });
  assert.deepEqual(adopted.refused, [], JSON.stringify(adopted));
  const record = JSON.parse(readFileSync(join(source.work, 'tools', 'where-each-tool-comes-from.json'), 'utf8'));
  assert.equal(record.tools[moving].from, 'made-here');
  const published2 = JSON.parse(git(source.work, 'show', `HEAD:${list}`));
  const landed = commitUpstream(source, { [`tools/${moving}/workshop-imports.json`]: manifest.replace('"paths":["tools/ui/show/controls.mjs"]', '"paths":[]'),
    [list]: JSON.stringify({ ...published2, tools: [...published2.tools, { folder: `tools/${moving}` }] }) });

  const done = await follow({ state, ...settings, landed: { remote: source.bare, commit: landed } });
  assert.deepEqual(done.refused, [], JSON.stringify(done));
  const tip = git(workshop.bare, 'rev-parse', 'main');
  // No file of the tool moved in the Workshop; its record now names the source, and every file is the same as the source's.
  assert.equal(git(workshop.bare, 'diff', '--name-only', before, tip, '--', `tools/${moving}`), '');
  const line = JSON.parse(git(workshop.bare, 'show', `${tip}:tools/where-each-tool-comes-from.json`)).tools[moving];
  assert.deepEqual([line.from.repo, line.from.path, line.projection], [source.bare, `tools/${moving}`, { list }]);
  assert.deepEqual(line.files, Object.fromEntries(Object.entries(own).map(([path, text]) => [path.slice(`tools/${moving}/`.length), fileDigest(Buffer.from(text))])));
  const offered = await plan({ repo: workshop.bare, state: scratch('workshop-plan'), only: [moving] });
  assert.equal(offered.tools[moving].state, 'none-changed', JSON.stringify(offered.tools[moving]));

  // Downstream copies keep taking the Workshop's copy (the registry copies the Workshop, a project copies the registry): before
  // and after the registry's pointer advances to the Workshop's commit that took the new source, they have nothing to take.
  // (Pointing them at the new source's folder itself would bring its workshop-imports.json, which the projection leaves behind.)
  assert.equal((await plan({ ...downstream.at, clones: downstream.clones })).tools[moving].state, 'none-changed');
  git(workshop.work, 'fetch', '-q', 'upstream', 'main');
  writeRegistry(downstream.registry, workshop, [moving], tip);
  assert.equal((await plan({ ...downstream.at, clones: downstream.clones })).tools[moving].state, 'none-changed');
});

test('an edit in a configured copy never creates an upstream offer outside the authorized copies', async () => {
  const { source, workshop, state, settings } = copies();
  const landed = commitUpstream(workshop, { [path]: inCopy(raw).replace('"Open"', '"Customer edit"') });
  const before = git(source.bare, 'for-each-ref', '--format=%(refname) %(objectname)');
  const done = await follow({ state, ...settings, copies: settings.copies.filter(copy => copy.repo === workshop.bare), landed: { remote: workshop.bare, commit: landed } });
  assert.deepEqual(done.offers, []);
  assert.deepEqual(done.landed, []);
  assert.deepEqual(done.refused, []);
  assert.equal(git(source.bare, 'for-each-ref', '--format=%(refname) %(objectname)'), before, 'no unsolicited proposal ref');
});

test('an authorized upstream proposal uses the branch the caller configured', async () => {
  const { source, workshop, state, settings } = copies();
  git(source.work, 'checkout', '-qb', 'reviewed');
  writeFileSync(join(source.work, 'branch.txt'), 'the explicitly configured source branch\n');
  git(source.work, 'add', 'branch.txt');
  git(source.work, '-c', 'user.name=Example', '-c', 'user.email=maker@example.com', 'commit', '-qm', 'reviewed branch');
  git(source.work, 'push', '-q', 'upstream', 'HEAD:refs/heads/reviewed');
  const reviewed = git(source.bare, 'rev-parse', 'reviewed');
  const main = git(source.bare, 'rev-parse', 'main');
  const landed = commitUpstream(workshop, { [path]: inCopy(raw).replace('"Open"', '"Customer edit"') });
  const configured = settings.copies.map(copy => copy.repo === source.bare ? { ...copy, branch: 'reviewed' } : copy);
  const done = await follow({ state, ...settings, copies: configured, land: [process.execPath, '-e', 'process.exit(31)'], landed: { remote: workshop.bare, commit: landed } });
  assert.equal(done.offers.length, 1);
  assert.equal(git(source.bare, 'rev-parse', `${done.offers[0].commit}^`), reviewed);
  assert.equal(git(source.bare, 'rev-parse', 'main'), main);
  assert.equal(git(source.bare, 'rev-parse', 'reviewed'), reviewed, 'the failed landing owner moves no branch');
});
