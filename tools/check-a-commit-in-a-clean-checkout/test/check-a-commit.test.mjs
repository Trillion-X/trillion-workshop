// tools/check-a-commit-in-a-clean-checkout/test/check-a-commit.test.mjs
//
// A made-up project (a local bare repository) checked at one commit by the steps file that commit holds: steps that pass and
// leave a picture in {out}, a step that fails and stops the rest, a step past its seconds, a second commit that replaces the
// first checkout, a steps input refused by name, a missing or bad steps file, and refused inputs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkACommit, filled } from '../do-work/check-a-commit.mjs';

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Maker', GIT_AUTHOR_EMAIL: 'maker@example.com', GIT_COMMITTER_NAME: 'Maker', GIT_COMMITTER_EMAIL: 'maker@example.com' };
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

function project(prefix = 'check-a-commit-') {
  const top = mkdtempSync(join(tmpdir(), prefix));
  const origin = join(top, 'origin.git'), work = join(top, 'work');
  execFileSync('git', ['init', '--bare', '--quiet', '-b', 'main', origin], { env });
  execFileSync('git', ['clone', '--quiet', origin, work], { env, stdio: 'ignore' });
  // A commit of page.txt and, when given, the steps file checks/steps.json ({ steps }); `raw` is the file's text as written.
  const commit = (words, steps, raw) => {
    writeFileSync(join(work, 'page.txt'), words);
    mkdirSync(join(work, 'checks'), { recursive: true });
    if (steps || raw !== undefined) writeFileSync(join(work, 'checks', 'steps.json'), raw ?? JSON.stringify({ steps }));
    git(work, 'add', '-A'); git(work, 'commit', '--quiet', '-m', words.trim()); git(work, 'push', '--quiet', 'origin', 'HEAD:main');
    return git(work, 'rev-parse', 'HEAD');
  };
  return { origin, commit, clone: join(top, 'clone'), out: join(top, 'out') };
}

const node = script => ['node', '-e', script];
const STEPS = 'checks/steps.json';
const run = (p, commit, more = {}) => checkACommit({ repo: p.origin, commit, clone_folder: p.clone, out_folder: p.out, steps_file: STEPS, ...more });

test('the native card preserves the granted network and takes steps only from the commit', () => {
  const card = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
  const tool = card.records.find(record => record.payload.id === 'tool:check-a-commit-in-a-clean-checkout').payload;
  assert.equal(tool.invoke.kind, 'computer');
  assert.deepEqual(tool.invoke.capabilities, ['use-this-computer-as-you']);
  assert.equal(tool.needs.network_egress, true);
  assert.equal(Object.hasOwn(tool.invoke, 'may_reach'), false, 'an empty managed proxy allowlist refuses the native Git fetch before any committed check can run');
  assert.ok(tool.input_schema.required.includes('steps_file'));
  assert.equal(Object.hasOwn(tool.input_schema.properties, 'steps'), false);
  assert.equal(tool.input_schema.additionalProperties, false);
});

test('each step the commit lists runs in a clean checkout of exactly the commit, and what it leaves in {out} is handed back', async () => {
  const p = project();
  const commit = p.commit('one\n', [
    { id: 'read', run: node("process.stdout.write(require('fs').readFileSync('page.txt','utf8'))") },
    { id: 'picture', run: node("require('fs').writeFileSync(process.env.OUT + '/home-390.png', 'png'); console.log('drew', process.argv[1])"), env: { OUT: '{out}' } },
  ]);
  const got = await run(p, commit);
  assert.equal(got.ok, true);
  assert.deepEqual(got.steps.map(step => [step.id, step.exit]), [['read', 0], ['picture', 0]]);
  assert.deepEqual(got.steps[0].last_lines, ['one']);
  assert.deepEqual(got.files.map(file => file.name), ['home-390.png']);
  assert.ok(got.out.includes(commit.slice(0, 12)));
});

test('a local repository in a folder with spaces is checked with its exact source bytes', async () => {
  const p = project('check a commit ');
  const commit = p.commit('source in a folder with spaces\n', [
    { id: 'read', run: node("process.stdout.write(require('fs').readFileSync('page.txt','utf8'))") },
  ]);
  const got = await run(p, commit);
  assert.equal(got.ok, true, JSON.stringify(got));
  assert.deepEqual(got.steps[0].last_lines, ['source in a folder with spaces']);
});

test('read_back hands back the content of the files the caller names, null when one is not there', async () => {
  const p = project();
  const commit = p.commit('one\n', [
    { id: 'words', run: node("require('fs').writeFileSync(process.env.OUT + '/words.json', JSON.stringify({ lines: ['Start'] }))"), env: { OUT: '{out}' } }]);
  const got = await run(p, commit, { read_back: [{ name: 'words', path: '{out}/words.json', as: 'json' }, { name: 'page', path: '{checkout}/page.txt', as: 'text' }, { name: 'none', path: '{out}/none.json', as: 'json' }] });
  assert.deepEqual(got.read, { words: { lines: ['Start'] }, page: 'one\n', none: null });
  assert.match((await run(p, commit, { read_back: [{ name: 'x', path: 'rel.json', as: 'json' }] })).refused.said, /absolute path/);
});

test('ordinary nested output files keep their own byte sizes and relative names', async () => {
  const p = project();
  const commit = p.commit('nested output\n', [{ id: 'write', run: node("const fs=require('fs'); fs.mkdirSync(process.env.OUT+'/nested/empty',{recursive:true}); fs.writeFileSync(process.env.OUT+'/nested/page.txt','hello'); fs.writeFileSync(process.env.OUT+'/empty.txt','')"), env: { OUT: '{out}' } }]);
  const got = await run(p, commit);
  assert.equal(got.ok, true);
  assert.deepEqual(got.files.map(({ name, bytes }) => ({ name, bytes })), [{ name: 'empty.txt', bytes: 0 }, { name: 'nested/page.txt', bytes: 5 }]);
  assert.ok(got.files.every(file => file.kind === undefined && file.target === undefined));
});

test('a cyclic output symlink is reported once without traversing it', async () => {
  const p = project();
  const commit = p.commit('cyclic output\n', [{ id: 'link', run: node("require('fs').symlinkSync('.',process.env.OUT+'/cycle')"), env: { OUT: '{out}' } }]);
  const got = await run(p, commit);
  assert.equal(got.ok, true);
  assert.deepEqual(got.files, [{ path: join(got.out, 'cycle'), bytes: 1, name: 'cycle', kind: 'symlink', target: '.' }]);
});

test('a broken output symlink remains a reviewable link instead of failing a finished check', async () => {
  const p = project();
  const commit = p.commit('broken output\n', [{ id: 'link', run: node("require('fs').symlinkSync('missing.txt',process.env.OUT+'/broken')"), env: { OUT: '{out}' } }]);
  const got = await run(p, commit);
  assert.equal(got.ok, true);
  assert.deepEqual(got.files, [{ path: join(got.out, 'broken'), bytes: 11, name: 'broken', kind: 'symlink', target: 'missing.txt' }]);
});

test('an output link to another folder reports the link without reading or enumerating its target', async () => {
  const p = project();
  const outside = join(p.out, '..', 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'not-an-output.txt'), 'this belongs to the other folder');
  const commit = p.commit('outside output\n', [{ id: 'link', run: node("require('fs').symlinkSync(process.env.OTHER,process.env.OUT+'/outside')"), env: { OUT: '{out}', OTHER: outside } }]);
  const got = await run(p, commit);
  assert.equal(got.ok, true);
  assert.deepEqual(got.files, [{ path: join(got.out, 'outside'), bytes: Buffer.byteLength(outside), name: 'outside', kind: 'symlink', target: outside }]);
});

test('an output link to a file reports its own size and literal target, not the target file size', async () => {
  const p = project();
  const commit = p.commit('file output link\n', [{ id: 'link', run: node("const fs=require('fs'); fs.writeFileSync(process.env.OUT+'/page.txt','x'.repeat(1000)); fs.symlinkSync('page.txt',process.env.OUT+'/alias')"), env: { OUT: '{out}' } }]);
  const got = await run(p, commit);
  assert.equal(got.ok, true);
  assert.deepEqual(got.files, [{ path: join(got.out, 'alias'), bytes: 8, name: 'alias', kind: 'symlink', target: 'page.txt' }, { path: join(got.out, 'page.txt'), bytes: 1000, name: 'page.txt' }]);
});

test('a step that replaces its output folder with a symlink does not make enumeration follow it', async () => {
  const p = project();
  const outside = join(p.out, '..', 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'not-an-output.txt'), 'this belongs to the other folder');
  const commit = p.commit('replaced output folder\n', [{ id: 'link', run: node("const fs=require('fs'); fs.rmdirSync(process.env.OUT); fs.symlinkSync(process.env.OTHER,process.env.OUT)"), env: { OUT: '{out}', OTHER: outside } }]);
  const got = await run(p, commit);
  assert.equal(got.ok, true);
  assert.deepEqual(got.files, [{ path: got.out, bytes: Buffer.byteLength(outside), name: '.', kind: 'symlink', target: outside }]);
});

test('a failing step stops the rest and is named', async () => {
  const p = project();
  const commit = p.commit('one\n', [{ id: 'tests', run: node("console.error('1 test failed'); process.exit(3)") }, { id: 'build', run: node('') }]);
  const got = await run(p, commit);
  assert.equal(got.ok, false);
  assert.equal(got.failed_step, 'tests');
  assert.deepEqual(got.steps.map(step => [step.id, step.exit, step.last_lines]), [['tests', 3, ['1 test failed']]]);
});

test('a step past its seconds is stopped', async () => {
  const p = project();
  const commit = p.commit('one\n', [{ id: 'slow', run: node('setTimeout(() => {}, 60000)'), seconds: 1 }]);
  const got = await run(p, commit);
  assert.equal(got.ok, false);
  assert.equal(got.steps[0].timed_out, true);
  assert.equal(got.steps[0].exit, null);
});

test('a second commit replaces the first checkout, so one stays, and its own steps run', async () => {
  const p = project();
  const first = p.commit('one\n', [{ id: 'read', run: node('') }]);
  await run(p, first);
  const second = p.commit('two\n', [{ id: 'read-two', run: node("process.stdout.write(require('fs').readFileSync('page.txt','utf8'))") }]);
  const got = await run(p, second);
  assert.deepEqual(got.steps.map(step => [step.id, step.last_lines]), [['read-two', ['two']]]);
  assert.deepEqual(readdirSync(join(p.clone, 'checkouts')), [second]);
  assert.ok(!existsSync(join(p.clone, 'checkouts', first)));
});

test('steps in the input are refused by name before anything is fetched: the commit says how it is checked', async () => {
  const p = project();
  const commit = p.commit('one\n', [{ id: 'read', run: node('') }]);
  const got = await run(p, commit, { steps: [{ id: 'sh', run: ['/bin/sh', '-c', 'anything'] }] });
  assert.match(got.refused.said, /steps is not an input/);
  assert.ok(!existsSync(p.clone));
});

test('a commit with no steps file, one that is not JSON, one that lists no steps, a bad step and a file that leads out are refused', async () => {
  const p = project();
  for (const [commit, said] of [
    [p.commit('none\n'), /is not in the commit/],
    [p.commit('bad\n', undefined, '{ not json'), /is not JSON/],
    [p.commit('empty\n', []), /lists no steps/],
    [p.commit('no-run\n', [{ id: 'a', run: [] }]), /run is a list/],
    [p.commit('twice\n', [{ id: 'a', run: ['x'] }, { id: 'a', run: ['x'] }]), /its own id/],
    [p.commit('env\n', [{ id: 'a', run: ['x'], env: { lower: 'x' } }]), /env maps/],
  ]) assert.match((await run(p, commit)).refused.said, said);
  const outside = join(p.out, '..', 'outside.json');
  writeFileSync(outside, JSON.stringify({ steps: [{ id: 'a', run: ['x'] }] }));
  const linked = join(p.clone, '..', 'work', 'checks');
  mkdirSync(linked, { recursive: true });
  symlinkSync(outside, join(linked, 'linked.json'));
  const commit = p.commit('linked\n', [{ id: 'a', run: node('') }]);
  assert.match((await run(p, commit, { steps_file: 'checks/linked.json' })).refused.said, /leads out of the checkout/);
});

test('refused inputs name the field, and nothing is fetched', async () => {
  const p = project();
  const commit = p.commit('one\n', [{ id: 'read', run: node('') }]);
  const base = { repo: p.origin, commit, clone_folder: p.clone, out_folder: p.out, steps_file: STEPS };
  for (const [change, said] of [
    [{ commit: 'main' }, /commit was refused/], [{ repo: 'git@github.com:a/b.git' }, /repo was refused/], [{ clone_folder: 'clone' }, /clone_folder was refused/],
    [{ steps_file: '/etc/steps.json' }, /steps_file was refused/], [{ steps_file: '../steps.json' }, /steps_file was refused/],
    [{ steps_file: 'checks/steps.sh' }, /steps_file was refused/], [{ steps_file: undefined }, /steps_file was refused/],
  ]) assert.match((await checkACommit({ ...base, ...change })).refused.said, said);
  assert.ok(!existsSync(p.clone));
  assert.equal(filled('{checkout}/x {short}', { checkout: '/c', short: 'abc', commit: 'abcd', out: '/o' }), '/c/x abc');
});
