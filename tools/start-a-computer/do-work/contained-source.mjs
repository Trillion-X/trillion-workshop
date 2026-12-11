// Exact offline source for a contained row apply. The public fetch has no credential;
// each later authority receives its own namespace-file copy and verifies the bytes.
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { makeHashCodeHasher } from '../../content-identity/read-data/identity.mjs';

export const WORKSHOP_REPOSITORY = 'https://github.com/Trillion-X/trillion-workshop.git';
export const COMMIT = /^[0-9a-f]{40}$/;
export const IDENTITY = /^1f:[0-9a-f]{64}$/;
export const SOURCE_LIMIT = 512 * 1024 * 1024;
export const ARTIFACT_LIMIT = 512 * 1024 * 1024;
const APPROVED = JSON.parse(readFileSync(new URL('../read-data/contained-renderers.json', import.meta.url), 'utf8'));
// Native containers translate declared /opt paths into their private run folder;
// resolve the installed package instead of assuming that /opt exists on the host.
const DEPENDENCIES = dirname(dirname(dirname(createRequire(import.meta.url).resolve('@noble/hashes/blake3.js'))));
export const refuse = words => Object.assign(new Error(words), { exit: 2, safeMessage: words });
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export function onlyKeys(value, keys, where) {
  if (!object(value) || Object.keys(value).some(key => !keys.includes(key))) throw refuse(`${where} has unsupported fields.`);
}
export function checkedCommits(input, policy = APPROVED) {
  if (!COMMIT.test(input.renderer_commit ?? '') || !COMMIT.test(input.baseline_commit ?? '')) throw refuse('renderer_commit and baseline_commit must be full lowercase Git commit ids.');
  if (policy.repository !== WORKSHOP_REPOSITORY || !policy.reviewed_renderer_commits.includes(input.renderer_commit)) throw refuse('This renderer is not approved by the installed owner source; review and adopt the owner source before using new executable code.');
  return input;
}

// No inherited Git configuration, helpers, alternate object stores, hooks or SSH.
// Proxy variables are the native container's bounded network route.
export function gitEnvironment(environment = process.env) {
  const kept = {};
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy']) {
    if (environment[name] !== undefined) kept[name] = environment[name];
  }
  return { ...kept, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/bin/false', GIT_ALLOW_PROTOCOL: 'https:file', GIT_LFS_SKIP_SMUDGE: '1' };
}

export async function git(argv, { cwd, milliseconds = 120000, maximum = 1024 * 1024, environment = process.env } = {}) {
  const args = ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.ext.allow=never', '-c', 'protocol.ssh.allow=never', '-c', 'credential.helper=', ...argv];
  return new Promise((done, fail) => {
    const child = spawn('git', args, { cwd, env: gitEnvironment(environment), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', bytes = 0, ended = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), milliseconds);
    child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > maximum) child.kill('SIGKILL'); else out += chunk; });
    // Remote diagnostics may contain account-specific URLs; they are never echoed.
    child.stderr.resume();
    child.once('error', () => { ended = true; clearTimeout(timer); fail(new Error('The fixed Git operation could not start.')); });
    child.once('close', (code, signal) => {
      clearTimeout(timer); if (ended) return;
      if (bytes > maximum || signal || code !== 0) fail(Object.assign(new Error('The fixed Git operation did not finish; exact source was not admitted.'), { code }));
      else done(out.trim());
    });
  });
}

export async function verifiedFile(file, identity, maximum = SOURCE_LIMIT) {
  if (!IDENTITY.test(identity ?? '') || typeof file !== 'string' || !file.startsWith('/')) throw refuse('Give the immutable Files identity and its native materialized file.');
  const stat = statSync(file);
  if (!stat.isFile() || !stat.size || stat.size > maximum || realpathSync(file) !== file) throw refuse('The materialized file is redirected, empty or exceeds its byte bound.');
  const hash = makeHashCodeHasher();
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  if (hash.identity() !== identity) throw refuse('The materialized bytes do not match their immutable Files identity.');
  return { identity, bytes: stat.size };
}

export async function prepareSource(input, { output = '/out/renderer.bundle', runGit = git, folder = mkdtempSync(join(tmpdir(), 'row-source-')), policy = APPROVED } = {}) {
  onlyKeys(input, ['renderer_commit', 'baseline_commit'], 'Source preparation'); checkedCommits(input, policy);
  const repo = join(folder, 'source.git');
  await runGit(['init', '--bare', repo]);
  await runGit(['-C', repo, 'fetch', '--no-tags', '--no-recurse-submodules', WORKSHOP_REPOSITORY,
    `${input.renderer_commit}:refs/heads/row-renderer`, `${input.baseline_commit}:refs/heads/row-baseline`], { milliseconds: 600000 });
  if (await runGit(['-C', repo, 'rev-parse', '--is-shallow-repository']) !== 'false') throw refuse('The source is shallow; it cannot prove renderer ancestry.');
  for (const [ref, pin] of [['row-renderer', input.renderer_commit], ['row-baseline', input.baseline_commit]]) {
    if (await runGit(['-C', repo, 'rev-parse', `refs/heads/${ref}^{commit}`]) !== pin) throw refuse('The fetched source ref does not match its requested commit.');
  }
  await runGit(['-C', repo, 'merge-base', '--is-ancestor', input.baseline_commit, input.renderer_commit]);
  mkdirSync(dirname(output), { recursive: true });
  await runGit(['-C', repo, 'bundle', 'create', output, 'refs/heads/row-renderer', 'refs/heads/row-baseline'], { milliseconds: 240000 });
  const stat = statSync(output);
  if (!stat.size || stat.size > SOURCE_LIMIT) throw refuse('The exact source bundle exceeds its byte bound.');
  const hash = makeHashCodeHasher(); for await (const bytes of createReadStream(output)) hash.update(bytes);
  return { repository: WORKSHOP_REPOSITORY, renderer_commit: input.renderer_commit, baseline_commit: input.baseline_commit,
    source_identity: hash.identity(), source_bytes: stat.size, ancestry_verified: true };
}

export async function openSource(input, { runGit = git, folder = mkdtempSync(join(tmpdir(), 'row-renderer-')), dependencies = DEPENDENCIES, policy = APPROVED } = {}) {
  checkedCommits(input, policy);
  await verifiedFile(input.source_bundle, input.source_identity);
  const repo = join(folder, 'source.git');
  await runGit(['init', '--bare', repo]);
  // Verify in an empty repository: bundles needing prerequisite objects are refused.
  await runGit(['-C', repo, 'bundle', 'verify', input.source_bundle]);
  await runGit(['-C', repo, 'fetch', '--no-tags', input.source_bundle, 'refs/heads/row-renderer:refs/heads/row-renderer', 'refs/heads/row-baseline:refs/heads/row-baseline']);
  for (const [ref, pin] of [['row-renderer', input.renderer_commit], ['row-baseline', input.baseline_commit]]) {
    if (await runGit(['-C', repo, 'rev-parse', `refs/heads/${ref}^{commit}`]) !== pin) throw refuse('The bundle does not bind the requested renderer and baseline.');
  }
  await runGit(['-C', repo, 'fsck', '--strict', '--no-reflogs'], { milliseconds: 180000 });
  const isAncestor = async (older, newer) => {
    if (![input.baseline_commit, input.renderer_commit].includes(older) || newer !== input.renderer_commit) return null;
    try { await runGit(['-C', repo, 'merge-base', '--is-ancestor', older, newer]); return true; }
    catch (error) { if (error.code === 1) return false; throw error; }
  };
  if (!(await isAncestor(input.baseline_commit, input.renderer_commit))) throw refuse('The renderer is not a descendant of the recorded baseline.');
  const archive = async (commit, tree) => {
    if (commit !== input.renderer_commit) throw refuse('Only the bound renderer may be unpacked.');
    // A private worktree writes only under this run. Checkout does not run hooks.
    await runGit(['-C', repo, 'worktree', 'add', '--detach', tree, commit], { milliseconds: 120000 });
    if (existsSync(join(tree, 'node_modules'))) throw refuse('The source must not supply a node_modules tree.');
    if (existsSync(dependencies)) symlinkSync(dependencies, join(tree, 'node_modules'));
  };
  return { repo, folder, archive, isAncestor };
}
