// tools/check-a-commit-in-a-clean-checkout/test/check-a-commit.test.mjs
//
// A made-up project (a local bare repository) checked at one commit: steps that pass and leave a picture in {out}, a step that
// fails and stops the rest, a step past its seconds, a second commit that replaces the first checkout, and refused inputs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkACommit, filled } from '../do-work/check-a-commit.mjs';

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Maker', GIT_AUTHOR_EMAIL: 'maker@example.com', GIT_COMMITTER_NAME: 'Maker', GIT_COMMITTER_EMAIL: 'maker@example.com' };
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

function project() {
  const top = mkdtempSync(join(tmpdir(), 'check-a-commit-'));
  const origin = join(top, 'origin.git'), work = join(top, 'work');
  execFileSync('git', ['init', '--bare', '--quiet', '-b', 'main', origin], { env });
  execFileSync('git', ['clone', '--quiet', origin, work], { env, stdio: 'ignore' });
  const commit = words => { writeFileSync(join(work, 'page.txt'), words); git(work, 'add', 'page.txt'); git(work, 'commit', '--quiet', '-m', words.trim()); git(work, 'push', '--quiet', 'origin', 'HEAD:main'); return git(work, 'rev-parse', 'HEAD'); };
  return { origin, commit, clone: join(top, 'clone'), out: join(top, 'out') };
}

const node = script => ['node', '-e', script];

test('the shipped native row preserves the network its existing computer capability grants', () => {
  const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
  const row = rows.records.find(record => record.payload.id === 'tool:check-a-commit-in-a-clean-checkout').payload;
  assert.equal(row.needs.network_egress, true);
  assert.equal(row.invoke.kind, 'computer');
  assert.deepEqual(row.invoke.capabilities, ['use-this-computer-as-you']);
  assert.equal(Object.hasOwn(row.invoke, 'may_reach'), false, 'a proxy override would narrow the native network already granted to this checkout and its checks');
  assert.notEqual(row.invoke.public_read, true, "the existing computer capability supplies this native run's network");
});

test('each step runs in a clean checkout of exactly the commit, and what it leaves in {out} is handed back', async () => {
  const p = project();
  const commit = p.commit('one\n');
  const got = await checkACommit({ repo: p.origin, commit, clone_folder: p.clone, out_folder: p.out, steps: [
    { id: 'read', run: node("process.stdout.write(require('fs').readFileSync('page.txt','utf8'))") },
    { id: 'picture', run: node("require('fs').writeFileSync(process.env.OUT + '/home-390.png', 'png'); console.log('drew', process.argv[1])"), env: { OUT: '{out}' } },
  ] });
  assert.equal(got.ok, true);
  assert.deepEqual(got.steps.map(step => [step.id, step.exit]), [['read', 0], ['picture', 0]]);
  assert.deepEqual(got.steps[0].last_lines, ['one']);
  assert.deepEqual(got.files.map(file => file.name), ['home-390.png']);
  assert.ok(got.out.includes(commit.slice(0, 12)));
});

test('read_back hands back the content of the files the caller names, null when one is not there', async () => {
  const p = project();
  const commit = p.commit('one\n');
  const got = await checkACommit({ repo: p.origin, commit, clone_folder: p.clone, out_folder: p.out, steps: [
    { id: 'words', run: node("require('fs').writeFileSync(process.env.OUT + '/words.json', JSON.stringify({ lines: ['Start'] }))"), env: { OUT: '{out}' } }],
    read_back: [{ name: 'words', path: '{out}/words.json', as: 'json' }, { name: 'page', path: '{checkout}/page.txt', as: 'text' }, { name: 'none', path: '{out}/none.json', as: 'json' }] });
  assert.deepEqual(got.read, { words: { lines: ['Start'] }, page: 'one\n', none: null });
  assert.match((await checkACommit({ repo: p.origin, commit, clone_folder: p.clone, out_folder: p.out, steps: [{ id: 'a', run: node('') }], read_back: [{ name: 'x', path: 'rel.json', as: 'json' }] })).refused.said, /absolute path/);
});

test('a failing step stops the rest and is named', async () => {
  const p = project();
  const commit = p.commit('one\n');
  const got = await checkACommit({ repo: p.origin, commit, clone_folder: p.clone, out_folder: p.out, steps: [
    { id: 'tests', run: node("console.error('1 test failed'); process.exit(3)") },
    { id: 'build', run: node('') },
  ] });
  assert.equal(got.ok, false);
  assert.equal(got.failed_step, 'tests');
  assert.deepEqual(got.steps.map(step => [step.id, step.exit, step.last_lines]), [['tests', 3, ['1 test failed']]]);
});

test('a step past its seconds is stopped', async () => {
  const p = project();
  const commit = p.commit('one\n');
  const got = await checkACommit({ repo: p.origin, commit, clone_folder: p.clone, out_folder: p.out, steps: [{ id: 'slow', run: node('setTimeout(() => {}, 60000)'), seconds: 1 }] });
  assert.equal(got.ok, false);
  assert.equal(got.steps[0].timed_out, true);
  assert.equal(got.steps[0].exit, null);
});

test('a second commit replaces the first checkout, so one stays', async () => {
  const p = project();
  const first = p.commit('one\n');
  await checkACommit({ repo: p.origin, commit: first, clone_folder: p.clone, out_folder: p.out, steps: [{ id: 'read', run: node('') }] });
  const second = p.commit('two\n');
  const got = await checkACommit({ repo: p.origin, commit: second, clone_folder: p.clone, out_folder: p.out, steps: [{ id: 'read', run: node("process.stdout.write(require('fs').readFileSync('page.txt','utf8'))") }] });
  assert.deepEqual(got.steps[0].last_lines, ['two']);
  assert.deepEqual(readdirSync(join(p.clone, 'checkouts')), [second]);
  assert.ok(!existsSync(join(p.clone, 'checkouts', first)));
});

test('refused inputs name the field, and nothing is fetched', async () => {
  const p = project();
  const commit = p.commit('one\n');
  const base = { repo: p.origin, commit, clone_folder: p.clone, out_folder: p.out, steps: [{ id: 'read', run: node('') }] };
  for (const [change, said] of [
    [{ commit: 'main' }, /commit was refused/], [{ repo: 'git@github.com:a/b.git' }, /repo was refused/], [{ clone_folder: 'clone' }, /clone_folder was refused/],
    [{ steps: [] }, /steps was refused/], [{ steps: [{ id: 'a', run: [] }] }, /run is a list/], [{ steps: [{ id: 'a', run: ['x'] }, { id: 'a', run: ['x'] }] }, /its own id/],
    [{ steps: [{ id: 'a', run: ['x'], env: { lower: 'x' } }] }, /env maps/],
  ]) assert.match((await checkACommit({ ...base, ...change })).refused.said, said);
  assert.ok(!existsSync(p.clone));
  assert.equal(filled('{checkout}/x {short}', { checkout: '/c', short: 'abc', commit: 'abcd', out: '/o' }), '/c/x abc');
});
