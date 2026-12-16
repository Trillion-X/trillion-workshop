// A narrow transport for the existing Mac release owners. It accepts exact published commits,
// never a command, script, arbitrary path, replacement workflow definition, key, or native answer.
// The existing admission owner runs every heavy phase; held-release owns signing; the native
// release workflow owns build/notarization/check/publication history. Its stage operation hands a
// verified candidate to the app's existing quiet-update/rollback owner; it never edits a signed bundle.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { homedir } from 'node:os';
import { createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { embeddedCommitProblem } from '../../build-a-linux-engine-archive/do-work/build-engine-archive.mjs';

const execute = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const PLACES = JSON.parse(readFileSync(join(HERE, 'mac-release-places.json'), 'utf8'));
const COMMIT = /^[0-9a-f]{40}$/;
const WORKFLOW = 'workflow:release-a-mac-app-with-apples-own-tools';
const OPERATIONS = new Set(['plan', 'prepare-engine', 'release', 'inspect', 'stage']);
const FIELDS = new Set(['operation', 'engine_commit', 'app_commit', 'workshop_commit', 'actor', 'prior_run', 'computer']);
const MAX_OUTPUT = 8 * 1024 * 1024;
const DIAGNOSTIC_TAIL = 64 * 1024;
if (!Number.isInteger(PLACES.clone_timeout_seconds) || PLACES.clone_timeout_seconds <= 0) throw new Error('mac-release-places.json clone_timeout_seconds must be a positive whole number of seconds.');
const CLONE_TIMEOUT_MS = PLACES.clone_timeout_seconds * 1000;

export function requestOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('A release request is an object.');
  for (const key of Object.keys(value)) if (!FIELDS.has(key)) throw new Error('The release accepts no field named ' + key + '.');
  if (!OPERATIONS.has(value.operation)) throw new Error('Name plan, prepare-engine, release, inspect or stage.');
  for (const key of ['engine_commit', 'app_commit', 'workshop_commit']) {
    if (!COMMIT.test(value[key] ?? '')) throw new Error(key + ' must be one exact lowercase commit.');
  }
  if (typeof value.actor !== 'string' || !/^ai:[A-Za-z0-9_.:-]{1,180}$/.test(value.actor)) throw new Error('Name the actual registered AI actor.');
  if (value.prior_run !== undefined && (typeof value.prior_run !== 'string' || !/^[A-Za-z0-9_:-]{1,256}$/.test(value.prior_run))) {
    throw new Error('prior_run must name the original native release attempt.');
  }
  return Object.fromEntries([...FIELDS].filter(key => key !== 'computer' && value[key] !== undefined).map(key => [key, value[key]]));
}

export function physical(path) {
  const absolute = resolve(path);
  if (!existsSync(absolute) || realpathSync(absolute) !== absolute) throw new Error('A release place must exist at its physical path: ' + absolute);
  return absolute;
}

export function makeUnder(home, name) {
  if (typeof name !== 'string' || !name || name.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('A release place must be a relative path without traversal.');
  let at = physical(home);
  for (const part of name.split('/')) {
    at = join(at, part);
    if (!existsSync(at)) mkdirSync(at, { mode: 0o700 });
    if (!lstatSync(at).isDirectory() || realpathSync(at) !== at) throw new Error('A release place is not its own physical directory: ' + at);
  }
  return at;
}

export function placesOf(input, home = homedir()) {
  home = physical(home);
  const pair = input.app_commit + '-' + input.engine_commit + '-' + input.workshop_commit;
  return {
    home, pair,
    work: join(home, PLACES.work, pair),
    sources: Object.fromEntries(['app', 'engine', 'workshop'].map(role => [role, join(home, PLACES[role].home)])),
    admission: join(home, PLACES.admission),
    wf: join(home, PLACES.wf),
    config: join(home, PLACES.wf_config),
    builder: join(home, PLACES.builder),
  };
}

const json = file => {
  physical(file);
  if (!lstatSync(file).isFile() || lstatSync(file).size > 512 * 1024) throw new Error('A release record is not a bounded regular file.');
  return JSON.parse(readFileSync(file, 'utf8'));
};
function keep(file, value) { writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); }
export function keepNativeInput(work, value) {
  const file = join(physical(work), 'release-input.json');
  keep(file, value);
  return '@' + physical(file);
}
export async function command(program, args, options = {}) {
  const effective = { encoding: 'utf8', maxBuffer: MAX_OUTPUT, timeout: 60_000, ...options };
  const started = performance.now();
  const pending = execute(program, args, effective);
  try {
    return (await pending).stdout.trim();
  } catch (error) {
    const output = value => {
      const bytes = Buffer.from(value ?? '', effective.encoding);
      return { bytes: bytes.length, tail: bytes.subarray(-DIAGNOSTIC_TAIL).toString('utf8'),
        truncated: bytes.length > DIAGNOSTIC_TAIL };
    };
    const failure = {
      program, args, pid: pending.child?.pid ?? null,
      code: error.code ?? null, signal: error.signal ?? null, killed: error.killed ?? false,
      timeout_ms: effective.timeout, elapsed_ms: Math.round(performance.now() - started),
      stdout: output(error.stdout), stderr: output(error.stderr),
    };
    throw new Error('The release command failed: ' + JSON.stringify(failure), { cause: error });
  }
}
async function git(at, ...args) { return command('/usr/bin/git', ['-C', at, ...args]); }

export function sourceOrigin(role, origin) {
  const repo = PLACES[role]?.repository;
  if (!repo) return false;
  return ['https://github.com/' + repo + '.git', 'https://github.com/' + repo, 'git@github.com:' + repo + '.git'].includes(origin);
}

async function published(role, folder, commit) {
  physical(folder);
  if (!sourceOrigin(role, await git(folder, 'remote', 'get-url', 'origin'))) throw new Error(role + ' is not the declared release repository.');
  await git(folder, 'fetch', '--no-tags', 'https://github.com/' + PLACES[role].repository + '.git', '+refs/heads/main:refs/remotes/origin/main');
  await git(folder, 'cat-file', '-e', commit + '^{commit}');
  await git(folder, 'merge-base', '--is-ancestor', commit, 'origin/main');
  return { commit, head: await git(folder, 'rev-parse', 'origin/main') };
}

async function cloneOnce(role, source, target, commit) {
  if (!existsSync(target)) {
    await command('/usr/bin/git', ['clone', '--quiet', '--local', '--no-checkout', source, target], { timeout: CLONE_TIMEOUT_MS });
    await git(target, 'remote', 'set-url', 'origin', 'https://github.com/' + PLACES[role].repository + '.git');
    await command('/usr/bin/git', ['-C', target, 'checkout', '--quiet', '--detach', commit], { timeout: CLONE_TIMEOUT_MS });
  }
  physical(target);
  if (await git(target, 'rev-parse', 'HEAD') !== commit || await git(target, 'status', '--porcelain', '--untracked-files=all')) {
    throw new Error('The release-owned ' + role + ' checkout differs from its selected source; no checkout was reset or cleaned.');
  }
  return target;
}

export function admissionCommand(paths, argv) {
  // This is the current user's committed-loader entry. Its normal generation, slots,
  // process identity and cleanup remain authoritative. Only time is bounded more tightly.
  return ['/usr/bin/python3', ['-I', '-S', '-B', paths.admission,
    '--timeout-seconds', '5400', '--admission-timeout-seconds', '900', '--', ...argv]];
}

// Keep the complete owner log on disk with backpressure, and only bounded diagnostic tails in
// memory. Rust/Xcode output volume does not terminate the admission supervisor or its workers.
export async function retainOwnerOutput(child, { log, onStderr = () => {} }) {
  const output = createWriteStream(log, { flags: 'wx', mode: 0o600 });
  let logError = null;
  output.on('error', error => { logError ??= error; });
  const logFinished = finished(output);
  logFinished.catch(() => {}); // Retain an early write error until the existing owner has ended.
  const tails = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  const bytes = { stdout: 0, stderr: 0 };
  const ended = new Promise((resolveEnd, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolveEnd({ code, signal }));
  });
  ended.catch(() => {});
  const collect = async (kind, stream) => {
    for await (const chunk of stream) {
      bytes[kind] += chunk.length;
      tails[kind] = Buffer.concat([tails[kind], chunk]).subarray(-DIAGNOSTIC_TAIL);
      if (kind === 'stderr') onStderr(tails.stderr.toString('utf8'));
      if (!logError && !output.destroyed) {
        try { if (!output.write(chunk)) await once(output, 'drain'); }
        catch (error) { logError ??= error; }
      }
    }
  };
  await Promise.all([collect('stdout', child.stdout), collect('stderr', child.stderr)]);
  const endedBy = await ended;
  output.end();
  await logFinished.catch(error => { logError ??= error; });
  if (logError) throw new Error('The existing release owner ended, but its complete log could not be retained: ' + logError.message);
  return { ...endedBy, stdout: tails.stdout.toString('utf8'), stderr: tails.stderr.toString('utf8'),
    stdout_truncated: bytes.stdout > DIAGNOSTIC_TAIL, stderr_truncated: bytes.stderr > DIAGNOSTIC_TAIL };
}

export async function admitted(paths, argv, { cwd, env, log, onStderr = () => {} }) {
  physical(paths.admission);
  const [program, args] = admissionCommand(paths, argv);
  const child = spawn(program, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const retained = retainOwnerOutput(child, { log, onStderr });
  const done = await retained;
  if (done.code !== 0) throw new Error('The existing release owner ended with ' + String(done.code ?? done.signal) + '; inspect ' + log + '.');
  return done;
}

async function verifyEngine(input, paths) {
  const root = physical(join(paths.builder, 'release-inputs', input.engine_commit.slice(0, 9)));
  const engine = physical(join(root, 'trillion'));
  const host_events = physical(join(root, 'host-events.json'));
  const problem = embeddedCommitProblem(readFileSync(engine), input.engine_commit);
  if (problem) throw new Error(problem);
  await command('/usr/bin/codesign', ['--verify', '--strict', engine]);
  return { engine, host_events };
}

// The reviewed X tree supplies the managed deployment. No caller-supplied paths.
export async function deploymentInputs(engine, built) {
  const { spec: relativeSpec, resource, digest } = PLACES.deployment;
  const spec = physical(join(engine, relativeSpec));
  const bootstrap = physical(join(dirname(spec), resource));
  if (built) {
    const signed = physical(join(built, 'Contents/Resources', resource));
    if (!readFileSync(signed).equals(readFileSync(bootstrap))) {
      throw new Error('The signed share destination differs from the selected deployment.');
    }
  }
  const hashes = await command(digest, ['--no-names', spec, bootstrap]);
  const [spec_blake3, resource_blake3] = hashes.split(/\s+/);
  if (![spec_blake3, resource_blake3].every(hash => /^[0-9a-f]{64}$/.test(hash))) {
    throw new Error('Missing deployment digests.');
  }
  return { spec, spec_blake3, resource_blake3 };
}

export function releaseInput(input, app, workshop, carry) {
  return {
    app, scheme: PLACES.scheme, lane: join(workshop, PLACES.lane), carry,
    expect_entitlements: PLACES.expect_entitlements,
    engine_commit: input.engine_commit, app_commit: input.app_commit,
    continues_run: input.prior_run ?? null,
    request: 'Release the reviewed exact app ' + input.app_commit + ' with engine ' + input.engine_commit +
      (input.prior_run ? '; preceding native attempt ' + input.prior_run + '; retain its recorded outcome.' : '.'),
    work_place: app,
  };
}

export function checkedRelease(input, context, app) {
  // The current check-the-release owner emits seven checks for our one helper entitlement:
  // accepted notarization, stapled app and DMG, deep codesign, Gatekeeper app and DMG, and
  // Contents/Helpers/trillion's allow-unsigned-executable-memory entitlement. Native answer
  // acceptance remains the owner; this adapter only consumes its completed, held evidence.
  const selected = context?.answers?.selected?.['check-the-release'];
  const checked = selected?.answer;
  if (context?.protocol !== 'native-workflow-context/1' || context.workflow !== WORKFLOW ||
      context.state?.status !== 'completed' || context.state?.steps?.['check-the-release'] !== 'completed' ||
      context.input?.app !== app || context.input?.app_commit !== input.app_commit ||
      context.input?.engine_commit !== input.engine_commit || !selected?.present ||
      checked?.commit !== input.app_commit || checked?.app_path !== join(app, '.build/release/Trillion.app') ||
      !Array.isArray(checked?.checks) || checked.checks.length < 7 || !checked.checks.every(check => check.held === true)) {
    throw new Error('The original native release does not hold a completed, matching checked candidate.');
  }
  return checked;
}

export async function runRelease(given, { home = homedir(), platform = process.platform } = {}) {
  const input = requestOf(given), paths = placesOf(input, home);
  if (platform !== 'darwin') throw new Error('The existing Mac release owners run on macOS.');
  const receipts = ['prepared.json', 'release-input.json', 'release-started.json', 'release-run.json', 'release-result.json', 'stage-started.json', 'staged.json'];
  if (input.operation === 'inspect') {
    return { operation: input.operation, work: paths.work,
      receipts: Object.fromEntries(receipts.filter(name => existsSync(join(paths.work, name))).map(name => [name, json(join(paths.work, name))])) };
  }
  const publishedSources = {};
  for (const role of ['app', 'engine', 'workshop']) publishedSources[role] = await published(role, paths.sources[role], input[role + '_commit']);
  physical(paths.admission); physical(paths.wf); physical(paths.config);
  if (input.operation === 'plan') return { operation: input.operation, workflow: WORKFLOW, sources: publishedSources, work: paths.work,
    admission: paths.admission, signing_owner: 'scripts/macos-keychain-state.mjs held-release', installs: false };
  makeUnder(paths.home, relative(paths.home, paths.work));
  const clones = {};
  for (const role of ['app', 'engine', 'workshop']) clones[role] = await cloneOnce(role, paths.sources[role],
    join(paths.work, PLACES[role].clone), input[role + '_commit']);
  // The app's native-release DATA is the existing producer contract; reject another layout
  // instead of guessing a package, binary or carried source.
  const native = json(join(clones.app, 'macos/native-release.json'));
  if (resolve(clones.app, native.engine_repo) !== clones.engine || native.engine_binary !== 'trillion' ||
      native.engine_package !== 'trillion-x-host') throw new Error('The published app names another native producer layout.');
  const env = { ...process.env, WF_ACTOR: input.actor, WF_CONFIG: paths.config,
    WF_WORKSHOP_PLACE: clones.workshop, WF_WORKSHOP_COMMIT: input.workshop_commit };
  if (input.operation === 'stage') {
    const record = json(join(paths.work, 'release-result.json'));
    if (record.actor !== input.actor || record.app_commit !== input.app_commit || record.engine_commit !== input.engine_commit ||
        typeof record.native?.run !== 'string') throw new Error('This actor has no matching native release receipt.');
    const context = JSON.parse(await command(paths.wf, ['context', record.native.run,
      JSON.stringify({ sections: ['input', 'state'], answers: ['check-the-release'], limit: 1 })], { env }));
    const checked = checkedRelease(input, context, clones.app);
    const built = physical(checked.app_path);
    const problem = embeddedCommitProblem(readFileSync(join(built, 'Contents/Helpers/trillion')), input.engine_commit);
    if (problem) throw new Error(problem);
    if (!readFileSync(join(built, 'Contents/Resources/computer/product-settings.json')).equals(readFileSync(join(clones.app, 'computer/product-settings.json')))) {
      throw new Error('The signed app does not carry the reviewed product-settings bytes.');
    }
    const deployment = await deploymentInputs(clones.engine, built);
    if (context.input.carry?.spec !== deployment.spec ||
        record.workshop_commit !== input.workshop_commit ||
        Object.entries(deployment).some(([key, value]) => record.deployment?.[key] !== value)) {
      throw new Error('The release receipt differs from the selected deployment.');
    }
    const marker = join(paths.work, 'stage-started.json');
    if (existsSync(marker)) return { operation: 'inspect', work: paths.work, already_staged_or_pending: true,
      receipt: existsSync(join(paths.work, 'staged.json')) ? json(join(paths.work, 'staged.json')) : null,
      reason: 'Read the app update owner before trying again; a staged request is never blindly repeated.' };
    keep(marker, { run: record.native.run, snapshot: context.snapshot, build: checked.build, at: new Date().toISOString() });
    const log = join(paths.work, 'stage.log');
    const done = await admitted(paths, ['/bin/sh', join(clones.app, 'scripts/stage-macos-app.sh'), built,
      '/Applications/Trillion.app', join(clones.app, 'macos/screen-update-gates.json')], { cwd: clones.app, env, log });
    const result = { operation: input.operation, run: record.native.run, snapshot: context.snapshot,
      app_commit: input.app_commit, engine_commit: input.engine_commit, build: checked.build, log, work: paths.work,
      staged: true, installed: false, said: done.stdout,
      next: 'Read the installed app, carried engine and update-owner outcome; staged does not mean installed.' };
    keep(join(paths.work, 'staged.json'), result);
    return result;
  }
  if (input.operation === 'prepare-engine') {
    const prepared = join(paths.work, 'prepared.json');
    if (existsSync(prepared)) return { ...json(prepared), reused: true, carry: await verifyEngine(input, paths) };
    const started = join(paths.work, 'engine-started.json');
    if (existsSync(started)) throw new Error('This exact engine preparation was already attempted; reconcile its retained log before another call.');
    keep(started, { input, at: new Date().toISOString() });
    const log = join(paths.work, 'engine.log');
    await admitted(paths, [process.execPath, join(clones.app, 'scripts/macos-keychain-state.mjs'), 'held-release', '--',
      '/bin/sh', join(clones.app, 'scripts/build-from-main.sh'), input.engine_commit, input.app_commit],
      { cwd: clones.app, env, log });
    const result = { operation: input.operation, app_commit: input.app_commit, engine_commit: input.engine_commit,
      workshop_commit: input.workshop_commit, actor: input.actor, carry: await verifyEngine(input, paths), log, work: paths.work };
    keep(prepared, result);
    return result;
  }
  if (!existsSync(join(paths.work, 'prepared.json'))) throw new Error('Prepare and verify this exact signed engine before starting its native release.');
  const marker = join(paths.work, 'release-started.json');
  if (existsSync(marker)) return { operation: 'inspect', work: paths.work, already_started: true,
    receipt: existsSync(join(paths.work, 'release-result.json')) ? json(join(paths.work, 'release-result.json')) : null,
    run: existsSync(join(paths.work, 'release-run.json')) ? json(join(paths.work, 'release-run.json')) : null,
    reason: 'Reconcile or continue the same native release run; no second start was made.' };
  if (publishedSources.app.head !== input.app_commit) throw new Error('The native release requires current app main; re-review the newer app source before release.');
  const deployment = await deploymentInputs(clones.engine);
  const nativeInput = releaseInput(input, clones.app, clones.workshop, {
    ...await verifyEngine(input, paths), spec: deployment.spec,
  });
  // The current admission supervisor owns its lifetime pipe and deliberately gives
  // workers stdin=DEVNULL. wf's existing @FILE input preserves the exact request
  // without changing that supervisor or exposing personal input in process argv.
  const inputArgument = keepNativeInput(paths.work, nativeInput);
  keep(marker, { input, deployment, native_input: nativeInput, input_file: inputArgument.slice(1), at: new Date().toISOString() });
  const log = join(paths.work, 'release.log');
  const runReceipt = join(paths.work, 'release-run.json');
  const saveRun = text => {
    const run = text.match(/^run (\/[^\r\n]+workflow_release-a-mac-app-with-apples-own-tools)\s*$/m)?.[1];
    if (run && !existsSync(runReceipt)) keep(runReceipt, { run, actor: input.actor, prior_run: input.prior_run ?? null });
  };
  const done = await admitted(paths, [paths.wf, 'start', WORKFLOW, inputArgument], {
    cwd: clones.app, env, log, onStderr: saveRun,
  });
  if (done.stdout_truncated) throw new Error('The native release ended with a result larger than its bounded receipt; reconcile the complete retained log.');
  const nativeResult = JSON.parse(done.stdout);
  if (typeof nativeResult.run !== 'string' || typeof nativeResult.status !== 'string') throw new Error('The native release returned no run identity and state; inspect its retained log.');
  saveRun('run ' + nativeResult.run);
  const result = { operation: input.operation, workflow: WORKFLOW, actor: input.actor, app_commit: input.app_commit,
    engine_commit: input.engine_commit, workshop_commit: input.workshop_commit, deployment, native: nativeResult, work: paths.work, log,
    installed: false, note: 'The native workflow owns its checks and publication. This receipt alone does not mean the app was installed or made public.' };
  keep(join(paths.work, 'release-result.json'), result);
  return result;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    let input = '';
    for await (const chunk of process.stdin) {
      input += chunk;
      if (Buffer.byteLength(input) > 16_384) throw new Error('The release request exceeds 16 KiB.');
    }
    process.stdout.write(JSON.stringify({ result: await runRelease(JSON.parse(input)) }) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ result: { refused: { said: error.message } } }) + '\n');
    process.exitCode = 1;
  }
}
