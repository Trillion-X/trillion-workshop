import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createReadStream, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeHashCodeHasher } from '../../content-identity/read-data/identity.mjs';
import { checkedCommits, git, gitEnvironment, openSource, prepareSource, verifiedFile, WORKSHOP_REPOSITORY } from '../do-work/contained-source.mjs';

const actualPin = 'cd412189c5a1a2720305752170beaf90f79e57fe';
function repository(t) {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), 'contained-source-test-')); t.after(() => rmSync(folder, { recursive: true, force: true }));
  const repo = join(folder, 'original'); mkdirSync(repo);
  const run = args => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args], { encoding: 'utf8', env: gitEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  run(['init']); writeFileSync(join(repo, 'source.txt'), 'baseline\n'); run(['add', '.']); run(['commit', '-m', 'baseline']); const baseline = run(['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'source.txt'), 'reviewed renderer\n'); run(['add', '.']); run(['commit', '-m', 'renderer']); const renderer = run(['rev-parse', 'HEAD']);
  return { folder, repo, baseline, renderer, run, policy: { repository: WORKSHOP_REPOSITORY, reviewed_renderer_commits: [renderer] } };
}
async function identityOf(file) { const h = makeHashCodeHasher(); for await (const b of createReadStream(file)) h.update(b); return h.identity(); }

test('real full Git history travels as a verified self-contained bundle and unpacks only the exact reviewed renderer', async t => {
  const f = repository(t), calls = [], bundle = join(f.folder, 'renderer.bundle');
  const publicFetchStandIn = (args, options) => {
    calls.push([...args]);
    // Only the network endpoint is replaced. Git itself creates, reads, verifies
    // and traverses real commit objects in this independent fixture repository.
    return git(args.map(word => word === WORKSHOP_REPOSITORY ? f.repo : word), options);
  };
  const answer = await prepareSource({ renderer_commit: f.renderer, baseline_commit: f.baseline }, { output: bundle, folder: join(f.folder, 'prep'), runGit: publicFetchStandIn, policy: f.policy });
  assert.equal(answer.ancestry_verified, true);
  assert.equal(calls.filter(args => args.includes('fetch')).length, 1);
  assert.ok(calls.find(args => args.includes('fetch')).includes(WORKSHOP_REPOSITORY));
  const source = await openSource({ renderer_commit: f.renderer, baseline_commit: f.baseline, source_bundle: bundle, source_identity: answer.source_identity }, { folder: join(f.folder, 'reader'), dependencies: '/missing-test-dependencies', policy: f.policy });
  assert.equal(await source.isAncestor(f.baseline, f.renderer), true);
  assert.equal(await source.isAncestor('f'.repeat(40), f.renderer), null);
  const tree = join(f.folder, 'tree'); await source.archive(f.renderer, tree);
  assert.equal(readFileSync(join(tree, 'source.txt'), 'utf8'), 'reviewed renderer\n');
  await assert.rejects(source.archive(f.baseline, join(f.folder, 'wrong')), /Only the bound renderer/);
});

test('a caller-controlled commit cannot approve executable renderer code, even with an otherwise valid bundle', async () => {
  assert.throws(() => checkedCommits({ renderer_commit: 'e'.repeat(40), baseline_commit: actualPin }), /not approved/);
  let called = false;
  await assert.rejects(prepareSource({ renderer_commit: 'e'.repeat(40), baseline_commit: actualPin }, { runGit: async () => { called = true; } }), /not approved/);
  assert.equal(called, false);
  await assert.rejects(prepareSource({ renderer_commit: actualPin, baseline_commit: actualPin, policy: { reviewed_renderer_commits: ['e'.repeat(40)] } }), /unsupported fields/);
});

test('changed immutable bytes fail before Git or renderer loading', async t => {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), 'immutable-source-test-')); t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'bundle'); writeFileSync(file, 'original'); const identity = await identityOf(file);
  assert.equal((await verifiedFile(file, identity)).bytes, 8);
  writeFileSync(file, 'replaced'); let called = false;
  await assert.rejects(openSource({ renderer_commit: actualPin, baseline_commit: actualPin, source_bundle: file, source_identity: identity }, { runGit: async () => { called = true; } }), /do not match/);
  assert.equal(called, false);
});

test('a bundle requiring outside ancestor objects is rejected in an empty repository', async t => {
  const f = repository(t), bundle = join(f.folder, 'partial.bundle');
  f.run(['update-ref', 'refs/heads/row-renderer', f.renderer]); f.run(['update-ref', 'refs/heads/row-baseline', f.baseline]);
  f.run(['bundle', 'create', bundle, 'refs/heads/row-renderer', `^${f.baseline}`]);
  await assert.rejects(openSource({ renderer_commit: f.renderer, baseline_commit: f.baseline, source_bundle: bundle, source_identity: await identityOf(bundle) }, { folder: join(f.folder, 'reader'), policy: f.policy }), /exact source was not admitted/);
});

test('Git inherits only the declared proxy and system paths, never caller Git controls or credentials', () => {
  const environment = gitEnvironment({ PATH: '/fixed/bin', HOME: '/run/home', HTTPS_PROXY: 'http://127.0.0.1:1234', GIT_CONFIG_COUNT: '3', GIT_SSH_COMMAND: 'unexpected-program', TOKEN: 'synthetic-private-value', NODE_OPTIONS: '--import=unexpected' });
  assert.equal(environment.HTTPS_PROXY, 'http://127.0.0.1:1234');
  for (const key of ['TOKEN', 'GIT_CONFIG_COUNT', 'GIT_SSH_COMMAND', 'NODE_OPTIONS']) assert.equal(environment[key], undefined);
  assert.equal(environment.GIT_CONFIG_GLOBAL, '/dev/null');
  assert.equal(environment.GIT_TERMINAL_PROMPT, '0');
});
