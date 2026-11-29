import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';

type GitLogin = { repo: string; username: string; password: string };
const active = new AsyncLocalStorage<GitLogin[]>();
const ordinary = { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' };

/** Bind vault values to this invocation only. Each login is scoped to one HTTPS repository. */
export function withGitAccess<T>(value: string, work: () => T): T {
  let entries: unknown;
  try { entries = JSON.parse(value); } catch { throw new Error('The Git credential must contain a JSON list of repository logins.'); }
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('The Git credential has no repository logins.');
  const seen = new Set<string>();
  const logins = entries.map((entry: unknown): GitLogin => {
    if (!entry || typeof entry !== 'object') throw new Error('Invalid Git repository login.');
    const { repo, username, password } = entry as Partial<GitLogin>;
    let url: URL;
    try { url = new URL(repo ?? ''); } catch { throw new Error('Invalid Git credential repository address.'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        !/^\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)+[A-Za-z0-9_-][A-Za-z0-9._-]*\.git$/u.test(url.pathname) ||
        url.href !== repo || seen.has(url.href) ||
        typeof username !== 'string' || !username || /[:\r\n\0]/u.test(username) ||
        typeof password !== 'string' || !password || /[\r\n\0]/u.test(password)) {
      throw new Error('Invalid or duplicate Git repository login.');
    }
    seen.add(url.href);
    return { repo: url.href, username, password };
  });
  return active.run(logins, work);
}

const shellWord = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";

/** Git receives login data on its child environment, and its helper matches the exact HTTPS credential prompt. */
export function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...ordinary, ...extra };
  const logins = active.getStore();
  if (!logins) return env;
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_TRACE') || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/u.test(key) ||
        key === 'GIT_CONFIG_PARAMETERS' || key === 'GIT_CURL_VERBOSE' || key === 'GIT_SSL_NO_VERIFY' ||
        key === 'GIT_ALLOW_PROTOCOL' || key === 'GIT_TEMPLATE_DIR') delete env[key];
  }
  const settings: Array<[string, string]> = [
    ['credential.helper', ''], ['http.followRedirects', 'false'], ['http.sslVerify', 'true'],
    ['protocol.allow', 'never'], ['protocol.https.allow', 'always'], ['protocol.file.allow', 'always'],
    ['credential.useHttpPath', 'true'],
    ['credential.helper', '!' + shellWord(process.execPath) + ' ' + shellWord(fileURLToPath(new URL('./git-login.mjs', import.meta.url)))],
  ];
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.WORKSHOP_GIT_LOGINS = JSON.stringify(logins);
  env.GIT_CONFIG_COUNT = String(settings.length);
  settings.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}
