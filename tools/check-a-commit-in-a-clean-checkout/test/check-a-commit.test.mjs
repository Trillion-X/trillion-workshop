// tools/check-a-commit-in-a-clean-checkout/test/check-a-commit.test.mjs
//
// A made-up project (a local bare repository) checked at one commit by the steps file that commit holds: steps that pass and
// leave a picture in {out}, a step that fails and stops the rest, a step past its seconds, a second commit that replaces the
// first checkout, a steps input refused by name, a missing or bad steps file, and refused inputs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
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
  return { origin, commit, work, clone: join(top, 'clone'), out: join(top, 'out') };
}

const node = script => ['node', '-e', script];
const STEPS = 'checks/steps.json';
const run = (p, commit, more = {}) => checkACommit({ repo: p.origin, commit, clone_folder: p.clone, out_folder: p.out, steps_file: STEPS, ...more });

test('the shipped native row declares its network hosts and accepts only committed steps', () => {
  const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
  const row = rows.records.find(record => record.payload.id === 'tool:check-a-commit-in-a-clean-checkout').payload;
  assert.equal(row.needs.network_egress, true);
  assert.equal(row.invoke.kind, 'computer');
  assert.ok(row.invoke.capabilities.includes('use-this-computer-as-you'));
  // The row declares its hosts; a present but empty may_reach would start a proxy that refuses every host.
  assert.ok(Array.isArray(row.invoke.may_reach) && row.invoke.may_reach.includes('github.com'), 'the checker declares the GitHub host its fetch needs');
  assert.notEqual(row.invoke.public_read, true);
  assert.ok(row.input_schema.required.includes('steps_file'));
  assert.equal(Object.hasOwn(row.input_schema.properties, 'steps'), false);
  assert.equal(row.input_schema.additionalProperties, false);
});

test('the committed source-proof steps read back the actual checked Git revision and platform', async () => {
  const p = project();
  const descriptor = 'tools/check-a-commit-in-a-clean-checkout/what-this-tool-does-and-how-to-run-it.json';
  mkdirSync(join(p.work, 'tools/check-a-commit-in-a-clean-checkout'), { recursive: true });
  writeFileSync(join(p.work, descriptor), readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url)));
  const proof = JSON.parse(readFileSync(new URL('../checks/read-checked-source.json', import.meta.url), 'utf8'));
  const commit = p.commit('source proof\n', proof.steps);
  const got = await run(p, commit, { read_back: [{ name: 'source', path: '{out}/checked-source.json', as: 'json' }] });
  assert.equal(got.ok, true, JSON.stringify(got));
  const evidence = readFileSync(join(got.out, 'checked-source.json'), 'utf8');
  assert.ok(evidence.endsWith('\n'), 'the proof writes a real final newline, not literal escape text');
  assert.deepEqual(JSON.parse(evidence), got.read.source, 'the checked file itself is valid JSON and is what read_back returns');
  assert.equal(got.read.source.observed_commit, commit);
  assert.equal(got.read.source.requested_commit, commit);
  assert.equal(got.read.source.platform, process.platform);
  assert.equal(got.read.source.arch, process.arch);
  assert.equal(got.read.source.committed_steps_only, true);
  assert.equal(got.read.source.empty_network_override, false);
});

test('live: the public GitHub commit runs its committed source proof with the normal network environment', { skip: process.env.CHECKOUT_LIVE_TEST !== '1' }, async () => {
  const commit = process.env.CHECKOUT_LIVE_COMMIT;
  assert.match(commit ?? '', /^[0-9a-f]{40}$/, 'name the published commit carrying the source-proof steps file');
  const top = mkdtempSync(join(tmpdir(), 'checked-public-source-'));
  try {
    const got = await checkACommit({
      repo: 'https://github.com/Trillion-X/trillion-workshop.git', commit,
      clone_folder: join(top, 'clone'), out_folder: join(top, 'out'),
      steps_file: 'tools/check-a-commit-in-a-clean-checkout/checks/read-checked-source.json',
      read_back: [{ name: 'source', path: '{out}/checked-source.json', as: 'json' }],
    });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.read.source.observed_commit, commit);
    assert.equal(got.read.source.requested_commit, commit);
    assert.equal(got.read.source.committed_steps_only, true);
    assert.equal(got.read.source.empty_network_override, false);
  } finally { rmSync(top, { recursive: true, force: true }); }
});

// The installed engine uses the central generated map. Starting the source file
// in the repository would hide a missing sibling module in that actual layout.
function packagedChecker(t) {
  const repository = fileURLToPath(new URL('../../../', import.meta.url));
  const folder = mkdtempSync(join(tmpdir(), 'checker-package-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const card = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records[0].payload;
  const map = JSON.parse(readFileSync(join(repository, 'package-files.json'), 'utf8'));
  assert.ok(Object.hasOwn(map, card.id), 'the central map must name the checker; the card is not a fallback');
  for (const item of map[card.id]) {
    assert.ok(item.package, 'this checker has source packages only');
    for (const part of item.paths) {
      const target = join(folder, item.at, part);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(join(repository, 'tools', item.package, part), target, { recursive: true });
    }
  }
  return input => spawnSync(process.execPath, [join(folder, card.invoke.run[1])], {
    cwd: folder, env, input: JSON.stringify(input), encoding: 'utf8', timeout: 15000,
  });
}

test('the packaged checker reaches input validation using only its central package map', t => {
  const done = packagedChecker(t)({});
  assert.equal(done.error, undefined);
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.stderr, '');
  const answer = JSON.parse(done.stdout).result;
  assert.equal(answer.ok, false);
  assert.match(answer.refused.said, /^repo was refused:/);
});

test('the packaged checker runs and closes a real committed fixture step with its lifetime owner', t => {
  const p = project('checker-package-step-');
  t.after(() => rmSync(dirname(p.origin), { recursive: true, force: true }));
  const commit = p.commit('packaged source\n', [{ id: 'read', run: node("process.stdout.write(require('fs').readFileSync('page.txt','utf8'))") }]);
  const done = packagedChecker(t)({ repo: p.origin, commit, clone_folder: p.clone, out_folder: p.out, steps_file: STEPS });
  assert.equal(done.error, undefined);
  assert.equal(done.status, 0, done.stderr);
  const answer = JSON.parse(done.stdout).result;
  assert.equal(answer.commit, commit);
  assert.equal(answer.ok, true, done.stdout);
  assert.equal(answer.steps.length, 1);
  assert.deepEqual(answer.steps[0].last_lines, ['packaged source']);
  assert.equal(answer.steps[0].exit, 0);
  assert.equal(answer.steps[0].process_group_stopped, true);
  assert.equal(answer.steps[0].termination.worker_exit_code, 0);
});

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(assertion, milliseconds = 4000) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    if (assertion()) return;
    await delay(10);
  }
  assert.fail('The owned fixture did not reach its expected state before its deadline.');
}
const absent = pid => {
  try { process.kill(pid, 0); return false; } catch (error) {
    if (error.code === 'ESRCH') return true;
    throw error;
  }
};
// Every fixture exits naturally within eight seconds even if the lifetime
// behavior under test is broken. It never adopts or signals a preexisting PID.
function familyStep({ finish = false, seconds = 5 } = {}) {
  const descendant = "process.on('SIGTERM',()=>{});process.send('ready');setTimeout(()=>process.exit(0),8000);setInterval(()=>{},1000)";
  const worker = `const {spawn}=require('node:child_process');
    const fs=require('node:fs');
    process.on('SIGTERM',()=>{});
    const child=spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:['ignore','ignore','ignore','ipc']});
    child.once('message',()=>{
      fs.writeFileSync(process.env.OUT+'/family.json',JSON.stringify({worker:process.pid,descendant:child.pid}));
      ${finish ? 'process.exit(0)' : ''}
    });
    setTimeout(()=>process.exit(0),8000);setInterval(()=>{},1000);`;
  return { id: 'owned-family', run: node(worker), env: { OUT: '{out}' }, seconds };
}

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
  assert.equal(got.steps[0].process_group_stopped, true);
});

test('a completed worker cannot leave its ordinary descendant holding the checkout', async () => {
  const p = project('checker-owned-exit-');
  const commit = p.commit('normal exit\n', [familyStep({ finish: true })]);
  const got = await run(p, commit, { read_back: [{ name: 'family', path: '{out}/family.json', as: 'json' }] });
  assert.equal(got.ok, true, JSON.stringify(got));
  assert.equal(got.steps[0].process_group_stopped, true);
  assert.equal(got.steps[0].termination.worker_exit_code, 0);
  await until(() => absent(got.read.family.worker) && absent(got.read.family.descendant));
  assert.equal(existsSync(join(p.clone, 'completed-checkouts', basename(got.checkout))), true);
});

test('a deadline stops a SIGTERM-ignoring worker and descendant before returning', async () => {
  const p = project('checker-owned-timeout-');
  const commit = p.commit('timeout\n', [familyStep({ seconds: 1 }), { id: 'must-not-run', run: node('') }]);
  const got = await run(p, commit, { read_back: [{ name: 'family', path: '{out}/family.json', as: 'json' }] });
  assert.equal(got.ok, false);
  assert.equal(got.steps.length, 1);
  assert.equal(got.steps[0].exit, null);
  assert.equal(got.steps[0].timed_out, true);
  assert.equal(got.steps[0].process_group_stopped, true);
  assert.equal(absent(got.read.family.worker), true);
  assert.equal(absent(got.read.family.descendant), true);
});

test('checker parent SIGKILL closes ownership and stops only its created step family', async t => {
  const p = project('checker-parent-loss-');
  const commit = p.commit('parent death\n', [familyStep()]);
  const input = { repo: p.origin, commit, clone_folder: p.clone, out_folder: p.out, steps_file: STEPS };
  const checker = spawn(process.execPath, [fileURLToPath(new URL('../do-work/check-a-commit.mjs', import.meta.url))], { stdio: ['pipe', 'ignore', 'ignore'] });
  checker.stdin.end(JSON.stringify(input));
  t.after(async () => {
    // This ChildProcess handle is the test's own live child, never a PID from
    // external input. The fixture's natural deadline bounds any broken owner.
    if (checker.exitCode === null && checker.signalCode === null) checker.kill('SIGKILL');
  });
  let folder;
  await until(() => {
    if (!existsSync(p.out)) return false;
    folder = readdirSync(p.out).map(name => join(p.out, name)).find(path => existsSync(join(path, 'family.json')));
    return Boolean(folder);
  });
  const family = JSON.parse(readFileSync(join(folder, 'family.json'), 'utf8'));
  const ended = once(checker, 'exit');
  assert.equal(checker.kill('SIGKILL'), true);
  await ended;
  await until(() => absent(family.worker) && absent(family.descendant));
  // An abruptly ended checker never publishes a normal completion marker.
  const checkout = readdirSync(join(p.clone, 'checkouts')).find(name => name.startsWith(commit + '-'));
  assert.equal(existsSync(join(p.clone, 'completed-checkouts', checkout)), false);
});

test('unknown cleanup fails closed and preserves that checkout on the next check', async () => {
  const p = project('checker-unconfirmed-cleanup-');
  const commit = p.commit('uncertain cleanup\n', [{ id: 'success', run: node('') }]);
  const realKill = process.kill;
  process.kill = function(pid, signal) {
    if (pid < 0 && signal === 0) throw Object.assign(new Error('readback unavailable'), { code: 'EIO' });
    return realKill.call(process, pid, signal);
  };
  let uncertain;
  try { uncertain = await run(p, commit); } finally { process.kill = realKill; }
  assert.equal(uncertain.ok, false);
  assert.equal(uncertain.steps[0].termination.worker_exit_code, 0);
  assert.equal(uncertain.steps[0].exit, null);
  assert.equal(uncertain.steps[0].process_group_stopped, false);
  assert.equal(uncertain.steps[0].lifetime_failure.cleanup.reason, 'unexpected-probe-error');
  assert.equal(existsSync(join(p.clone, 'completed-checkouts', basename(uncertain.checkout))), false);
  const later = await run(p, commit);
  assert.equal(later.ok, true, JSON.stringify(later));
  assert.equal(existsSync(uncertain.checkout), true);
  assert.notEqual(later.checkout, uncertain.checkout);
});

test('a second commit replaces the first checkout, so one stays, and its own steps run', async () => {
  const p = project();
  const first = p.commit('one\n', [{ id: 'read', run: node('') }]);
  const previous = await run(p, first);
  const checkouts = join(p.clone, 'checkouts');
  const finderEntry = join(checkouts, '.DS_Store');
  writeFileSync(finderEntry, 'unrelated');
  const second = p.commit('two\n', [{ id: 'read-two', run: node("process.stdout.write(require('fs').readFileSync('page.txt','utf8'))") }]);
  const got = await run(p, second);
  assert.deepEqual(got.steps.map(step => [step.id, step.last_lines]), [['read-two', ['two']]]);
  assert.equal(git(got.checkout, 'rev-parse', 'HEAD'), second);
  assert.equal(git(got.checkout, 'rev-parse', '--git-common-dir'), '.git');
  assert.deepEqual(readdirSync(checkouts).sort(), ['.DS_Store', basename(got.checkout)].sort());
  assert.equal(readFileSync(finderEntry, 'utf8'), 'unrelated');
  assert.ok(!existsSync(previous.checkout));
});

test('overlapping checks of the same commit keep independent source and output', async () => {
  const p = project();
  const commit = p.commit('one\n', [
    { id: 'read', run: node("setTimeout(() => console.log(require('fs').readFileSync('page.txt','utf8').trim()), 200)") },
  ]);
  const input = { repo: p.origin, commit, clone_folder: p.clone, out_folder: p.out, steps_file: STEPS };
  const then = { now: () => 0 };
  const [first, second] = await Promise.all([checkACommit(input, then), checkACommit(input, then)]);
  for (const result of [first, second]) {
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.steps[0].last_lines, ['one']);
    assert.equal(git(result.checkout, 'rev-parse', 'HEAD'), commit);
  }
  assert.notEqual(first.checkout, second.checkout);
  assert.notEqual(first.out, second.out);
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

test('the checker proxy admits only its existing public hosts and three exact local services', () => {
  const card = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'))
    .records.find(record => record.payload.id === 'tool:check-a-commit-in-a-clean-checkout').payload;
  // 0f414be6e (#558, Dec 8 2026) added the hosts a Linux Rust check needs: the Docker Hub image pull, crates.io, Debian packages.
  assert.deepEqual(card.invoke.may_reach, ['github.com', 'registry.npmjs.org', 'auth.docker.io', 'registry-1.docker.io',
    'production.cloudfront.docker.com', 'index.crates.io', 'static.crates.io', 'deb.debian.org']);
  assert.equal(card.invoke.public_read, undefined);
  assert.deepEqual(card.invoke.private_targets, [
    { host: '127.0.0.1', port: 3106 },
    { host: '127.0.0.1', port: 11434 },
    { host: '127.0.0.1', port: 8099 },
  ]);
  assert.deepEqual(card.invoke.capabilities, ['use-this-computer-as-you', 'read-processes']);
  assert.deepEqual(card.input_schema.properties.computer.required, ['use-this-computer-as-you', 'read-processes']);
  assert.deepEqual(Object.keys(card.input_schema.properties.computer.properties), ['use-this-computer-as-you', 'read-processes']);
  assert.deepEqual(card.input_schema.properties.computer.properties['read-processes'].properties, {});
  assert.equal(card.invoke.capabilities_named_by_input, undefined);
  assert.deepEqual(Object.keys(card.invoke.files), ['package_files']);
  assert.deepEqual(card.invoke.files.package_files.find(item => item.package === 'process-session'), {
    package: 'process-session',
    paths: ['do-work/run-owned-process.mjs', 'do-work/owned-process-lifetime.mjs'],
    at: '/opt/process-session',
  });
  assert.equal(card.input_schema.additionalProperties, false);
  assert.equal(card.input_schema.properties.private_targets, undefined);
  assert.equal(card.input_schema.properties.steps, undefined);
});
