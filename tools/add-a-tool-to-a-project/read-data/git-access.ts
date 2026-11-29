import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync, type SpawnSyncOptions, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';
import { fileURLToPath } from 'node:url';

type GitLogin = { repo: string; username: string; password: string };
type SshLogin = { repo: string; endpoint: string; private_key: string; host_key: string };
const active = new AsyncLocalStorage<{ https: GitLogin[]; ssh: Map<string, SshLogin> }>();
const ordinary = { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' };
const REPO_PATH = /^\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)+[A-Za-z0-9_-][A-Za-z0-9._-]*\.git$/u;

/** Bind vault values to this invocation only. This process sends SSH keys to Git's launcher over a private descriptor. */
export function withGitAccess<T>(value: string, work: () => T): T {
  let entries: unknown;
  try { entries = JSON.parse(value); } catch { throw new Error('The Git credential must contain a JSON list of repository logins.'); }
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('The Git credential has no repository logins.');
  const seen = new Set<string>();
  const https: GitLogin[] = [];
  const ssh = new Map<string, SshLogin>();
  const endpoints = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') throw new Error('Invalid Git repository login.');
    const { repo, username, password } = entry as Partial<GitLogin>;
    let url: URL;
    try { url = new URL(repo ?? ''); } catch { throw new Error('Invalid Git credential repository address.'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        !REPO_PATH.test(url.pathname) || url.href !== repo || seen.has(url.href)) {
      throw new Error('Invalid or duplicate Git repository login.');
    }
    seen.add(url.href);
    if ('ssh' in entry) {
      const login = readSshLogin(url.href, entry.ssh);
      if (endpoints.has(login.endpoint)) throw new Error('Duplicate Git SSH endpoint.');
      endpoints.add(login.endpoint);
      ssh.set(login.repo, login);
    } else {
      if (typeof username !== 'string' || !username || /[:\r\n\0]/u.test(username) ||
          typeof password !== 'string' || !password || /[\r\n\0]/u.test(password)) {
        throw new Error('Invalid Git HTTPS login.');
      }
      https.push({ repo: url.href, username, password });
    }
  }
  return active.run({ https, ssh }, work);
}

function readSshLogin(repo: string, input: unknown): SshLogin {
  if (!input || typeof input !== 'object') throw new Error('Invalid Git SSH login.');
  const { endpoint, private_key, host_key } = input as Partial<SshLogin>;
  let address: URL;
  try { address = new URL(endpoint ?? ''); } catch { throw new Error('Invalid Git SSH endpoint.'); }
  if (address.protocol !== 'ssh:' || !/^[A-Za-z0-9_][A-Za-z0-9_-]*$/u.test(address.username) ||
      !/^[a-z0-9][a-z0-9.-]*$/u.test(address.hostname) || address.password || address.search || address.hash ||
      !REPO_PATH.test(address.pathname) || address.href !== endpoint ||
      typeof private_key !== 'string' || !private_key.trim() ||
      typeof host_key !== 'string' || !/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/u.test(host_key)) {
    throw new Error('Invalid Git SSH endpoint or key.');
  }
  return { repo, endpoint: address.href, private_key, host_key };
}

const shellWord = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";
const helper = (file: string) => shellWord(process.execPath) + ' ' + shellWord(fileURLToPath(new URL(file, import.meta.url)));

/** Git preserves descriptor 3 for its transport subprocess. The launcher answers its scoped requests on that pipe. */
export function runGit(args: string[], options: SpawnSyncOptionsWithStringEncoding): SpawnSyncReturns<string>;
export function runGit(args: string[], options?: SpawnSyncOptions): SpawnSyncReturns<Buffer>;
export function runGit(args: string[], options: SpawnSyncOptions = {}): SpawnSyncReturns<string | Buffer> {
  const ssh = active.getStore()?.ssh;
  if (!ssh?.size) return spawnSync('git', args, options);
  const input = Buffer.from(options.input ?? '').toString('base64');
  const launcher = fileURLToPath(new URL('./git-with-ssh.mjs', import.meta.url));
  return spawnSync(process.execPath, [launcher, ...args], { ...options, input: JSON.stringify({ ssh: [...ssh.values()], input }) });
}

/** Git receives login data on its child environment, and its helper matches the exact HTTPS credential prompt. */
export function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...ordinary, ...extra };
  const access = active.getStore();
  if (!access) return env;
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_TRACE') || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/u.test(key) ||
        key === 'GIT_CONFIG_PARAMETERS' || key === 'GIT_CURL_VERBOSE' || key === 'GIT_SSL_NO_VERIFY' ||
        key === 'GIT_ALLOW_PROTOCOL' || key === 'GIT_TEMPLATE_DIR' || key === 'GIT_SSH_COMMAND' ||
        key === 'GIT_SSH' || key === 'GIT_SSH_VARIANT' || key === 'SSH_AUTH_SOCK') delete env[key];
  }
  const settings: Array<[string, string]> = [
    ['credential.helper', ''], ['http.followRedirects', 'false'], ['http.sslVerify', 'true'],
    ['protocol.allow', 'never'], ['protocol.https.allow', 'always'], ['protocol.file.allow', 'always'],
    ['credential.useHttpPath', 'true'],
    ['credential.helper', '!' + helper('./git-login.mjs')],
  ];
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.WORKSHOP_GIT_LOGINS = JSON.stringify(access.https);
  if (access.ssh.size) {
    settings.push(['protocol.ssh.allow', 'always']);
    for (const [repo, route] of access.ssh) settings.push([`url.${route.endpoint}.insteadOf`, repo]);
    env.GIT_SSH_COMMAND = helper('./git-ssh.mjs');
    env.GIT_SSH_VARIANT = 'ssh';
    env.WORKSHOP_GIT_SSH_ROUTES = JSON.stringify([...access.ssh.values()].map(route => route.endpoint));
  }
  env.GIT_CONFIG_COUNT = String(settings.length);
  settings.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}
