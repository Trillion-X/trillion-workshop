// tools/read-a-sites-deploy-on-a-rented-computer/do-work/read-a-sites-deploy.mjs  (stdin: the input; argv[2]: the held administrator key file)
//
// Reads one site's deploy on a rented computer that deploys the site itself when its branch is pushed (a pipeline that builds
// the pushed commit into the site's container). It only reads, over SSH as the computer's administrator; it changes nothing.
//
// mode "before" reads what makes a push unsafe now: the requests that change something (any method but settings
// quiet_methods) the site's container answered in the last window_minutes, and those its front door carried for the site's
// names, leaving out the quiet routes (a page-view beacon) and the lines that hold a left_out word (the person's own check
// walks). It also reads the commit the site's folder holds, the newest deploy logs and when the site's container started, so
// the "after" read can tell a new deploy from an old one.
// mode "after" waits (wait_seconds) until a deploy log that was not there before ends with settings deploy.done_says, the
// site's folder holds the given commit, the site's container started after that deploy log began, every log check holds in
// the new container's log and every page answers 200; then it answers what it read. Whatever did not hold by then is a
// finding: deploy-not-finished, more-than-one-deploy (two deploys for one push), commit-not-deployed, site-not-restarted,
// log-check-not-holding, page-not-200.
//
// Addresses and email addresses never leave this program: a request line is handed back as its method, route and status.
// Each value from the input that the remote script names is checked against a strict shape first, then quoted.
// The administrator key is the file named by the first argument (the run's mount of the held key), the host key is pinned from
// the input, and the connection goes through the run's own proxy (HTTPS_PROXY), as tools/administer-a-rented-host makes it.
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { administrationArguments, checkedHost, heldKeyFile, knownHostsLine } from '../../administer-a-rented-host/do-work/administration-arguments.mjs';

const SETTINGS = JSON.parse(readFileSync(new URL('../settings.json', import.meta.url), 'utf8'));
const MARK = '@@read-a-sites-deploy ';

const CONTAINER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const FOLDER = /^(?:\/[A-Za-z0-9_.-]+)+$/;
const SITE_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const PAGE_ADDRESS = /^(?:[a-z0-9.-]{1,253}|\[[0-9a-f:]+\]):[0-9]{1,5}$/;
const PATH = /^\/[A-Za-z0-9._~\/-]{0,200}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const LOG_NAME = /^[A-Za-z0-9_.-]{1,128}\.log$/;
const WORDS = /^[^\n\r\0]{1,200}$/;

const quoted = value => `'${String(value).replaceAll("'", `'\\''`)}'`;

/** The site as given, checked: answers it with its defaults, or throws saying which field to fix. */
export function checkedSite(site) {
  if (!site || typeof site !== 'object') throw new Error('site is missing: give { container, front_door_container, app_folder, deploy_logs, names, page_address, pages }.');
  const field = (key, shape, said) => { if (typeof site[key] !== 'string' || !shape.test(site[key]) || site[key].includes('..')) throw new Error(`site.${key} was refused: give ${said}.`); return site[key]; };
  const list = (key, shape, said, { empty = false } = {}) => {
    const values = site[key] ?? [];
    if (!Array.isArray(values) || (!empty && values.length === 0) || values.some(value => typeof value !== 'string' || !shape.test(value) || value.includes('..'))) throw new Error(`site.${key} was refused: give ${said}.`);
    return values;
  };
  const checks = site.log_checks ?? [];
  if (!Array.isArray(checks) || checks.some(check => !check || typeof check.say !== 'string' || !WORDS.test(check.say) || (check.where !== undefined && (typeof check.where !== 'string' || !WORDS.test(check.where))))) {
    throw new Error('site.log_checks was refused: give a list of { say, where? }, each one line of at most 200 characters.');
  }
  return {
    container: field('container', CONTAINER, 'the name of the container that runs the site'),
    front_door_container: field('front_door_container', CONTAINER, 'the name of the container that is the computer\'s front door'),
    app_folder: field('app_folder', FOLDER, 'the absolute folder the deploy checks the site\'s commit out into'),
    deploy_logs: field('deploy_logs', FOLDER, 'the absolute folder the pipeline writes one log per deploy into'),
    page_address: field('page_address', PAGE_ADDRESS, 'the address and port the site answers pages on, as the computer reaches it (172.17.0.1:3106)'),
    names: list('names', SITE_NAME, 'the site\'s names, lowercase (example.com)'),
    pages: list('pages', PATH, 'the paths of the pages to read, each starting with /'),
    quiet_routes: list('quiet_routes', PATH, 'the routes whose requests change nothing worth waiting for, each starting with /', { empty: true }),
    left_out: list('left_out', WORDS, 'the words that mark a request line as the person\'s own check, each one line', { empty: true }),
    log_checks: checks.map(({ say, where }) => (where === undefined ? { say } : { say, where })),
  };
}

/** The one script that reads the site's deploy, each part after its own mark line. `after` adds the log checks and pages. */
export function readScript(site, { minutes, after = false }) {
  const logs = quoted(site.deploy_logs);
  const lines = [
    `C=${quoted(site.container)}`, `F=${quoted(site.front_door_container)}`,
    `echo '${MARK}commit'`, `git -C ${quoted(site.app_folder)} log -1 --format=%H 2>/dev/null || true`,
    `echo '${MARK}logs'`, `ls -t ${logs} 2>/dev/null | grep '\\.log$' | head -n 8 || true`,
    `echo '${MARK}log-end'`, `N=$(ls -t ${logs} 2>/dev/null | grep '\\.log$' | head -n 1)`, `[ -n "$N" ] && tail -n 3 ${logs}/"$N" | cut -c1-300 || true`,
    `echo '${MARK}site'`, `docker inspect -f '{{.State.StartedAt}} {{.State.Status}}' "$C" 2>/dev/null || true`,
    `echo '${MARK}requests'`, `docker logs --since ${minutes}m "$C" 2>&1 | grep '"method"' | tail -n 400 || true`,
    `echo '${MARK}front'`, `docker logs --since ${minutes}m "$F" 2>&1 | grep -F ${site.names.map(name => `-e ${quoted(name)}`).join(' ')} | tail -n 2000 || true`,
  ];
  if (after) {
    site.log_checks.forEach(({ say, where }, i) => {
      lines.push(`echo '${MARK}check ${i}'`, where === undefined
        ? `docker logs "$C" 2>&1 | grep -F -e ${quoted(say)} | tail -n 1 | cut -c1-300 || true`
        : `docker logs "$C" 2>&1 | grep -F -e ${quoted(where)} | tail -n 1 | cut -c1-300 || true`);
    });
    lines.push(`echo '${MARK}pages'`);
    for (const page of site.pages) lines.push(`printf '%s %s\\n' ${quoted(page)} "$(curl -s -o /dev/null -m 20 -w '%{http_code}' -H ${quoted(`Host: ${site.names[0]}`)} ${quoted(`http://${site.page_address}${page}`)})"`);
  }
  lines.push(`echo '${MARK}end'`);
  return lines.join('\n') + '\n';
}

const FRONT_LINE = /^\S+ \S+ \S+ \[[^\]]+\] "([A-Z]+) (\S+)[^"]*" ([0-9]{3}) /;
const routeOf = path => path.split('?')[0];

/** What readScript printed, as { commit, deploy_logs, deploy_log_end, site, changing_requests, front_door_changing, checks, pages }. */
export function parseRead(stdout, site) {
  const parts = {};
  let at = null;
  for (const line of stdout.split('\n')) {
    if (line.startsWith(MARK)) { at = line.slice(MARK.length).trim(); parts[at] = []; continue; }
    if (at && line.trim()) parts[at].push(line);
  }
  const quiet = new Set(SETTINGS.quiet_methods);
  const leftOut = line => site.left_out.some(word => line.includes(word));
  const changing = ({ method, route }) => !quiet.has(method) && !site.quiet_routes.includes(route);
  const requests = (parts.requests ?? []).flatMap(line => {
    if (leftOut(line)) return [];
    try {
      const { method, route, status } = JSON.parse(line.slice(line.indexOf('{')));
      return typeof method === 'string' && typeof route === 'string' ? [{ method, route: routeOf(route), status: status ?? null }] : [];
    } catch { return []; }
  }).filter(changing);
  const front = (parts.front ?? []).flatMap(line => {
    const match = FRONT_LINE.exec(line);
    return match && !leftOut(line) ? [{ method: match[1], route: routeOf(match[2]), status: Number(match[3]) }] : [];
  }).filter(changing);
  const [startedAt = null, status = null] = (parts.site ?? [])[0]?.trim().split(' ') ?? [];
  const checks = site.log_checks.map((check, i) => {
    const line = (parts[`check ${i}`] ?? [])[0] ?? null;
    return { ...check, holds: line !== null && line.includes(check.say) };
  });
  const pages = (parts.pages ?? []).map(line => { const [path, code] = line.trim().split(' '); return { path, status: Number(code) || null }; });
  const most = Number(SETTINGS.read.most_lines);
  return {
    commit: (parts.commit ?? [])[0]?.trim() || null,
    deploy_logs: (parts.logs ?? []).map(line => line.trim()).filter(name => LOG_NAME.test(name)),
    deploy_log_end: (parts['log-end'] ?? []).map(line => line.trim()),
    site: { started_at: startedAt, status },
    changing_requests: { count: requests.length, last: requests.slice(-most) },
    front_door_changing: { count: front.length, last: front.slice(-most) },
    checks,
    pages,
  };
}

/** When a deploy log began, from its name (Elestio names each "YYYY-MM-DD-HH.MM.SS.mmm.log", in UTC), or null. */
export function logBegan(name) {
  const match = /^([0-9]{4}-[0-9]{2}-[0-9]{2})-([0-9]{2})\.([0-9]{2})\.([0-9]{2})\.([0-9]{3})\.log$/.exec(name);
  return match ? Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`) : null;
}

/** The findings of an after read: empty when the deploy of `commit` is in and every check holds. */
export function afterFindings(read, { commit, before }) {
  const fresh = read.deploy_logs.filter(name => !before.includes(name));
  const newest = fresh[0] ?? null;
  const finished = newest !== null && read.deploy_logs[0] === newest && read.deploy_log_end.some(line => line.includes(SETTINGS.deploy.done_says));
  const began = newest === null ? null : logBegan(newest);
  const started = read.site.started_at === null ? NaN : Date.parse(read.site.started_at);
  return [
    ...(finished ? [] : [{ kind: 'deploy-not-finished', said: newest === null ? 'No new deploy log was written after the push.' : `The new deploy log ${newest} does not end with "${SETTINGS.deploy.done_says}": ${read.deploy_log_end.join(' / ') || 'it is empty'}.` }]),
    ...(fresh.length > 1 ? [{ kind: 'more-than-one-deploy', said: `${fresh.length} deploy logs were written after the push (${fresh.join(', ')}): one push ran more than one deploy.` }] : []),
    ...(read.commit === commit ? [] : [{ kind: 'commit-not-deployed', said: `The site's folder holds ${read.commit ?? 'no commit'}, not ${commit}.` }]),
    ...(began !== null && started > began && read.site.status === 'running' ? [] : [{ kind: 'site-not-restarted', said: `The site's container (${read.site.status ?? 'not found'}, started ${read.site.started_at ?? 'never'}) did not start after the new deploy began.` }]),
    ...read.checks.filter(check => !check.holds).map(check => ({ kind: 'log-check-not-holding', said: check.where === undefined ? `The new container's log never says "${check.say}".` : `The newest line of the new container's log that holds "${check.where}" does not say "${check.say}".` })),
    ...read.pages.filter(page => page.status !== 200).map(page => ({ kind: 'page-not-200', said: `${page.path} answers ${page.status ?? 'nothing'}.` })),
  ];
}

/** One remote script run over SSH: { status, stdout, stderr }. */
function sshRunner(host, keyFile) {
  return script => {
    const folder = mkdtempSync(join(tmpdir(), 'site-deploy-'));
    try {
      const knownHostsFile = join(folder, 'known_hosts');
      writeFileSync(knownHostsFile, knownHostsLine(host), { mode: 0o600 });
      const args = administrationArguments({ ...host, adminKeyFile: heldKeyFile(keyFile), knownHostsFile, proxy: process.env.HTTPS_PROXY || null });
      const run = spawnSync('ssh', [...args, '-o', `ConnectTimeout=${SETTINGS.ssh.connect_seconds}`, 'sh -s'], { input: script, encoding: 'utf8', timeout: Number(SETTINGS.ssh.run_seconds) * 1000, maxBuffer: 16 * 1024 * 1024 });
      return { status: run.status, stdout: run.stdout ?? '', stderr: (run.stderr ?? '') + (run.error ? String(run.error.message) : '') };
    } finally { rmSync(folder, { recursive: true, force: true }); }
  };
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const lastLine = run => (run.stderr || `exit ${run.status}`).trim().split('\n').at(-1);
const whole = (value, low, high) => Number.isSafeInteger(value) && value >= low && value <= high;

/** Read one site's deploy before or after a push. `options.run` stands in for SSH, `options.wait` for the pause (tests). */
export async function readASitesDeploy(input, options = {}) {
  const now = options.now ?? (() => Date.now());
  const wait = options.wait ?? pause;
  const name = input?.name ?? input?.address ?? null;
  const mode = input?.mode ?? 'before';
  const base = { name, address: input?.address ?? null, mode, at: new Date(now()).toISOString() };
  const refused = why => ({ ...base, read: false, why });
  if (!['before', 'after'].includes(mode)) return refused('mode is "before" or "after".');
  let host, site;
  try {
    host = checkedHost({ address: input?.address, ssh_port: input?.ssh_port ?? SETTINGS.ssh.port, admin_user: input?.admin_user ?? SETTINGS.ssh.admin_user, host_key: input?.host_key });
    knownHostsLine(host);
    site = checkedSite(input?.site);
  } catch (error) { return refused(error.message); }
  const minutes = input.window_minutes ?? SETTINGS.read.window_minutes;
  if (!whole(minutes, 1, 1440)) return refused('window_minutes was refused: give a whole number of minutes from 1 to 1440.');
  const run = options.run ?? sshRunner(host, options.keyFile);
  const readOnce = after => {
    let got;
    try { got = run(readScript(site, { minutes, after })); } catch (error) { return { why: `${name} could not be read over SSH: ${error.message}` }; }
    return got.status === 0 && got.stdout.includes(`${MARK}end`) ? { read: parseRead(got.stdout, site) } : { why: `${name} could not be read over SSH: ${lastLine(got)}.` };
  };
  if (mode === 'before') {
    const { read, why } = readOnce(false);
    if (!read) return refused(why);
    const inFlight = read.changing_requests.count + read.front_door_changing.count > 0;
    return {
      ...base, read: true, window_minutes: minutes, deployed_commit: read.commit, deploy_logs: read.deploy_logs, site: read.site,
      changing_requests: read.changing_requests, front_door_changing: read.front_door_changing, in_flight: inFlight,
      ...(inFlight ? { why: `In the last ${minutes} minutes ${name} answered ${read.changing_requests.count} request(s) that change something and its front door carried ${read.front_door_changing.count} for ${site.names.join(', ')}.` } : {}),
    };
  }
  if (typeof input.commit !== 'string' || !COMMIT.test(input.commit)) return refused('commit was refused: give the full 40-character commit id that was pushed.');
  const before = input.deploy_logs_before;
  if (!Array.isArray(before) || before.some(log => typeof log !== 'string' || !LOG_NAME.test(log))) return refused('deploy_logs_before was refused: give the deploy_logs a before read answered.');
  const waitSeconds = input.wait_seconds ?? Number(SETTINGS.deploy.wait_seconds);
  if (!whole(waitSeconds, 30, 3600)) return refused('wait_seconds was refused: give a whole number of seconds from 30 to 3600.');
  const began = now();
  let read = null, findings = null, reads = 0, lastWhy = null;
  for (;;) {
    const got = readOnce(true);
    reads++;
    if (got.read) { read = got.read; findings = afterFindings(read, { commit: input.commit, before }); if (findings.length === 0) break; }
    else lastWhy = got.why;
    if (now() - began >= waitSeconds * 1000) break;
    await wait(Number(SETTINGS.deploy.poll_seconds) * 1000);
  }
  const waited = Math.round((now() - began) / 1000);
  if (!read) return { ...refused(lastWhy), waited_seconds: waited, reads };
  return {
    ...base, read: true, deployed: findings.length === 0, commit: input.commit, deployed_commit: read.commit,
    new_deploy_logs: read.deploy_logs.filter(log => !before.includes(log)), deploy_log_end: read.deploy_log_end, site: read.site,
    log_checks: read.checks, pages: read.pages, changing_requests: read.changing_requests, waited_seconds: waited, reads, findings,
  };
}

const startedAsProgram = (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]));
if (startedAsProgram) {
  try {
    const input = JSON.parse((await text(process.stdin)) || '{}');
    console.log(JSON.stringify({ result: await readASitesDeploy(input, { keyFile: process.argv[2] }) }));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
}
