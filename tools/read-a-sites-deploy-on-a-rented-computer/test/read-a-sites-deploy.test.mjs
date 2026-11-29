// tools/read-a-sites-deploy-on-a-rented-computer/test/read-a-sites-deploy.test.mjs
//
// Each script answered by a made-up computer (192.0.2.x) and a made-up site (example.com): a quiet site, one mid-request, the
// person's own check walk, a deploy that comes in, one that runs twice, one that never ends, and refused inputs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkedSite, logBegan, parseRead, readASitesDeploy, readScript } from '../do-work/read-a-sites-deploy.mjs';

const MARK = '@@read-a-sites-deploy ';
const COMMIT = 'a'.repeat(40), OLD = 'b'.repeat(40);
const SITE = {
  container: 'site-1', front_door_container: 'front-door', app_folder: '/opt/app/site', deploy_logs: '/var/log/cicd/site',
  names: ['example.com'], page_address: '172.17.0.1:3106', pages: ['/', '/book'], quiet_routes: ['/observe/visit'], left_out: ['utm_content=check'],
  log_checks: [{ say: 'held 9 values from the engine' }, { where: '"wake":"timer"', say: '"failed":[]' }],
};
const HOST = { name: 'example-box', address: '192.0.2.9', host_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleExampleEx', site: SITE };
const front = (method, path, referer = 'https://example.com/book') => `198.51.100.7 - - [29/Nov/2026:17:58:22 +0000] "${method} ${path} HTTP/2.0" 200 0 "${referer}" "Mozilla/5.0 (made-up)"`;

const answer = ({ commit = OLD, logs = ['2026-11-29-10.42.17.414.log'], end = ['Pipeline deployment completed'], started = '2026-11-29T10:44:13Z', status = 'running',
  requests = ['{"route":"/target/book.page","method":"GET","status":200,"ms":13}'], frontLines = [front('GET', '/book')],
  checks = ['held 9 values from the engine', '{"wake":"timer","failed":[],"ms":40}'], pages = ['/ 200', '/book 200'] } = {}) => [
  `${MARK}commit`, commit, `${MARK}logs`, ...logs, `${MARK}log-end`, ...end, `${MARK}site`, `${started} ${status}`,
  `${MARK}requests`, ...requests, `${MARK}front`, ...frontLines,
  ...checks.flatMap((line, i) => [`${MARK}check ${i}`, line]), `${MARK}pages`, ...pages, `${MARK}end`, ''].join('\n');

const computer = (...reads) => {
  const scripts = [];
  let i = 0;
  return { scripts, run: script => { scripts.push(script); const read = reads[Math.min(i++, reads.length - 1)]; return typeof read === 'string' ? { status: 0, stdout: read, stderr: '' } : read; } };
};
let clock = 0;
const options = box => ({ run: box.run, now: () => clock, wait: async ms => { clock += ms; } });

test('the read script reads each part after its own mark, quotes every value and changes nothing', () => {
  const site = checkedSite(SITE);
  const before = readScript(site, { minutes: 15 }), after = readScript(site, { minutes: 15, after: true });
  for (const part of ['commit', 'logs', 'log-end', 'site', 'requests', 'front', 'end']) assert.ok(before.includes(`${MARK}${part}`));
  assert.ok(!before.includes(`${MARK}pages`) && after.includes(`${MARK}pages`) && after.includes(`${MARK}check 1`));
  assert.ok(after.includes(`'Host: example.com'`) && after.includes(`'http://172.17.0.1:3106/book'`));
  assert.ok(!/(^|[ ;|&])(rm|git (push|pull|fetch|checkout|reset)|docker (stop|rm|restart|kill|compose|build)|systemctl)( |$)/m.test(after), 'reading changes nothing');
});

test('a value that does not fit its shape is refused before any script is made', () => {
  for (const [key, value] of [['container', "site-1'; reboot; '"], ['app_folder', '/opt/../etc'], ['names', ['Example.com']], ['pages', ['book']], ['page_address', 'x y:1']]) {
    assert.throws(() => checkedSite({ ...SITE, [key]: value }), new RegExp(`site\\.${key} was refused`));
  }
  assert.throws(() => checkedSite({ ...SITE, log_checks: [{ say: 'two\nlines' }] }), /log_checks was refused/);
});

test('a site that is quiet is not in flight; quiet routes, quiet methods and the person\'s own check walks are left out', async () => {
  const box = computer(answer({
    requests: ['{"route":"/observe/visit","method":"POST","status":204}', '{"route":"/","method":"HEAD","status":200}'],
    frontLines: [front('POST', '/observe/visit'), front('POST', '/target/book.start?utm_content=check'), front('POST', '/target/book.start', 'https://example.com/?utm_content=check')],
  }));
  const got = await readASitesDeploy({ ...HOST, mode: 'before' }, options(box));
  assert.equal(got.read, true);
  assert.equal(got.in_flight, false);
  assert.equal(got.deployed_commit, OLD);
  assert.deepEqual(got.deploy_logs, ['2026-11-29-10.42.17.414.log']);
  assert.equal(box.scripts.length, 1);
});

test('a booking in the window is in flight, and its line is handed back without the address', async () => {
  const box = computer(answer({ requests: ['{"route":"/target/book.start","method":"POST","status":200,"ms":80}'], frontLines: [front('POST', '/target/book.start?email=someone%40example.com')] }));
  const got = await readASitesDeploy({ ...HOST, mode: 'before' }, options(box));
  assert.equal(got.in_flight, true);
  assert.deepEqual(got.changing_requests.last, [{ method: 'POST', route: '/target/book.start', status: 200 }]);
  assert.deepEqual(got.front_door_changing.last, [{ method: 'POST', route: '/target/book.start', status: 200 }]);
  assert.ok(!JSON.stringify(got).includes('198.51.100.7') && !JSON.stringify(got).includes('someone'), 'no address and no email address leave the program');
  assert.match(got.why, /1 request\(s\) that change something/);
});

test('after a push it waits until the new deploy is in, then answers no findings', async () => {
  clock = 0;
  const before = ['2026-11-29-10.42.17.414.log'];
  const box = computer(
    answer({ logs: ['2026-11-29-17.00.29.912.log', ...before], end: ['Building'], checks: ['', ''] }),
    answer({ commit: COMMIT, logs: ['2026-11-29-17.00.29.912.log', ...before], started: '2026-11-29T17:02:08.2Z' }),
  );
  const got = await readASitesDeploy({ ...HOST, mode: 'after', commit: COMMIT, deploy_logs_before: before }, options(box));
  assert.equal(got.deployed, true);
  assert.deepEqual(got.findings, []);
  assert.deepEqual(got.new_deploy_logs, ['2026-11-29-17.00.29.912.log']);
  assert.equal(got.reads, 2);
  assert.equal(got.waited_seconds, 10);
});

test('two deploys for one push, a failing timer and a page that does not answer are findings', async () => {
  const before = ['2026-11-29-10.42.17.414.log'];
  const box = computer(answer({ commit: COMMIT, logs: ['2026-11-29-17.03.00.000.log', '2026-11-29-17.00.29.912.log', ...before], started: '2026-11-29T17:04:00Z',
    checks: ['held 9 values from the engine', '{"wake":"timer","failed":["welcome"]}'], pages: ['/ 200', '/book 502'] }));
  const got = await readASitesDeploy({ ...HOST, mode: 'after', commit: COMMIT, deploy_logs_before: before, wait_seconds: 30 }, options(box));
  assert.equal(got.deployed, false);
  assert.deepEqual(got.findings.map(finding => finding.kind), ['more-than-one-deploy', 'log-check-not-holding', 'page-not-200']);
});

test('a deploy that never comes in is answered with what did not hold once the wait ends', async () => {
  clock = 0;
  const before = ['2026-11-29-10.42.17.414.log'];
  const box = computer(answer({ logs: before }));
  const got = await readASitesDeploy({ ...HOST, mode: 'after', commit: COMMIT, deploy_logs_before: before, wait_seconds: 60 }, options(box));
  assert.equal(got.deployed, false);
  assert.deepEqual(got.findings.map(finding => finding.kind), ['deploy-not-finished', 'commit-not-deployed', 'site-not-restarted']);
  assert.equal(got.waited_seconds, 60);
});

test('a computer that cannot be read, and refused modes, commits and waits, are answered read: false with why', async () => {
  const silent = computer({ status: 255, stdout: '', stderr: 'ssh: connect to host 192.0.2.9 port 22: Connection refused' });
  assert.match((await readASitesDeploy({ ...HOST }, options(silent))).why, /could not be read over SSH: ssh: connect/);
  const throws = { run: () => { throw new Error('ENOENT: no such file or directory, open \'/run/held/key\''); }, now: () => clock, wait: async () => {} };
  assert.match((await readASitesDeploy({ ...HOST }, throws)).why, /could not be read over SSH: ENOENT/);
  const box = computer(answer());
  assert.match((await readASitesDeploy({ ...HOST, mode: 'push' }, options(box))).why, /mode is/);
  assert.match((await readASitesDeploy({ ...HOST, mode: 'after', commit: 'main', deploy_logs_before: [] }, options(box))).why, /commit was refused/);
  assert.match((await readASitesDeploy({ ...HOST, mode: 'after', commit: COMMIT, deploy_logs_before: ['../x'] }, options(box))).why, /deploy_logs_before was refused/);
  assert.match((await readASitesDeploy({ ...HOST, mode: 'after', commit: COMMIT, deploy_logs_before: [], wait_seconds: 5 }, options(box))).why, /wait_seconds was refused/);
  assert.match((await readASitesDeploy({ ...HOST, address: 'not an address' }, options(box))).why, /address was refused/);
  assert.equal(box.scripts.length, 0);
});

test('a deploy log\'s name says when it began, in UTC', () => {
  assert.equal(logBegan('2026-11-29-17.00.29.912.log'), Date.parse('2026-11-29T17:00:29.912Z'));
  assert.equal(logBegan('deploy.log'), null);
  assert.equal(parseRead(answer({ logs: ['deploy.log', '../x.log'] }), checkedSite(SITE)).deploy_logs.length, 1);
});
