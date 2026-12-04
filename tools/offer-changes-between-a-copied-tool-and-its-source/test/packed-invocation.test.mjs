// Exercise the declared packages without the Workshop root or its generated overlays.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { TEXT, PLACE, commitUpstream, git, makeUpstream, projectWith, publish, refsOf, toolFiles, writeRegistry } from './fixtures.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const card = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
const row = name => card.records.find(({ payload }) => payload.id === `tool:${name}`).payload;
const offer = 'offer-changes-between-a-copied-tool-and-its-source';
const follower = 'keep-tool-copies-in-step';

function packed(name) {
  const there = realpathSync(tempFolder(join(tmpdir(), 'copied-sync-package-')));
  const source = row(name);
  for (const item of source.invoke.files.package_files) {
    assert.ok(item.at.startsWith('/opt/'));
    const bases = item.package ? [join(root, 'tools', item.package)]
      : item.packages.map(pin => join(root, 'node_modules', pin.replace(/^node_modules\//u, '')));
    for (const from of bases) for (const path of item.paths ?? ['.']) {
      const into = join(there, item.at.slice(1), path);
      mkdirSync(dirname(into), { recursive: true });
      cpSync(join(from, path), into, { recursive: true, dereference: true });
    }
  }
  const run = (state, input) => {
    const argv = source.invoke.run.slice(1).map(word => typeof word === 'string'
      ? word.startsWith('/opt/') ? join(there, word.slice(1)) : word
      : word.fill?.from === 'task' && word.fill.field === 'kept_folder' ? state : assert.fail('Unexpected invocation binding'));
    const env = { ...process.env };
    delete env.NODE_PATH;
    delete env.NODE_OPTIONS;
    const result = spawnSync(process.execPath, argv, { cwd: there, input: JSON.stringify(input), encoding: 'utf8', env });
    assert.equal(result.error, undefined);
    assert.equal(result.stderr, '', 'the declared package must load before it can return a success or a refusal');
    return { status: result.status, value: JSON.parse(result.stdout) };
  };
  return { run };
}

function keptRegistry(registry, state) {
  const at = join(state, 'input-registry');
  cpSync(registry, at, { recursive: true });
  return [at];
}

test('both independently packed entries load and preserve their input refusals', () => {
  for (const [name, message] of [[offer, /op is plan/], [follower, /landed names the remote/]]) {
    const { run } = packed(name);
    const answer = run(realpathSync(tempFolder(join(tmpdir(), 'sync-state-'))), {});
    assert.equal(answer.status, 2);
    assert.match(answer.value.error, message);
  }
});

test('both cards carry their actual program and fetched package pins without a root overlay', () => {
  const pins = JSON.parse(readFileSync(join(root, 'pinned-files.json'), 'utf8'));
  for (const name of [offer, follower]) {
    const invoke = row(name).invoke;
    assert.deepEqual(invoke.programs.node, pins.programs.node);
    assert.equal(invoke.programs.git.search, 'git');
    for (const item of invoke.files.package_files) for (const pin of item.packages ?? []) {
      assert.ok(invoke.packages[pin]?.fetch, `${name} does not carry its ${pin} pin`);
      if (pins.packages[pin]) assert.deepEqual(invoke.packages[pin], pins.packages[pin]);
    }
  }
});

test('the packed offer plans without effects, creates only a review branch, and repeats idempotently', async () => {
  const up = makeUpstream(toolFiles('greet'));
  const { registry, at } = await projectWith(up, ['greet']);
  const next = commitUpstream(up, { 'tools/greet/do-work/run.mjs': TEXT.replace('six', 'SIX') });
  writeRegistry(registry, up, ['greet']);
  const clones = keptRegistry(registry, at.state);
  const before = refsOf(at.repo);
  const { run } = packed(offer);
  const planned = run(at.state, { op: 'plan', repo: at.repo, clones });
  assert.equal(planned.status, 0);
  assert.equal(planned.value.tools.greet.state, 'upstream-only');
  assert.deepEqual(refsOf(at.repo), before, 'plan writes no project ref');
  const input = { op: 'apply', repo: at.repo, clones, plan: planned.value };
  const first = run(at.state, input), second = run(at.state, input);
  assert.equal(first.status, 0); assert.equal(second.status, 0);
  assert.equal(first.value.waiting.length, 1);
  assert.equal(first.value.waiting[0].branch, `sync/upstream/greet/${next}`);
  assert.equal(first.value.waiting[0].created, true);
  assert.equal(second.value.waiting[0].created, false);
  assert.equal(second.value.waiting[0].commit, first.value.waiting[0].commit);
  assert.equal(refsOf(at.repo)['refs/heads/main'], before['refs/heads/main']);
  assert.equal(git(at.repo, 'show', `${first.value.waiting[0].commit}:${PLACE}/greet/do-work/run.mjs`), TEXT.replace('six', 'SIX').trim());
});

test('the packed offer returns a real editing conflict and leaves every remote ref unchanged', async () => {
  const up = makeUpstream(toolFiles('greet'));
  const { project, registry, at } = await projectWith(up, ['greet']);
  writeFileSync(join(project, PLACE, 'greet/do-work/run.mjs'), TEXT.replace('two', 'PROJECT'));
  publish(project);
  commitUpstream(up, { 'tools/greet/do-work/run.mjs': TEXT.replace('two', 'UPSTREAM') });
  writeRegistry(registry, up, ['greet']);
  const clones = keptRegistry(registry, at.state);
  const before = refsOf(at.repo), { run } = packed(offer);
  const planned = run(at.state, { op: 'plan', repo: at.repo, clones });
  assert.equal(planned.status, 0);
  assert.equal(planned.value.tools.greet.state, 'both-conflict');
  const applied = run(at.state, { op: 'apply', repo: at.repo, clones, plan: planned.value });
  assert.equal(applied.status, 0);
  assert.ok(applied.value.conflicts.length > 0);
  assert.deepEqual(applied.value.waiting, []);
  assert.deepEqual(refsOf(at.repo), before);
});

test('the packed follower ignores a landing outside its authorized copy list', () => {
  const { run } = packed(follower);
  const answer = run(realpathSync(tempFolder(join(tmpdir(), 'sync-follow-state-'))), {
    landed: { remote: 'https://example.invalid/outside.git', commit: 'f'.repeat(40) },
    copies: [{ repo: 'https://example.invalid/allowed.git', checkout: '/must-not-be-opened' }],
    land: ['/must-not-be-run'],
  });
  assert.equal(answer.status, 0);
  assert.deepEqual(answer.value, { landed_copy: null, offers: [], landed: [], conflicts: [], refused: [], unchanged: [] });
});
