// tools/start-a-computer/test/plan-an-apply.test.mjs
//
// The plan of an apply: the apply's own steps run through readsOnly, so the computer is read and never changed, and the answer says
// which files the apply would write, which units it would restart, what it would remove and which slots it would switch, with every
// changing command held back. The plan is the list the apply decides before it changes anything, the same list its receipt is made of.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { applyWhatItRuns, computerRowPlan, readsOnly } from '../do-work/start-a-computer.mjs';
import { renderWhatItRuns } from '../do-work/render-what-a-computer-runs.mjs';

const runs = {
  health_listen: '127.0.0.1:7199',
  units: [{
    unit: 'example-place.service', template: 'tools/keep-an-engine-on-a-computer/serve-computer.service', description: 'Example place', user: 'example-place',
    state: '/var/lib/example-place', builds: '/var/lib/example-place/builds', program: 'example-engine',
    settings_file: '/etc/example-place/computer.json', settings: { listen: '127.0.0.1:7199' }, writable: '/var/lib/example-place',
  }, {
    unit: 'example-other.service', template: 'tools/keep-an-engine-on-a-computer/serve-computer.service', description: 'Example other', user: 'example-other',
    state: '/var/lib/example-other', builds: '/var/lib/example-other/builds', program: 'example-engine',
    settings_file: '/etc/example-other/computer.json', settings: { listen: '127.0.0.1:7198' }, writable: '/var/lib/example-other',
  }],
  unmanaged: [],
};
const request = { machine: { address: '192.0.2.9', name: 'example' }, ssh: { known_hosts: '/dev/null' }, computer_row: { name: 'example', address: '192.0.2.9', runs } };

// A computer that answers reads from `live` and records every command it is sent.
const computer = live => {
  const sent = [];
  const run = async (_machine, command, input) => {
    sent.push(command);
    if (command.includes('sha256sum')) return String(input ?? '').split('\n').filter(path => path && live[path] !== undefined).map(path => `${createHash('sha256').update(live[path]).digest('hex')}  ${path}\n`).join('');
    if (command.startsWith('if [ -f ')) {
      const path = command.match(/if \[ -f '([^']+)' \]/)[1];
      if (live[path] === undefined) throw Object.assign(new Error('absent'), { code: 3 });
      return live[path];
    }
    // A set-up computer's firewall admits the ports set-up's settings name.
    if (command.startsWith('ufw status')) return `Status: active\n\nTo Action From\n${['22/tcp', '80/tcp', '443/tcp'].map(port => `${port}                     ALLOW       Anywhere`).join('\n')}\n`;
    return '';
  };
  return { run, sent };
};
const CHANGING = /^(sh -s|install |cp |mv |rm |systemctl (restart|enable|daemon-reload|disable)|while IFS= read -r p; do rm)/;

test('a computer that runs its row as rendered plans nothing and is sent only reads', async () => {
  const live = Object.fromEntries(renderWhatItRuns(runs).map(({ path, text }) => [path, text]));
  const { run, sent } = computer(live);
  const plan = await computerRowPlan(request, { run });
  assert.deepEqual(plan, { written: [], restarted: [], removed: [], not_run: [] });
  assert.equal(sent.filter(command => CHANGING.test(command)).length, 0);
});

test('a file that differs is planned as written and its unit as restarted, the other unit untouched, and nothing changing is sent', async () => {
  const live = Object.fromEntries(renderWhatItRuns(runs).map(({ path, text }) => [path, text]));
  live['/etc/systemd/system/example-place.service'] = 'an older unit\n';
  const { run, sent } = computer(live);
  const plan = await computerRowPlan(request, { run });
  assert.deepEqual(plan.written, ['/etc/systemd/system/example-place.service']);
  assert.deepEqual(plan.restarted, ['example-place.service']);
  assert.deepEqual(plan.removed, []);
  assert.ok(plan.not_run.some(command => command.startsWith("cp -p '/etc/systemd/system/example-place.service'")), 'the backup copy is held back');
  assert.ok(!plan.not_run.some(command => command.includes('example-other')), 'the unit whose files match is in no changing command');
  assert.equal(sent.filter(command => CHANGING.test(command)).length, 0, 'the computer was sent no changing command');
});

test('readsOnly sends the apply\'s reads and holds back every write, redirect, download and restart', async () => {
  const { run, sent } = computer({ '/etc/example': 'x\n' });
  const reads = readsOnly(run);
  for (const command of ["if [ -f '/etc/example' ]; then cat '/etc/example'; else exit 3; fi", "test -x '/usr/bin/node'", "systemctl is-active --quiet 'example.service' || exit 3", "systemctl is-failed --quiet 'example.service' || exit 3", "dpkg -s 'curl' >/dev/null 2>&1 || exit 3", "docker inspect --type container -f '{{.State.Status}}' 'old-build' >/dev/null 2>&1 || exit 3", "[ \"$(cat '/etc/cap.conf' 2>/dev/null)\" = 'x' ] || exit 3"]) await reads.run(null, command);
  for (const command of ["cat > '/etc/example'", "test -d /x && rm -rf -- '/x'", "systemctl restart 'example.service'", "if [ -f '/a' ]; then curl -fsS https://example.test; fi", "cp -p '/a' '/b'", 'sh -s -- {}', "docker rm -f 'old-build'"]) assert.equal(await reads.run(null, command), '');
  assert.equal(sent.length, 7);
  assert.equal(reads.notRun.length, 7);
});

// The gateway's change of Dec 15 2026 (wf run 1797332486): one words edit to screen.html, which example-engine.service reads, so the
// unit switches slots (b ran, a takes over, built at the row's commit), and the account's pages folder (owned whole by caddy) gets 127
// newly built files while the 125 it held from the build before go. The apply's receipt is the fixture; its plan had said 3 writes,
// no removals and a restart of example-engine-a, because it was read back from the held-back commands' shapes.
const gateway = JSON.parse(readFileSync(new URL('./fixtures/gateway-apply-1797332486.json', import.meta.url), 'utf8'));
const PAGES = '/var/lib/front-door-pages/account-8e44a2178f';
const SCREEN = '/var/lib/example-engine/door-resources/screen.html';
const COMMIT = gateway.built[0].commit;
const gatewayRuns = {
  health_listen: '127.0.0.1:7199',
  units: [{
    unit: 'caddy.service', user: 'caddy', owned_folders: [PAGES],
    files: gateway.written.filter(path => path.startsWith(`${PAGES}/`)).map(path => ({ path, text: `built ${path}\n`, then: [] })),
  }, {
    unit: 'example-engine.service', template: 'tools/keep-an-engine-on-a-computer/serve-computer.service', description: 'Example engine', user: 'example-engine',
    state: '/var/lib/example-engine', builds: '/var/lib/example-engine/builds', program: 'example-engine', writable: '/var/lib/example-engine',
    settings_file: '/etc/example-engine/computer.json', settings: { listen: '127.0.0.1:7199' }, health: { path: '/readyz', status: 200 },
    source: { repository: 'https://git.example.test/example-engine.git', commit: COMMIT, build: ['cargo', 'build', '--locked', '--release', '--bin', 'example-engine'], output: '{builds}/target/release/example-engine', environment: ['HOME={state}', 'CARGO_TARGET_DIR={builds}/target'] },
    slots: { a: { health_listen: '127.0.0.1:7199', 'settings.listen': '127.0.0.1:7199' }, b: { health_listen: '127.0.0.1:7198', 'settings.listen': '127.0.0.1:7198' } },
    files: [{ path: SCREEN, text: 'The engine couldn\u2019t confirm this action.\n' }],
  }],
  unmanaged: [],
};
const gatewayRequest = { machine: { address: '192.0.2.9', name: 'signs-in-and-passes-requests' }, ssh: { known_hosts: '/dev/null' }, computer_row: { name: 'signs-in-and-passes-requests', address: '192.0.2.9', runs: gatewayRuns } };
// The gateway as it was at 5:05 AM CST: slot b running the row's build, the old screen words, the old workspace bundle, and the
// 125 module files of the build before in the pages folder.
const gatewayBefore = () => {
  const live = Object.fromEntries(renderWhatItRuns(gatewayRuns).map(({ path, text }) => [path, text]));
  for (const path of gateway.written.filter(path => path.includes('/modules/'))) delete live[path];
  live[`${PAGES}/standalone-workspace.js`] = 'the build before\n';
  live[SCREEN] = 'The engine couldn\u2019t complete this action.\n';
  const base = computer(live);
  const run = async (machine, command, input) => {
    if (command.startsWith(`if [ -d '${PAGES}' ]; then find `)) return `${[...gateway.removed, `${PAGES}/standalone-workspace.js`].join('\n')}\n`;
    const active = command.match(/^systemctl is-active --quiet '([^']+)'/);
    if (active) { if (active[1] === 'example-engine-b.service') return ''; throw Object.assign(new Error('inactive'), { code: 3 }); }
    if (command.startsWith("readlink '/var/lib/example-engine/builds/current-b'")) return `${COMMIT}\n`;
    if (command.startsWith('systemctl show -p MemoryCurrent')) return `${1260 * 1024 ** 2}\n`;
    if (command.startsWith("awk '/^MemAvailable")) return `${4096 * 1024 ** 2}\n`;
    if (command.startsWith('sh -c ')) return `${COMMIT}\n`;
    if (/^curl .*\/readyz'/.test(command)) return '200';
    return base.run(machine, command, input);
  };
  return { run, sent: base.sent };
};
const LISTS = ['written', 'restarted', 'removed', 'switched', 'booted'];
const listsOf = answer => Object.fromEntries(LISTS.map(key => [key, answer[key] ?? []]));

test('the plan of the gateway change of Dec 15 2026 lists the 128 writes, 125 removals and slot switch its apply made, and sends nothing that changes', async () => {
  const { run, sent } = gatewayBefore();
  const plan = await computerRowPlan(gatewayRequest, { run });
  assert.equal(plan.refused, undefined, plan.refused);
  assert.equal(plan.written.length, 128);
  assert.deepEqual([...plan.written].sort(), [...gateway.written].sort());
  assert.equal(plan.removed.length, 125);
  assert.deepEqual([...plan.removed].sort(), [...gateway.removed].sort());
  assert.deepEqual(plan.switched, gateway.switched);
  assert.deepEqual(plan.restarted, gateway.restarted, 'a slot that takes over is a switch, not a restart');
  assert.deepEqual(plan.booted, gateway.booted);
  assert.deepEqual(plan.built, [{ unit: 'example-engine-a.service', from: null }]);
  assert.equal(sent.filter(command => CHANGING.test(command)).length, 0, 'the computer was sent no changing command');
});

test('the plan and the apply answer one list: the apply of the same change lists exactly what its plan did', async () => {
  const plan = await computerRowPlan(gatewayRequest, { run: gatewayBefore().run });
  const applied = await applyWhatItRuns({ ssh: gatewayRequest.ssh, address: '192.0.2.9' }, gatewayRuns, gatewayBefore().run, {}, { wait: async () => {} });
  assert.deepEqual(listsOf(applied), listsOf(plan));
  assert.deepEqual(applied.built, [{ unit: 'example-engine-a.service', from: null, commit: COMMIT }]);
});

test('readsOnly sends the binary read of a file the row renders, so a binary file that matches is not planned as written', async () => {
  const read = "if [ -f '/var/lib/front-door-pages/cli/install' ]; then base64 -w0 '/var/lib/front-door-pages/cli/install'; else exit 3; fi";
  const { run, sent } = computer({ '/var/lib/front-door-pages/cli/install': 'IyEvYmluL3NoCg==' });
  const reads = readsOnly(run);
  assert.equal(await reads.run(null, read), 'IyEvYmluL3NoCg==');
  assert.equal(await reads.run(null, read.replace('else exit 3;', "else rm -f '/x';")), '');
  assert.deepEqual(sent, [read]);
});

test('readsOnly treats a Compose override path as a literal and still withholds chained writes', async () => {
  const path = '/opt/app/example/docker-compose.override.yml';
  const read = "if [ -f '" + path + "' ]; then cat '" + path + "'; else exit 3; fi";
  const { run, sent } = computer({ [path]: 'services: {}\n' });
  const reads = readsOnly(run);
  assert.equal(await reads.run(null, read), 'services: {}\n');
  const writes = [
    read + ' && docker compose up -d',
    read.replace('else exit 3;', "else docker rm -f 'example';"),
    read.replace('/opt/app/example/docker-compose.override.yml', "/tmp/x' ]; then rm -f '/tmp/x"),
  ];
  for (const command of writes) assert.equal(await reads.run(null, command), '');
  assert.deepEqual(sent, [read]);
  assert.deepEqual(reads.notRun, writes);
});

test('a unit that names folder_mode has its state folder and folders at that mode: another mode is set up again with it, and a bad mode is refused', async () => {
  const withMode = mode => ({ ...runs, units: [{ ...runs.units[0], folder_mode: mode, folders: ['/etc/example-place/tls'] }, runs.units[1]] });
  const live = Object.fromEntries(renderWhatItRuns(runs).map(({ path, text }) => [path, text]));
  const modes = { '/var/lib/example-place': '700', '/etc/example-place/tls': '755' };
  const { run: base } = computer(live);
  const run = async (machine, command, input) => {
    const asked = command.match(/^test -d '([^']+)' && \[ "\$\(stat -c %a '[^']+'\)" = '([0-7]+)' \]/);
    if (asked) {
      if (modes[asked[1]] !== asked[2]) throw Object.assign(new Error('another mode'), { code: 3 });
      return '';
    }
    return base(machine, command, input);
  };
  const planOf = mode => computerRowPlan({ ...request, computer_row: { ...request.computer_row, runs: withMode(mode) } }, { run });
  const setUp = (await planOf('0755')).not_run.find(command => command.startsWith('sh -s -- '));
  assert.ok(setUp, 'the state folder at 0700 is set up again');
  assert.match(setUp, /"folder_mode":"0755"/, 'set-up is handed the mode');
  modes['/var/lib/example-place'] = '755';
  assert.ok(!(await planOf('0755')).not_run.some(command => command.startsWith('sh -s -- ')), 'folders at the mode need no set-up');
  assert.match((await planOf('755')).refused, /folder_mode "755": a mode is four octal digits/);
});

test('a slot plan reads available memory instead of treating a missing measurement as zero', async () => {
  const read = "awk '/^MemAvailable:/ { print $2 * 1024 }' /proc/meminfo";
  const sent = [];
  const plan = readsOnly(async (_, command) => {
    sent.push(command);
    return '536870912\n';
  });
  assert.equal(await plan.run(null, read), '536870912\n');
  await plan.run(null, read + ' > /tmp/measurement');
  assert.deepEqual(sent, [read]);
  assert.deepEqual(plan.notRun, [read + ' > /tmp/measurement']);
});
