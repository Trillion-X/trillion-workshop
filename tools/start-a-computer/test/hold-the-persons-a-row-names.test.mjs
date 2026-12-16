// tools/start-a-computer/test/hold-the-persons-a-row-names.test.mjs
//
// An engine unit that names holds_persons holds each of them: a person with no folder in the engine's persons folder is a
// difference, the apply asks the engine to hold them on its own road (POST /persons/add {"person": ID} on its agent socket, as
// its own user) and reads the folder back, a person already held is asked nothing, an engine that refuses fails the apply, a
// plan sends only the folder reads, and a row that names persons on a unit with no road to add them is refused. The machine is
// a stand-in that answers each command from the folders it holds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyWhatItRuns, computerRowPlan, personsOf, runsDifferences } from '../do-work/start-a-computer.mjs';
import { renderWhatItRuns } from '../do-work/render-what-a-computer-runs.mjs';

const machine = { address: '192.0.2.9', ssh: { known_hosts: '/dev/null' } };
const PERSONS = '/var/lib/example-place/persons', SOCKET = '/var/lib/example-place/agent.sock', SEALED = '/etc/example-place/computer-key.cred';
const OWNER = '90bc0c6e3edc5cd6e795b5bc_owner-subject', NEW = '703e4b86fb69c7e023fda200_new-subject';
const unit = (extra = {}, settings = {}) => ({
  unit: 'example-place.service', template: 'tools/keep-an-engine-on-a-computer/serve-computer-key-sealed.service', description: 'Example place', user: 'example-place',
  state: '/var/lib/example-place', builds: '/var/lib/example-place/builds', program: 'example-engine', key_sealed_file: SEALED,
  settings_file: '/etc/example-place/computer.json', settings: { listen: '127.0.0.1:7199', persons: PERSONS, agent_socket: SOCKET, secrets: { unlock: { key_descriptor: 4 } }, ...settings },
  writable: '/var/lib/example-place', ...extra,
});
const runsOf = units => ({ health_listen: '127.0.0.1:7199', units, unmanaged: [] });

// A computer that runs its row as rendered and whose engine holds the persons in `held`. `answer` is the status the engine
// gives a hold; 200 makes the person's folder. `commands` records every command in order.
const computer = (rows, held, answer = '200') => {
  const live = Object.fromEntries(renderWhatItRuns(rows).map(({ path, text }) => [path, text])), commands = [], folders = new Set(held.map(person => `${PERSONS}/${person}`));
  const gone = () => Object.assign(new Error('absent'), { code: 3 });
  const run = async (_machine, command) => {
    commands.push(command);
    if (command.startsWith('if [ -f ')) { const path = command.match(/if \[ -f '([^']+)' \]/)[1]; if (live[path] === undefined) throw gone(); return live[path]; }
    if (command.startsWith('ufw status')) return 'Status: active\n\nTo Action From\n22/tcp ALLOW Anywhere\n80/tcp ALLOW Anywhere\n443/tcp ALLOW Anywhere\n';
    const hold = command.match(/--data '\{"person":"([^"]+)"\}'/);
    if (hold) {
      if (answer !== '200') throw Object.assign(new Error(`the engine answered ${answer} to holding ${hold[1]}`), { code: 3 });
      folders.add(`${PERSONS}/${hold[1]}`);
      return '';
    }
    const folder = command.match(/^test -d '([^']+)' \|\| exit 3$/);
    if (folder?.[1].startsWith(`${PERSONS}/`) && !folders.has(folder[1])) throw gone();
    if (command.includes('curl')) return '200';
    return '';
  };
  return { run, commands, folders };
};
const holds = commands => commands.filter(command => command.includes('/persons/add'));

test('a person the row names and the engine does not hold is a difference, held on the engine road, read back, and asked once', async () => {
  const rows = runsOf([unit({ holds_persons: [OWNER, NEW] })]);
  const { run, commands, folders } = computer(rows, [OWNER]);
  const found = await runsDifferences(machine, rows, run);
  assert.deepEqual(found.map(({ path }) => path), [`${PERSONS}/${NEW}`]);
  commands.length = 0;
  const applied = await applyWhatItRuns(machine, rows, run);
  assert.deepEqual(applied.held, [`example-place.service ${NEW}`]);
  assert.deepEqual(applied.restarted, [], 'holding a person restarts nothing');
  const [hold, ...more] = holds(commands);
  assert.equal(more.length, 0, 'the person already held is asked nothing');
  assert.match(hold, /^code=\$\(runuser -u 'example-place' -- curl /, 'as the engine\'s own user');
  assert.ok(hold.includes(`--unix-socket '${SOCKET}'`) && hold.includes(`'http://engine/persons/add'`), 'on its own agent socket');
  assert.ok(hold.includes(`--data '{"person":"${NEW}"}'`), 'naming the person by id');
  assert.ok(hold.includes(`test -d '${PERSONS}/${NEW}'`), 'and the folder is read back');
  assert.ok(folders.has(`${PERSONS}/${NEW}`));
  commands.length = 0;
  assert.deepEqual(await applyWhatItRuns(machine, rows, run), { written: [], restarted: [] }, 'an apply with every person held does nothing');
  assert.equal(holds(commands).length, 0);
});

test('an engine that does not hold the person fails the apply with words naming them', async () => {
  const rows = runsOf([unit({ holds_persons: [NEW] })]);
  const { run } = computer(rows, [], '400');
  await assert.rejects(applyWhatItRuns(machine, rows, run), error => error.message.includes(NEW) && error.message.includes('400'));
});

test('a plan names the person it would hold and sends only the folder reads', async () => {
  const rows = runsOf([unit({ holds_persons: [NEW] })]);
  const { run, commands, folders } = computer(rows, []);
  const plan = await computerRowPlan({ machine: { address: machine.address, name: 'example' }, ssh: machine.ssh, computer_row: { runs: rows } }, { run });
  assert.deepEqual(plan.held, [`example-place.service ${NEW}`]);
  assert.equal(holds(commands).length, 0, 'no hold is sent');
  assert.equal(holds(plan.not_run).length, 1, 'the hold is listed as not run');
  assert.equal(folders.size, 0);
});

test('a row that names persons on a unit with no road to add them, or ids that are not plain, is refused', () => {
  assert.deepEqual(personsOf(unit()), [], 'a unit that names none holds none here');
  assert.throws(() => personsOf(unit({ holds_persons: [NEW] }, { agent_socket: undefined })), /agent socket as its own user/);
  assert.throws(() => personsOf(unit({ holds_persons: [NEW], user: undefined })), /agent socket as its own user/);
  for (const persons of [[`${NEW}; rm -rf /`], ['../escape'], [NEW, NEW], NEW, ['']]) {
    assert.throws(() => personsOf(unit({ holds_persons: persons })), /a list of person ids/, JSON.stringify(persons));
  }
});
