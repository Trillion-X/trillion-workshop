import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { creations, failing, judgeCreations, judgeNames, wordsOf } from '../do-work/check-new-names.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'do-work', 'check-new-names.mjs');

// Rules of the shape a check row carries; the words here are made up for the test except the ones the cases need.
const RULES = {
  repositories: ['example-owner/example-engine'],
  words: [
    { why: 'a status, which changes while the name stays', words: ['legacy', 'kept', 'old'] },
    { why: 'a technical metaphor, which names no job', words: ['boot', 'custody', 'engine'] },
  ],
  patterns: [
    { why: 'a codename: letters and digits run together that no reader can point at', pattern: '^(?=[a-z0-9]*[a-z])(?=[a-z0-9]*[0-9])[a-z0-9]+$' },
    { why: 'a time, which is past as soon as it is written', pattern: '^(19|20)[0-9]{2}([0-9]{4})?$' },
  ],
  passes: ['blake3', 'x86'],
};

function repository(origin = 'git@example.test:example-owner/example-engine.git') {
  const root = tempFolder(join(tmpdir(), 'check-new-names-'));
  const run = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  run('init', '-q', '-b', 'main');
  run('config', 'user.email', 'test@example.test');
  run('config', 'user.name', 'test');
  run('remote', 'add', 'origin', origin);
  const write = (path) => { mkdirSync(join(root, dirname(path)), { recursive: true }); writeFileSync(join(root, path), 'x\n'); run('add', path); };
  return { root, run, write };
}

test('a name is read as words, its extension left out', () => {
  assert.deepEqual(wordsOf('legacy_kept.rs', true), ['legacy', 'kept']);
  assert.deepEqual(wordsOf('nativeBoot', false), ['native', 'boot']);
  assert.deepEqual(wordsOf('record-store.v2.json', true), ['record', 'store', 'v2']);
});

test('codenames, statuses, times and metaphors fail; plain names and outside names pass', () => {
  for (const name of ['zq7', 'legacy_kept', 'native_boot', 'body_custody', 'notes_2026']) assert.ok(failing(name, false, RULES), name);
  for (const name of ['record_store', 'postgres', 'blake3', 'x86']) assert.equal(failing(name, false, RULES), null, name);
});

test('a commit adding a bad name is refused naming the word and why; a folder already there is not judged again', () => {
  const { root, run, write } = repository();
  write('src/record_store/reader.rs');
  run('commit', '-q', '-m', 'base');
  write('src/record_store/writer.rs');
  write('src/record_store/mod.rs');
  write('src/postgres.rs');
  assert.deepEqual(judgeNames({ root, span: { staged: true }, rules: RULES }).refused, []);
  write('src/legacy_kept/mod.rs');
  write('src/body_custody.rs');
  const result = judgeNames({ root, span: { staged: true }, rules: RULES });
  assert.deepEqual(result.refused.map((one) => [one.path, one.word]), [['src/body_custody.rs', 'custody'], ['src/legacy_kept', 'legacy']]);
});

test('a renamed file is a new name; a repository the rules do not name is not judged', () => {
  const { root, run, write } = repository();
  write('src/reader.rs');
  run('commit', '-q', '-m', 'base');
  run('mv', 'src/reader.rs', 'src/native_boot.rs');
  assert.deepEqual(judgeNames({ root, span: { staged: true }, rules: RULES }).refused.map((one) => one.word), ['boot']);
  const other = repository('git@example.test:example-owner/another.git');
  other.write('src/record_store.rs');
  assert.equal(judgeNames({ root: other.root, span: { staged: true }, rules: RULES }).valid, true);
});

test('run for a command: a commit is judged and refused with exit 2, any other command passes in silence', () => {
  const { root, write } = repository();
  write('src/zq7.rs');
  const run = (command) => spawnSync(process.execPath, [SCRIPT, '--root', root, '--for-command', command, '--rules-json', JSON.stringify(RULES)], { encoding: 'utf8' });
  const commit = run('git commit -m "add it"');
  assert.equal(commit.status, 2);
  assert.match(commit.stderr, /src\/zq7\.rs: "zq7" is a codename/);
  const listing = run('ls src');
  assert.equal(listing.status, 0);
  assert.equal(listing.stderr, '');
});

test('as the Workshop tool: rules on stdin, the staged names judged, the refusal a result on the last line', () => {
  const { root, write } = repository();
  write('src/legacy_kept.rs');
  const ran = spawnSync(process.execPath, [SCRIPT, '--root', root, '--input-on-stdin'], { input: JSON.stringify({ rules: RULES }), encoding: 'utf8' });
  assert.equal(ran.status, 0);
  const { result } = JSON.parse(ran.stdout.trim().split('\n').at(-1));
  assert.equal(result.valid, false);
  assert.deepEqual(result.refused.map((one) => one.word), ['legacy']);
  const none = spawnSync(process.execPath, [SCRIPT, '--root', root, '--input-on-stdin'], { input: '{}', encoding: 'utf8' });
  assert.equal(none.status, 1);
  assert.match(none.stdout, /give rules/);
});

// A made-up dev root holding one folder, and rules of the shape the creation guard carries.
const DEV_RULES = {
  words: [{ why: 'a status, which changes while the name stays', words: ['retired', 'parked'] }, { why: 'a second checkout, not a place', words: ['worktrees'] }],
  leading: [{ why: 'the owner is the namespace, so a name that starts with it repeats it', words: ['acme', 'orbit'] }],
  passes: [],
};

function devRoot() {
  const root = tempFolder(join(tmpdir(), 'check-new-names-dev-'));
  mkdirSync(join(root, 'existing-folder'));
  return root;
}

const judgeCreation = (root, command, planned = [], cwd = root) => judgeCreations({ command, cwd, devRoot: root, planned, rules: DEV_RULES });

test('a leading word fails a name only at its start', () => {
  assert.equal(failing('acme-thing', false, DEV_RULES).word, 'acme');
  assert.equal(failing('thing-for-acme', false, DEV_RULES), null);
  assert.equal(failing('Orbit_Thing', false, DEV_RULES).word, 'orbit');
});

test('each creating command gives the name it makes', () => {
  const root = devRoot();
  const names = (command, cwd = root) => creations(command, { cwd, devRoot: root }).map((one) => `${one.kind}:${one.name}`);
  assert.deepEqual(names('gh repo create Acme-Org/acme-thing --private'), ['gh repo create:acme-thing']);
  assert.deepEqual(names('gh repo create --private --description "a b" plain-name'), ['gh repo create:plain-name']);
  assert.deepEqual(names(`mkdir ${root}/new-folder`), ['mkdir:new-folder']);
  assert.deepEqual(names(`git init ${root}/new-repository`), ['git init:new-repository']);
  assert.deepEqual(names('git clone --depth 1 https://example.test/owner/some-repo.git'), ['git clone:some-repo']);
  assert.deepEqual(names('git clone https://example.test/owner/some-repo.git renamed-copy'), ['git clone:renamed-copy']);
  assert.deepEqual(names('gh repo clone owner/some-repo'), ['gh repo clone:some-repo']);
  assert.deepEqual(names('git -C sub clone https://example.test/o/r.git', root), []);
});

test('a chain, tabs, quotes and a folder that already exists are read as the shell reads them', () => {
  const root = devRoot();
  const names = (command) => creations(command, { cwd: join(root, 'existing-folder'), devRoot: root }).map((one) => `${one.kind}:${one.name}`);
  assert.deepEqual(names(`cd ${root} && mkdir acme-x`), ['mkdir:acme-x']);
  assert.deepEqual(names(`echo hi; mkdir\t"${root}/Spaced-Name"`), ['mkdir:Spaced-Name']);
  assert.deepEqual(names('gh\trepo\tcreate\tAcme-Org/acme-thing'), ['gh repo create:acme-thing']);
  assert.deepEqual(names('mkdir -p inside/a/b'), []);
  assert.deepEqual(names(`mkdir -p ${root}/existing-folder/a/b`), []);
  assert.deepEqual(names(`mkdir -p ${root}/fresh/a/b`), ['mkdir:fresh']);
  assert.deepEqual(names('git status && git commit -m "mkdir acme-x"'), []);
  assert.deepEqual(names('ls /tmp'), []);
});

test('a created name must pass the rules and be planned; the reason says which', () => {
  const root = devRoot();
  const refusedWhy = (command, planned) => judgeCreation(root, command, planned).refused.map((one) => one.why);
  assert.match(refusedWhy('gh repo create Acme-Org/acme-thing', ['acme-thing'])[0], /"acme" is the owner is the namespace/);
  assert.match(refusedWhy(`mkdir ${root}/video-worktrees`, ['video-worktrees'])[0], /"worktrees" is a second checkout/);
  assert.match(refusedWhy(`git init ${root}/video-editing-projects`, [])[0], /no row says it is planned/);
  assert.equal(judgeCreation(root, `git init ${root}/video-editing-projects`, ['video-editing-projects']).valid, true);
  assert.equal(judgeCreation(root, 'git status').judged, 0);
});

test('run for a creation: a refused name exits 2 with the reason, a planned plain name and any other command pass', () => {
  const root = devRoot();
  const run = (command, planned = []) => spawnSync(process.execPath, [SCRIPT, '--for-creation', command, '--dev-root', root, '--cwd', root, '--planned-json', JSON.stringify(planned), '--rules-json', JSON.stringify(DEV_RULES)], { encoding: 'utf8' });
  const refused = run('gh repo create Acme-Org/acme-thing --private');
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /gh repo create acme-thing: "acme" is the owner is the namespace/);
  assert.equal(run(`mkdir ${root}/video-editing-projects`).status, 2);
  assert.equal(run(`mkdir ${root}/video-editing-projects`, ['video-editing-projects']).status, 0);
  const other = run('git status');
  assert.equal(other.status, 0);
  assert.equal(other.stderr, '');
});

test('without a planned list only the name rules are judged', () => {
  const root = devRoot();
  assert.equal(judgeCreations({ command: `mkdir ${root}/video-editing-projects`, cwd: root, devRoot: root, rules: DEV_RULES }).valid, true);
  assert.equal(judgeCreations({ command: `mkdir ${root}/video-worktrees`, cwd: root, devRoot: root, rules: DEV_RULES }).valid, false);
});

test('the Workshop guard for creations shares the commit guard rules and refuses a bad name with the dev folder read from the checkout', () => {
  const guards = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'check-every-tool-call', 'read-data', 'guards.json'), 'utf8')).guards;
  const rulesOf = (guard) => JSON.parse(guard.workshop_run[guard.workshop_run.indexOf('--rules-json') + 1]);
  const commit = guards.find((guard) => guard.id === 'names-say-what-a-thing-is');
  const creation = guards.find((guard) => guard.id === 'creation-names-say-what-a-thing-is');
  const [commitRules, creationRules] = [rulesOf(commit), rulesOf(creation)];
  for (const row of commitRules.words) assert.ok(creationRules.words.some((one) => JSON.stringify(one) === JSON.stringify(row)), row.why);
  assert.deepEqual(creationRules.patterns, commitRules.patterns);
  assert.deepEqual(creationRules.passes, commitRules.passes);
  const root = devRoot();
  const checkout = join(root, 'a-checkout');
  mkdirSync(checkout);
  const run = (command) => spawnSync(process.execPath, [SCRIPT, ...creation.workshop_run.slice(2).map((word) => word.replace('{tool_input.command}', command).replace('{repository}', checkout))], { encoding: 'utf8' });
  assert.equal(run(`mkdir ${root}/video-worktrees`).status, 2);
  assert.equal(run(`mkdir ${root}/video-editing-projects`).status, 0);
  assert.equal(run('git status').status, 0);
});
