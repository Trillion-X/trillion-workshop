// tools/start-a-computer/do-work/start-a-computer.mjs
//
// `tool:start-a-computer` and its siblings (what-this-tool-does-and-how-to-run-it.json): make a machine into a computer that runs what its own row says.
// The machine comes from the provider description the request names in machine.provider (a file the person keeps, rented
// or one they already run over SSH); its public name from the one in name.provider. Then the computer's row
// (`record:computer`, request.computer_row) is applied: set-up-the-machine.sh prepares it over SSH, each unit with a `source`
// gets its program built from that commit on the computer itself (no release, no feed, no copied program), the files the
// row renders are written, and the units that changed restart and must answer their boot check. The answer is what was
// read back: what was written, built and restarted, the public health page's HTTP status and the provider's monthly price.
//
// A path in a request file is read relative to that file; ssh uses the person's own SSH agent and settings unless
// the request names an identity file. Credentials arrive on private pipes only: descriptor 3 holds the machine
// provider's credential (the row's vault_key), descriptor 4 the name provider's, and descriptor 5 the values the computer
// row's units name by vault name (`secret_vault_key`), as one JSON object of vault name to value. They never reach argv, a file, the
// environment or the answer.
//
// usage: start-a-computer.mjs price REQUEST_FILE | rent REQUEST_FILE | start REQUEST_FILE | apply REQUEST_FILE | differences REQUEST_FILE | plan REQUEST_FILE | status LEASE_FILE | unit LEASE_FILE REQUEST_FILE | remove LEASE_FILE
import { differences, engineBuildFile, isAsRendered, renderWhatItRuns, unitSettings, dropInName, withPrepared, withSlots, publishedFile } from './render-what-a-computer-runs.mjs';
import { addressesOfName, declaredSetsOf, dnsClient, keepHealthyRecords, keepRecordSets, recordSetsOf } from '../../move-the-public-door/do-work/portable-dns-cutover.mjs';
import { fill } from './fill-fields.mjs';
import { keyState, keyDifferences, sealTheKeys, removeThePlainKeys } from './keep-the-key-sealed.mjs';
import { surplusBuilds, surplusDifferences, dropSurplusBuilds } from './keep-recent-builds.mjs';
import { readAll, writeAll } from './files-in-one-go.mjs';
import { checkSiteReleases, GIT_ADDRESS, runHere } from './check-a-sites-release.mjs';
import { sqlReader } from '../../run-sql-in-my-database/do-work/sql-reader.mjs';
import { readerAsk } from '../../page-critic/on-this-computer/gate-page-words.mjs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, createReadStream, writeFileSync } from 'node:fs';
import { isAbsolute, dirname, relative, resolve as resolvePath } from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { zstdCompressSync, constants as zlibConstants } from 'node:zlib';
import { homedir } from 'node:os';
import { isDeepStrictEqual, promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { fileURLToPath } from 'node:url';
import {
  readProvider, providerClient, rentMachine, readMachine, releaseMachine, readPrice, pointName,
  forgetName, readLease, registerMachine, fileStore,
} from './rent-a-machine.mjs';

const SETUP = fileURLToPath(new URL('./set-up-the-machine.sh', import.meta.url));
const CAP_JOURNAL = fileURLToPath(new URL('./cap-the-journal.sh', import.meta.url));
// The Workshop this program is part of: a unit's part may read one of its files (`workshop_file`), so a setting such as a tool an
// engine's door lists is rendered from the same Workshop commit as everything else the apply renders.
const WORKSHOP_ROOT = new URL('../../../', import.meta.url);
const WORKSHOP_PART = /^tools\/(?:[A-Za-z0-9_-]+\/)+[A-Za-z0-9_-]+\.json$/;
const BUILD = readFileSync(new URL('./build-from-source.sh', import.meta.url), 'utf8');
const SETTINGS = JSON.parse(readFileSync(new URL('../read-data/settings.json', import.meta.url), 'utf8'));
const q = text => `'${String(text).replace(/'/g, `'\\''`)}'`;

const CONTAINER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
/** A systemd unit's file, as a row's `absent` names it: the unit's own folder, or the one a one-off `systemd-run` unit lives in. */
const SYSTEMD_UNIT_FILE = /^\/(?:etc\/systemd\/system|run\/systemd\/transient)\/([A-Za-z0-9@._-]+\.(?:service|timer|path|socket))$/;
/** The `then` of every row file that names `then_when_units`, for each file whose patterns match a unit in `started`. */
export function thensForStartedUnits(runs, started) {
  const matches = (pattern, unit) => new RegExp(`^${String(pattern).split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(unit);
  return (runs.units ?? []).flatMap(unit => unit.files ?? [])
    .filter(file => file.then && (file.then_when_units ?? []).some(pattern => started.some(unit => matches(pattern, unit))))
    .flatMap(file => file.then);
}

/** The container whose program reads a unit's files, when the unit names one (`ready_in_container`: the container's name, or
 * {compose_project, service} to find it by its compose labels, which outlive a recreated container): the shell words that
 * restart it (a stopped one stays stopped, as systemd's try-restart) and that pass once it answers healthy (running, for one
 * with no health check). null for a unit with none, or one outside its shape (never written into a command). The program
 * reads its config only at start, so a config the apply rewrote is read only once its container restarts (Nov 25 2026: an
 * engine in an Elestio pipeline container did not read two apply-written reader lists, uid 1101's names at 6:5x AM CST and
 * uid 1104's at 8:04 AM, until someone restarted its pipeline by hand). */
export function containerOfUnit(unit) {
  const given = unit?.ready_in_container;
  const found = typeof given === 'string' && CONTAINER.test(given) ? q(given)
    : given && typeof given === 'object' && CONTAINER.test(given.compose_project ?? '') && CONTAINER.test(given.service ?? '')
      ? `"$(docker ps -q --filter ${q(`label=com.docker.compose.project=${given.compose_project}`)} --filter ${q(`label=com.docker.compose.service=${given.service}`)} | head -1)"`
      : null;
  if (!found) return null;
  // Its own stop (docker restart waits the container's own StopTimeout, compose's stop_grace_period). A container that joined
  // its network (network_mode service:/container:) is restarted after it: it would stay in the old namespace with only its
  // loopback (tried on the computer on Nov 25 2026: the joined container kept net:[...982] while the restarted one had a new one).
  return {
    restart: `c=${found}; [ -n "$c" ] || exit 0; [ "$(docker inspect -f '{{.State.Running}}' "$c")" = true ] || exit 0; id=$(docker inspect -f '{{.Id}}' "$c"); docker restart "$c" >/dev/null; for d in $(docker ps -q --no-trunc); do if [ "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$d")" = "container:$id" ]; then docker restart "$d" >/dev/null; fi; done`,
    ready: `c=${found}; [ -n "$c" ] && case "$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$c")" in healthy|running) ;; *) exit 3 ;; esac`,
    tries: 36,
  };
}
const absolute = (path, what) => {
  if (typeof path !== 'string' || !isAbsolute(path)) throw Object.assign(new Error(`${what} must be an absolute path.`), { exit: 2 });
  return path;
};

/** A person id as an engine names one: the issuer's tag, `_`, the subject; plain characters only, so it is never shell. */
const PERSON_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
/** The persons an engine unit's row says it holds (`holds_persons`), each with the folder the engine keeps them in and the
 * command that asks the engine to hold them on its own road: POST settings.json `persons.add_path` {"person": ID} on the
 * unit's agent socket as the unit's own user, then that the folder is there. A row that names persons on a unit with no user,
 * persons folder or agent socket is refused: an engine adds a person on no other road. */
export function personsOf(unit) {
  const persons = unit?.holds_persons;
  if (persons === undefined) return [];
  const where = `${unit.unit} names holds_persons`;
  if (!Array.isArray(persons) || !persons.every(person => typeof person === 'string' && PERSON_ID.test(person)) || new Set(persons).size !== persons.length) {
    throw refused(`${where} ${JSON.stringify(persons)}: a list of person ids (issuer tag, _, subject), each once.`);
  }
  const folder = unit.settings?.persons, socket = unit.settings?.agent_socket;
  if (persons.length && !(typeof unit.user === 'string' && /^[a-z_][a-z0-9_-]{0,31}$/.test(unit.user) && typeof folder === 'string' && isAbsolute(folder) && typeof socket === 'string' && isAbsolute(socket))) {
    throw refused(`${where}, and an engine holds a person only through its agent socket as its own user: the unit names user, settings.persons and settings.agent_socket.`);
  }
  const { add_path: path, ask_seconds: seconds, held_status: status } = SETTINGS.persons;
  return persons.map(person => {
    const at = `${folder.replace(/\/+$/, '')}/${person}`;
    return { unit: unit.unit, person, folder: at, hold:
      `code=$(runuser -u ${q(unit.user)} -- curl -s -m ${Number(seconds)} -o /dev/null -w '%{http_code}' --unix-socket ${q(socket)} -X POST -H 'content-type: application/json' --data ${q(JSON.stringify({ person }))} ${q(`http://engine${path}`)}); ` +
      `[ "$code" = ${q(status)} ] && test -d ${q(at)} || { echo "the engine answered $code to holding ${person}" >&2; exit 3; }` };
  });
}

// sshd answers only so many half-open connections at once (MaxStartups) and resets the rest, so a layout with many units
// must not open every check at the same moment: at most this many commands run on a machine at a time.
const AT_ONCE = 4;
let running = 0;
const waiting = [];
const release = () => { if (waiting.length) waiting.shift()(); else running--; };
const turn = async () => { if (running < AT_ONCE) running++; else await new Promise(resolve => waiting.push(resolve)); };

/** Run one command on the machine as root; `input` is a string, a Buffer or a readable stream. Answers stdout. */
export async function onMachine(machine, command, input, spawnImpl = spawn) {
  await turn();
  try { return await sshOnce(machine, command, input, spawnImpl); } finally { release(); }
}

function sshOnce({ ssh, address }, command, input, spawnImpl) {
  const identity = ssh.identity_file ? ['-i', absolute(ssh.identity_file, 'ssh.identity_file'), '-o', 'IdentitiesOnly=yes'] : [];
  // Every command of one apply rides one SSH connection (a master kept for `ssh_reuse_seconds` after the last): a new
  // connection costs seconds, and an apply runs hundreds of commands, some while a unit it replaces is stopped.
  const reuse = ['-o', 'ControlMaster=auto', '-o', `ControlPath=${SETTINGS.ssh_reuse_path}`, '-o', `ControlPersist=${SETTINGS.ssh_reuse_seconds}`];
  const args = ['-T', ...identity, ...reuse, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=30',
    '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${absolute(ssh.known_hosts, 'ssh.known_hosts')}`, `root@${address}`, command];
  return new Promise((resolve, reject) => {
    const child = spawnImpl('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', bytes => { out += bytes; });
    child.stderr.on('data', bytes => { err += bytes; });
    child.on('error', reject);
    // A command that ends before it reads all its input (ssh that never connected, say) closes its standard input: the write's
    // EPIPE is that same failure, which `close` reports with ssh's own words, so it is not thrown on its own and the process
    // does not crash with no command named (Nov 20 2026: `differences` with no machine address died "write EPIPE").
    child.stdin.on('error', () => {});
    child.on('close', code => (code === 0 ? resolve(out) : reject(Object.assign(new Error(`On the machine, \`${command.split(' ')[0]}\` exited ${code}: ${err.trim().split('\n').slice(-3).join(' | ')}`), { code }))));
    if (input?.pipe) input.pipe(child.stdin); else child.stdin.end(input ?? '');
  });
}

async function untilSsh(machine, { wait, run, tries = 36 }) {
  for (let i = 1; ; i++) {
    try { return await run(machine, 'uname -m'); }
    catch (error) { if (i >= tries) throw new Error(`The machine at ${machine.address} never answered SSH: ${error.message}`); await wait(5000); }
  }
}

/** Compare what a computer's row says it runs (`runs`, from `request.computer_row`) with what it runs now: every file the row
 * renders, every drop-in the row does not declare, and every unmanaged user and folder the row keeps. Answers the differences, [] when the
 * computer matches. An absent file is a difference; a failed connection is an error, not an absence. */
export async function runsDifferences(machine, runs, run = onMachine, deps = {}) {
  const { rendered, live, found } = await runsState(machine, runs, run, deps);
  return [...differences(rendered, live), ...found];
}

/** A path the row both writes (a rendered file, or a credential a unit seals) and lists in `absent`, or one inside a folder or
 * unit it lists there, is refused before the computer is read: the apply would put it back each time and then take it away, or
 * keep a credential sealed that the row says is gone (a move's key, listed absent, was sealed again by every apply while its copy
 * units still named it, Nov 25 2026). */
export function namedAndAbsent(runs, rendered) {
  const absent = (runs.absent ?? []).map(path => path.replace(/\/+$/, ''));
  const named = [...rendered.map(({ path }) => path), ...runs.units.flatMap(secretsOf).map(({ secret_file }) => secret_file)];
  const both = [...new Set(named.filter(path => absent.some(gone => path === gone || path.startsWith(`${gone}/`) || path.startsWith(`${gone}.d/`))))];
  if (both.length) throw refused(`The computer row writes ${both.join(', ')} and lists it in runs.absent: take it out of one of them.`);
}

/** What a computer's `runs` renders, what the computer has at those paths, and what the computer keeps that `runs` does not
 * name. Each unit that names `prepare` is first handed to its program's own module (`withPrepared`),
 * and the answer's `runs` is that whole list, the one the apply follows. */
export async function runsState(machine, given, run = onMachine, { pages } = {}) {
  const runs = withSlots(await withPrepared(given, { pages })), units = runs.units;
  const rendered = renderWhatItRuns(runs);
  namedAndAbsent(runs, rendered);
  // The files of a folder a unit owns whole are read in one command (files-in-one-go.mjs); every other file by its own command.
  // The reads below do not depend on each other, so each loop asks all of its commands at once and onMachine's turn limit
  // (AT_ONCE) runs them side by side on the one SSH connection; answers keep the row's order. Why (Dec 8 2026): asked one after
  // another, Elestio's ~360 reads took 14 min 51 s, past the place mover's 600 s plan limit, and every move that day was
  // refused "apply-a-computer-row --plan refused: no answer within 600 s" (place_moves 6239, 6241).
  const inOwned = ownedFolders(runs);
  const live = await readAll(machine, run, rendered.filter(({ path }) => inOwned(path)));
  const each = rendered.filter(({ path }) => !inOwned(path));
  const texts = await Promise.all(each.map(({ path, binary }) => readIfPresent(machine, run, path, binary)));
  each.forEach(({ path }, at) => { live[path] = texts[at]; });
  const found = [];
  // A file the row gives a `mode` (a program git or another program runs, such as a repository's hook) is written with it, and
  // one whose mode on the computer is another is a difference the apply writes again. Every other file is 0644.
  const modesOff = new Set();
  for (const { path, mode } of rendered.filter(file => file.mode !== undefined)) {
    if (typeof mode !== 'string' || !/^0[0-7]{3}$/.test(mode)) throw refused(`${path} names mode ${JSON.stringify(mode)}: a mode is four octal digits, such as "0755".`);
    if (inOwned(path)) throw refused(`${path} is in a folder a unit owns whole, whose files are 0644; it cannot name a mode.`);
    if (live[path] === undefined) continue;
    const now = (await run(machine, `stat -c %a ${q(path)}`)).trim().padStart(4, '0');
    if (now !== mode) { modesOff.add(path); found.push({ path, reason: `mode ${now}; the computer row says ${mode}` }); }
  }
  // A drop-in the row declares is one of the unit's `drop_ins` or any file the row renders into the unit's drop-in folder (a unit's
  // `files` can place one there; Dec 4 2026, a server's placed drop-in was reported as not in the row).
  const declared = new Set(rendered.map(({ path }) => path));
  const listings = await Promise.all(units.map(unit => {
    const dir = `/etc/systemd/system/${unit.unit}.d`;
    return run(machine, `if [ -d ${q(dir)} ]; then ls -1 ${q(dir)}; fi`);
  }));
  for (const [at, unit] of units.entries()) {
    const dir = `/etc/systemd/system/${unit.unit}.d`;
    const names = listings[at].split('\n').filter(Boolean);
    found.push(...names.filter(name => !(unit.drop_ins ?? []).map(dropInName).includes(name.replace(/\.conf$/, '')) && !declared.has(`${dir}/${name}`))
      .map(name => ({ path: `${dir}/${name}`, reason: 'not in the computer row' })));
  }
  // A unit that keeps its key sealed (`key_sealed_file`) is a difference while the computer lacks the sealed file or still holds the plain one.
  const keys = await keyState(machine, units, run);
  found.push(...keyDifferences(keys));
  // A person an engine unit's row says it holds (`holds_persons`) and whose folder the engine does not keep is owed: the apply
  // asks the engine to hold them (personsOf).
  const wanted = units.flatMap(personsOf);
  const kept = await Promise.all(wanted.map(({ folder }) => run(machine, `test -d ${q(folder)} || exit 3`).then(() => true, error => { if (error.code === 3) return false; throw error; })));
  const personsOwed = wanted.filter((_, at) => !kept[at]);
  found.push(...personsOwed.map(({ unit, folder }) => ({ path: folder, reason: `the computer row says ${unit} holds this person; its engine does not` })));
  for (const item of runs.unmanaged ?? []) {
    const gone = { path: item.user ? `user ${item.user}` : item.path, reason: 'unmanaged, kept, and missing on the computer' };
    const test = item.user ? `getent passwd ${q(item.user)} >/dev/null` : `test -e ${q(item.path)}`;
    const present = await run(machine, `${test} || exit 3`).then(() => true, error => { if (error.code === 3) return false; throw error; });
    if (!present) found.push(gone);
  }
  // A file the row says is absent (a secret it once kept in the clear, say) is a difference while it is there.
  const absent = runs.absent ?? [];
  const there = await Promise.all(absent.map(path => run(machine, `test -e ${q(path)} || exit 3`).then(() => true, error => { if (error.code === 3) return false; throw error; })));
  const present = absent.filter((path, at) => there[at]);
  // A unit file the row says is absent, already gone, can still be a failed unit systemd remembers (`systemctl --failed` lists it
  // "not-found"): that is a difference too, and the apply forgets it (Dec 8 2026: a site's pages unit, failed Nov 25 and its
  // file removed since, was listed failed for 13 days because nothing ever reset it).
  const remembered = [];
  for (const path of absent.filter((_, at) => !there[at])) {
    const unit = path.match(SYSTEMD_UNIT_FILE)?.[1];
    if (unit && await run(machine, `systemctl is-failed --quiet ${q(unit)} || exit 3`).then(() => true, error => { if (error.code === 3) return false; throw error; })) remembered.push(path);
  }
  present.push(...remembered);
  // A folder a unit owns whole (`owned_folders`: a web server's pages, say) holds only the files the row renders: a file left
  // there by an earlier row (a page that left the pages folder) is a difference, and the apply removes it.
  const renderedPaths = new Set(rendered.map(({ path }) => path));
  const strays = [];
  for (const folder of new Set(units.flatMap(unit => unit.owned_folders ?? []))) {
    const listed = (await run(machine, `if [ -d ${q(folder)} ]; then find ${q(folder)} -type f; fi`)).split('\n').filter(Boolean);
    strays.push(...listed.filter(file => !renderedPaths.has(file)));
  }
  present.push(...strays);
  found.push(...present.map(path => ({ path, reason: strays.includes(path) ? 'in a folder the row owns, and not rendered by it' : remembered.includes(path) ? 'its file is gone, and systemd still lists it failed; the computer row says absent' : 'present; the computer row says absent' })));
  // A user the row says is absent (`absent_users`, a tunnel user an old setup made) is a difference while the computer has it.
  const usersPresent = [];
  for (const user of runs.absent_users ?? []) {
    if (await run(machine, `getent passwd ${q(user)} >/dev/null || exit 3`).then(() => true, error => { if (error.code === 3) return false; throw error; })) usersPresent.push(user);
  }
  found.push(...usersPresent.map(user => ({ path: `user ${user}`, reason: 'present; the computer row says absent' })));
  // A container the row says is absent (`absent_containers`: a build or a test an old session started on a computer that
  // serves, and left) is a difference while Docker still holds it, running, paused or stopped. A computer with no Docker holds
  // none. Why (Dec 1 2026): a paused cargo build a session left on a computer that serves held 1.06 GB of its 2 GB swap for
  // 5 days, and no row could say it must go.
  const containersPresent = [];
  for (const name of runs.absent_containers ?? []) {
    if (!CONTAINER.test(name)) throw refused(`runs.absent_containers names ${JSON.stringify(name)}, which is not a container name.`);
    if (await run(machine, `docker inspect --type container -f '{{.State.Status}}' ${q(name)} >/dev/null 2>&1 || exit 3`).then(() => true, error => { if (error.code === 3) return false; throw error; })) containersPresent.push(name);
  }
  found.push(...containersPresent.map(name => ({ path: `container ${name}`, reason: 'present; the computer row says absent' })));
  // The system journal is capped on every computer at the size every place keeps (settings `journal.system_max_use`), not only on
  // one this tool started: a drop-in that is missing or says another cap is a difference the apply puts back
  // (do-work/cap-the-journal.sh). Why (Dec 1 2026): an adopted computer had no cap, 2.3 GB of journal and a second copy in
  // /var/log/syslog, on a disk with 9.6 GB free.
  const capWords = journalCapWords(SETTINGS.journal.system_max_use).replace(/\n+$/, '');
  const journalUncapped = await run(machine, `[ "$(cat ${q(JOURNAL_CAP_FILE)} 2>/dev/null)" = ${q(capWords)} ] || exit 3`).then(() => false, error => { if (error.code === 3) return true; throw error; });
  if (journalUncapped) found.push({ path: JOURNAL_CAP_FILE, reason: `the system journal is not capped at ${SETTINGS.journal.system_max_use}, the size every computer keeps` });
  // A port the row's firewall admits (settings.json `machine` with the row's own over it, and every port a unit's prepare
  // opens) that the computer's firewall does not admit is a difference, and the apply runs set-up, which admits it. A
  // computer whose firewall another program keeps (firewall_allow null) is not asked.
  const firewall = { ...SETTINGS.machine, ...runs.machine }.firewall_allow;
  const portsClosed = [];
  if (Array.isArray(firewall)) {
    const status = await run(machine, 'ufw status 2>/dev/null || true');
    const admits = port => status.split('\n').some(line => line.split(/\s+/)[0] === port && /\sALLOW\s/.test(line) && !line.includes('(v6)'));
    portsClosed.push(...[...new Set(firewall)].filter(port => !admits(port)));
  }
  found.push(...portsClosed.map(port => ({ path: `firewall ${port}`, reason: 'the computer row admits it; the firewall does not' })));
  // A unit whose program is built from source (`source`) is behind when its `current` is not the commit its row names; the
  // apply builds that commit on the computer and moves `current` to it.
  // One whose `current` is that commit but whose running program is not `current`'s (a restart that failed, or a program
  // swapped by hand) is owed a restart: what runs is checked, never only what is on disk.
  const builds = [], stale = [];
  const isActive = name => run(machine, `systemctl is-active --quiet ${q(name)} || exit 3`).then(() => true, error => { if (error.code === 3) return false; throw error; });
  // A program run by an interpreter (`interpreter`: node, say) is not the process's own executable: it runs `current`'s build
  // when its process started after `current` last moved (the link's own change time). The start is now minus the process's
  // elapsed seconds (`ps -o etimes`), never /proc/<pid>'s own time: procfs sets that when the entry is first looked up, so a
  // process listed later (Nov 21 2026: the kernel's out-of-memory task dump) looked newer than a link moved after it started,
  // and two new site builds were never started.
  // The process a unit runs is that file: its executable is the file, not a replaced one ("PATH (deleted)" once replaced under it).
  const runsFile = (unit, path) => run(machine, `pid=$(systemctl show -p MainPID --value ${q(unit.unit)}); [ "$pid" != 0 ] && [ "$(readlink -f /proc/$pid/exe)" = "$(readlink -f ${q(path)})" ] || exit 3`)
    .then(() => true, error => { if (error.code === 3) return false; throw error; });
  const runsLink = async (unit, program) => unit.interpreter
    ? run(machine, `pid=$(systemctl show -p MainPID --value ${q(unit.unit)}); [ "$pid" != 0 ] && [ "$(( $(date +%s) - $(ps -o etimes= -p "$pid") ))" -ge "$(stat -c %Z ${q(`${unit.builds}/${unit.current ?? 'current'}`)})" ] || exit 3`)
      .then(() => true, error => { if (error.code === 3) return false; throw error; })
    : runsFile(unit, `${unit.builds}/${unit.current ?? 'current'}/${program}`);
  for (const unit of units.filter(row => row.source && !row.slot)) {
    const { commit, program } = sourceOf(unit);
    const from = (await run(machine, `readlink ${q(`${unit.builds}/current`)} || true`)).trim();
    if (from !== commit) { builds.push({ unit, from }); continue; }
    if (!await runsLink(unit, program)) stale.push({ unit, reason: `is not running ${unit.builds}/current, the build its row names` });
  }
  // A unit with no source that runs a program the computer downloads (its `program` is a download's `path`) is behind when its
  // running process is not that file: a file replaced under a running program is restarted, as a stale source unit is.
  const downloads = new Set(({ ...SETTINGS.machine, ...runs.machine }.downloads ?? []).map(download => download.path));
  for (const unit of units.filter(row => !row.source && !row.slot && downloads.has(row.program))) {
    if (!await runsFile(unit, unit.program)) stale.push({ unit, reason: `is not running ${unit.program}, the program its row names` });
  }
  found.push(...builds.map(({ unit, from }) => ({ path: `${unit.builds}/current`, reason: `runs ${from || 'no program'}; its row builds ${unit.source.commit}` })));
  found.push(...stale.map(({ unit, reason }) => ({ path: unit.unit, reason })));
  // A unit with slots runs one slot at a time. It is behind when no slot runs, or the slot that runs is not running the
  // commit its row builds; the apply then starts the release in the other slot and stops the one that ran (`switchSlots`).
  const switches = [];
  for (const units_ of Object.values(Object.groupBy(units.filter(row => row.slot), row => row.slot.of))) {
    const active = [];
    for (const unit of units_) if (await isActive(unit.unit)) active.push(unit);
    let reason = active.length ? null : 'no slot runs';
    for (const unit of active) {
      if (reason) break;
      if (!unit.source) continue;
      const { commit, program } = sourceOf(unit);
      const from = (await run(machine, `readlink ${q(`${unit.builds}/${unit.current}`)} || true`)).trim();
      if (from !== commit) reason = `${unit.unit} runs ${from || 'no program'}; its row builds ${commit}`;
      else if (!await runsLink(unit, program)) reason = `${unit.unit} is not running ${unit.builds}/${unit.current}, the build its row names`;
    }
    if (active.length > 1) reason ??= `${active.map(unit => unit.unit).join(' and ')} both run`;
    const group = { of: units_[0].slot.of, units: units_, active, reason };
    switches.push(group);
    if (reason) found.push({ path: group.of, reason });
  }
  // A build beyond the newest the unit keeps, that no `current` link runs, is a difference the apply removes (keep-recent-builds.mjs).
  const surplus = await surplusBuilds(machine, units, run, SETTINGS.builds.keep);
  found.push(...surplusDifferences(surplus));
  // A link of `live_links` that does not point at the one slot that runs is a difference the apply puts right.
  const linksOff = [];
  for (const { active } of switches.filter(group => group.active.length === 1)) {
    for (const [link, target] of Object.entries(active[0].live_links ?? {})) {
      const now = (await run(machine, `readlink -- ${q(link)} || true`)).trim();
      if (now !== target) {
        linksOff.push({ link, target });
        found.push({ path: link, reason: `points at ${now || 'nothing'}; the slot that runs, ${active[0].unit}, is at ${target}` });
      }
    }
  }
  return { runs, rendered, live, found, modesOff, present, strays, remembered, usersPresent, containersPresent, journalUncapped, portsClosed, builds, stale, switches, keys, surplus, linksOff, personsOwed };
}

/** A unit's `source` with its fields filled from the unit: the git `repository` address the computer fetches from (any host;
 * the address is the row's), the `commit` built, the `build` argv run in its tree, the `output` file it makes, and the
 * `environment` lines it runs with, each `{field}` in them the unit's own value or the `{commit}` built. A private repository
 * names `credential`, the vault name of an SSH key that may read it, and `host_keys`, the known_hosts lines of its host. The
 * program is the unit's own `program` in its `builds` folder. */
export function sourceOf(unit) {
  const { source } = unit, where = `${unit.unit} source`;
  if (!/^[0-9a-f]{40}$/.test(source.commit ?? '')) throw refused(`${where} needs commit, a full commit id.`);
  // A program built elsewhere (`prebuilt`: the BLAKE3 of its bytes) is placed, not built: no repository, build or toolchain on
  // the computer, so a small computer that serves never compiles (Nov 20 2026, 11:00:54-11:02:27 AM CST: an engine build on the
  // 3.8 GB always-on computer stalled its sites for 93 s).
  if (source.prebuilt !== undefined) {
    if (!/^[0-9a-f]{64}$/.test(source.prebuilt?.blake3 ?? '')) throw refused(`${where} prebuilt needs blake3, the 64 hex digits of the program's BLAKE3.`);
    if (!/^[A-Za-z0-9._-]+$/.test(unit.program ?? '') || typeof unit.builds !== 'string' || !isAbsolute(unit.builds)) throw refused(`${where} needs the unit's program and its builds folder.`);
    const current = unit.current ?? 'current';
    if (!/^current[A-Za-z0-9_-]*$/.test(current)) throw refused(`${where}: the build link a unit runs is current, or current- and a slot's name.`);
    const archive = source.archive;
    if (archive !== undefined && (!archive || typeof archive !== 'object' || Array.isArray(archive) || Object.keys(archive).sort().join() !== 'address,program' || typeof archive.address !== 'string' || !/^https:\/\/[^\s]+$/.test(archive.address) || !archive.address.includes('{commit}') ||
        typeof archive.program !== 'string' || !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(archive.program) || archive.program.split('/').includes('..'))) {
      throw refused(`${where} archive needs address, an https address of the engine archive kept for a commit ({commit} standing for it), and program, the program's relative path inside it.`);
    }
    return { user: unit.user, builds: unit.builds, commit: source.commit, program: unit.program, current, prebuilt: source.prebuilt.blake3, ...(archive && { archive }) };
  }
  if (typeof source.repository !== 'string' || !GIT_ADDRESS.test(source.repository)) throw refused(`${where} needs repository, the git address the computer fetches the commit from.`);
  if (!Array.isArray(source.build) || !source.build.length || typeof source.output !== 'string') throw refused(`${where} needs build (an argv) and output (the file the build makes).`);
  if (source.credential !== undefined && (typeof source.credential !== 'string' || !Array.isArray(source.host_keys) || !source.host_keys.length)) throw refused(`${where} credential is the vault name of an SSH key, and needs host_keys: the known_hosts lines of the repository's host.`);
  const program = unit.program, current = unit.current ?? 'current';
  if (!/^[A-Za-z0-9._-]+$/.test(program ?? '') || typeof unit.builds !== 'string' || !isAbsolute(unit.builds)) throw refused(`${where} needs the unit's program and its builds folder.`);
  if (!/^current[A-Za-z0-9_-]*$/.test(current)) throw refused(`${where}: the build link a unit runs is current, or current- and a slot's name.`);
  const filled = text => fill(text, { ...unit, commit: source.commit }, where);
  return { user: unit.user, builds: unit.builds, commit: source.commit, program, current, repository: source.repository, credential: source.credential ?? null,
    host_keys: source.host_keys ?? [], output: filled(source.output), build: source.build.map(filled), environment: (source.environment ?? []).map(filled),
    limits: buildLimits(source, where) };
}

/** What a source build may use ({ memory_max, seconds }): settings.json `build_limits` for its kind (the build argv's program
 * name), else that file's `default`, with the source's own `limits` over it. There is no memory_high: a MemoryHigh below the max
 * only slows a build that outgrows it, for ever (Nov 21 2026, 8:07-8:21 PM CST), so the cap ends it and `seconds` bounds it. */
export function buildLimits(source, where = 'source') {
  if (source.memory !== undefined) throw refused(`${where} memory was replaced by limits ({ memory_max, seconds }): a build has one memory cap, which ends it, and a time it may run.`);
  const kind = String(source.build?.[0] ?? '').split('/').pop();
  const { _what, ...kinds } = SETTINGS.build_limits;
  const limits = { ...(kinds[kind] ?? kinds.default), ...(source.limits ?? {}) };
  const unknown = Object.keys(limits).filter(key => !['memory_max', 'seconds'].includes(key));
  if (unknown.length) throw refused(`${where} limits are memory_max and seconds only, not ${unknown.join(', ')}.`);
  if (!/^[1-9][0-9]*[KMGT]?$/.test(limits.memory_max ?? '')) throw refused(`${where} limits.memory_max is a size such as 200M or 2G.`);
  if (!Number.isInteger(limits.seconds) || limits.seconds <= 0) throw refused(`${where} limits.seconds is a whole number of seconds above 0.`);
  return { memory_max: limits.memory_max, seconds: limits.seconds };
}

/** Build a unit's source commit on the computer (do-work/build-from-source.sh): the computer fetches that commit itself from
 * the row's repository address into a copy it keeps in `builds`, builds it as the unit's user and makes it `current`. A key
 * the row names (`credential`) is the value the person's vault holds under that name (`held`); it reaches the computer only
 * on the SSH channel's standard input, into an ssh-agent for that one fetch. A commit already built there is only made
 * `current`. */
export async function buildOnTheComputer(machine, unit, held = {}, run = onMachine, store = prebuiltStore()) {
  const source = sourceOf(unit);
  if (source.prebuilt) return placePrebuilt(machine, source, run, store);
  if (source.credential && (typeof held[source.credential] !== 'string' || !held[source.credential])) throw refused(`${unit.unit} fetches ${source.repository} with the key held under the vault name ${source.credential}: hand it on descriptor 5 as {"${source.credential}": value}, read from the person's vault.`);
  const { credential, ...given } = source;
  return (await run(machine, `sh -c ${q(BUILD)} sh ${q(JSON.stringify({ ...given, keyed: Boolean(credential) }))}`, credential ? `${held[credential]}\n` : '')).trim();
}

/** Where the computer running the apply keeps programs built elsewhere, each file named by the BLAKE3 of its bytes
 * (settings.json `prebuilt_store`, `~` being this computer's home). */
export const prebuiltStore = () => SETTINGS.prebuilt_store.replace(/^~(?=\/)/, homedir());

/** Where the computer running an apply keeps its commits-only copy of each repository a row's unit names: the folder `repositories`
 * beside its prebuilt store, read to see that a pinned commit is in the repository its row names. */
export const repositoryCache = () => resolvePath(dirname(prebuiltStore()), 'repositories');

/** Place a program built elsewhere: the file named by its BLAKE3 in this computer's store is checked against that name, sent on
 * the SSH channel's standard input and kept at `builds/<commit>/<program>` once its sha256 there is the sent bytes' (a cut-off
 * copy is never a build), then `current` moves to it with one rename. A commit already placed with those bytes is only made
 * `current`, and nothing is sent. */
export async function prebuiltBytes({ commit, prebuilt, archive }, store, get = fetch) {
  const file = resolvePath(store, prebuilt);
  let bytes;
  try { bytes = readFileSync(file); } catch {
    if (!archive) throw refused(`${commit} is placed from ${file}, the program built elsewhere whose BLAKE3 the row names, and this computer has no such file.`);
    bytes = await programFromKeptArchive({ commit, prebuilt, archive }, store, get);
  }
  const named = blake3Hex(bytes);
  if (named !== prebuilt) throw refused(`${file} holds bytes whose BLAKE3 is ${named}, not the row's ${prebuilt}.`);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { bytes, sha256 };
}

/** The BLAKE3 of `bytes` as the 64 hex digits a row's `prebuilt.blake3` names (the content-identity owner's hash, without its `1f:` tag). */
const blake3Hex = bytes => makeHashCodeHexFromBytes(bytes).slice(3);

/** One file of an xz tar archive (`bytes`), read by the system's tar to its standard output; null when the archive holds no such file. */
const fileInArchive = (bytes, path) => new Promise((done, fail) => {
  const tar = spawn('tar', ['-xJOf', '-', path], { stdio: ['pipe', 'pipe', 'pipe'] });
  const out = [];
  tar.stdout.on('data', chunk => out.push(chunk));
  tar.stderr.resume();
  tar.on('error', fail);
  tar.on('close', code => done(code === 0 && out.length ? Buffer.concat(out) : null));
  tar.stdin.on('error', () => {});
  tar.stdin.end(bytes);
});

/** A program the prebuilt store does not hold, taken from the engine archive kept for its commit (the unit's `source.archive`: the
 * address the archive workflow of tool:build-a-linux-engine-archive keeps it at, {commit} standing for the commit, and the program's
 * path inside it). The one file is unpacked and hashed, and kept in the store under its BLAKE3 only when that is the row's
 * `prebuilt`; no archive at the address, no program inside it, or any other BLAKE3 is refused in words and nothing is kept. The file
 * is written beside its name and renamed onto it, so a cut-off write never holds the name. Dec 9 2026 (dec8-f3): the gateway's pin of
 * a kept trillion-x archive could not be applied, because only a hand copy ever filled the store. */
export async function programFromKeptArchive({ commit, prebuilt, archive }, store, get = fetch) {
  const url = archive.address.replaceAll('{commit}', commit);
  let answer;
  try { answer = await get(url); } catch (error) { throw refused(`The engine archive kept for commit ${commit} could not be read from ${url} (${error.message}), and ${store} does not hold the program the row names (${prebuilt}). Nothing was placed.`); }
  if (answer.status === 404) throw refused(`No engine archive is kept for commit ${commit}: ${url} answered 404, and ${store} does not hold the program the row names (${prebuilt}). Keep the commit's archive with tool:build-a-linux-engine-archive first, or pin a commit that has one. Nothing was placed.`);
  if (answer.status !== 200) throw refused(`The engine archive kept for commit ${commit} at ${url} answered ${answer.status}, not 200, so the program the row names (${prebuilt}) was not read. Nothing was placed.`);
  const program = await fileInArchive(Buffer.from(await answer.arrayBuffer()), archive.program);
  if (!program) throw refused(`The engine archive kept for commit ${commit} at ${url} holds no ${archive.program}, the program the row's archive names. Nothing was placed.`);
  const named = blake3Hex(program);
  if (named !== prebuilt) throw refused(`The engine archive kept for commit ${commit} at ${url} holds a program whose BLAKE3 is ${named}, not the row's ${prebuilt}: the row names other bytes than the ones kept for that commit. Nothing was placed.`);
  mkdirSync(store, { recursive: true });
  const partial = resolvePath(store, `.${prebuilt}.${process.pid}.partial`);
  writeFileSync(partial, program, { mode: 0o755 });
  renameSync(partial, resolvePath(store, prebuilt));
  return program;
}

export async function placePrebuilt(machine, { user, builds, commit, program, current, prebuilt, archive }, run = onMachine, store = prebuiltStore()) {
  const { bytes, sha256 } = await prebuiltBytes({ commit, prebuilt, archive }, store);
  const at = `${builds}/${commit}`, path = `${at}/${program}`;
  const link = `runuser -u ${q(user)} -- sh -c 'ln -sfn "$0" "$1/$2.new" && mv -T "$1/$2.new" "$1/$2"' ${q(commit)} ${q(builds)} ${q(current)}`;
  const placed = await run(machine, `[ -x ${q(path)} ] && [ "$(sha256sum ${q(path)} | cut -c1-64)" = ${q(sha256)} ] || exit 3`).then(() => true, error => { if (error.code === 3) return false; throw error; });
  // The bytes travel compressed (zstd, about a quarter of an engine's size) when the computer can unpack them: on Nov 20 2026,
  // 3:36-3:45 PM CST, a 44 MB engine sent whole over the applying computer's phone hotspot choked the link and the apply failed.
  // They unpack at the lowest CPU priority, like a build, so the programs the computer serves keep answering meanwhile.
  const unpacks = !placed && await run(machine, 'command -v zstd >/dev/null || exit 3').then(() => true, error => { if (error.code === 3) return false; throw error; });
  const sent = unpacks ? zstdCompressSync(bytes, { params: { [zlibConstants.ZSTD_c_compressionLevel]: 19 } }) : bytes;
  if (!placed) await run(machine, `set -e; install -d -o ${q(user)} -g ${q(user)} -m 0755 ${q(at)}; nice -n 19 ${unpacks ? 'zstd -dcq' : 'cat'} > ${q(`${path}.new`)}; ` +
    `[ "$(sha256sum ${q(`${path}.new`)} | cut -c1-64)" = ${q(sha256)} ] || { rm -f ${q(`${path}.new`)}; echo 'the program arrived cut off' >&2; exit 1; }; ` +
    `chown ${q(user)}:${q(user)} ${q(`${path}.new`)}; chmod 0755 ${q(`${path}.new`)}; mv -f ${q(`${path}.new`)} ${q(path)}`, sent);
  await run(machine, link);
  return commit;
}

/** Stage immutable bytes without selecting a slot. An existing destination must already hold these exact bytes; publishing
 * uses a no-clobber hard link from a unique temporary file, so neither a competing copy nor a cut-off transfer can replace a
 * published executable. This is the preparation phase of the row owner's opt-in engine apply, never a second slot owner. */
export async function stagePrebuilt(machine, { user, builds, commit, program, prebuilt, archive }, run = onMachine, store = prebuiltStore()) {
  const { bytes, sha256 } = await prebuiltBytes({ commit, prebuilt, archive }, store);
  const at = `${builds}/${commit}`, path = `${at}/${program}`;
  const directory = folder => `[ -d ${q(folder)} ] && [ ! -L ${q(folder)} ] && [ "$(realpath -- ${q(folder)})" = ${q(folder)} ]`;
  const exact = `[ -f ${q(path)} ] && [ ! -L ${q(path)} ] && [ -x ${q(path)} ] && [ "$(realpath -- ${q(path)})" = ${q(path)} ] && [ "$(sha256sum ${q(path)} | cut -c1-64)" = ${q(sha256)} ]`;
  const inspect = `${directory(builds)} || exit 2; if [ -e ${q(at)} ] || [ -L ${q(at)} ]; then ${directory(at)} || exit 2; fi; ` +
    `if [ -e ${q(path)} ] || [ -L ${q(path)} ]; then ${exact} || exit 2; else exit 3; fi`;
  const present = await run(machine, inspect).then(() => true, error => { if (error.code === 3) return false; throw error; });
  if (present) return { commit, blake3: prebuilt, sha256, placed: false };
  const unpacks = await run(machine, 'command -v zstd >/dev/null || exit 3').then(() => true, error => { if (error.code === 3) return false; throw error; });
  const sent = unpacks ? zstdCompressSync(bytes, { params: { [zlibConstants.ZSTD_c_compressionLevel]: 19 } }) : bytes;
  await run(machine, `set -e; ${directory(builds)} || exit 2; ` +
    `if [ ! -e ${q(at)} ] && [ ! -L ${q(at)} ]; then if mkdir -- ${q(at)}; then chown ${q(user)}:${q(user)} ${q(at)}; chmod 0755 ${q(at)}; else ${directory(at)} || exit 2; fi; fi; ${directory(at)} || exit 2; ` +
    `tmp=$(mktemp ${q(`${at}/.${program}.stage.XXXXXX`)}); trap 'rm -f -- "$tmp"' EXIT; trap 'exit 1' HUP INT TERM; ` +
    `nice -n 19 ${unpacks ? 'zstd -dcq' : 'cat'} > "$tmp"; [ "$(sha256sum "$tmp" | cut -c1-64)" = ${q(sha256)} ] || { echo 'the program arrived cut off' >&2; exit 1; }; ` +
    `chown ${q(user)}:${q(user)} "$tmp"; chmod 0755 "$tmp"; ` +
    `if ! ln -T -- "$tmp" ${q(path)}; then ${exact} || exit 2; fi; ${exact} || exit 2`, sent);
  return { commit, blake3: prebuilt, sha256, placed: true };
}

/** Whether `path` is in a folder some unit of `runs` owns whole (`owned_folders`). */
const ownedFolders = runs => {
  const owned = runs.units.flatMap(unit => unit.owned_folders ?? []).map(folder => `${folder.replace(/\/$/, '')}/`);
  return path => owned.some(folder => path.startsWith(folder));
};

/** One file's text on the computer, or undefined when it is absent. A binary file is read as its base64, the form the computer row renders it in. */
async function readIfPresent(machine, run, path, binary) {
  return run(machine, `if [ -f ${q(path)} ]; then ${binary ? 'base64 -w0' : 'cat'} ${q(path)}; else exit 3; fi`).catch(error => { if (error.code === 3) return undefined; throw error; });
}

/** Whether a credential is held only in the computer's own vault (`held_on: "computer"`), never in the vault of whoever applies. */
const heldOnComputer = (credential, unit) => {
  if (credential.held_on === undefined) return false;
  if (credential.held_on !== 'computer') throw refused(`${unit} credential ${credential.name} says held_on ${JSON.stringify(credential.held_on)}: the one place a credential is held other than the vault of whoever applies is "computer", the vault of the engine on that computer.`);
  return true;
};

/** The sealed credentials a unit loads: its own (`secret_*`) and each of its `credentials` ({ vault_key, name, file, env?, held_on? });
 * each as { unit, secret_vault_key, secret_name, secret_file, on_computer }. One that says `held_on: "computer"` is read and sealed
 * on the computer from its own vault (`vaultReadOf`), never handed on descriptor 5. */
export const secretsOf = unit => [
  unit.secret_file && { unit: unit.unit, secret_vault_key: unit.secret_vault_key, secret_name: unit.secret_name, secret_file: unit.secret_file, on_computer: false },
  ...(unit.credentials ?? []).map(credential => ({ unit: unit.unit, secret_vault_key: credential.vault_key, secret_name: credential.name, secret_file: credential.file, on_computer: heldOnComputer(credential, unit.unit) })),
].filter(Boolean);

/** Whether a unit needs values from the person's vault (descriptor 5): a sealed credential held there, or the key its source is fetched with. */
const needsHeld = unit => secretsOf(unit).some(secret => !secret.on_computer) || Boolean(unit.source?.credential);

/** The shell words that print, on the computer, the value its own vault holds under a vault name: the row's `runs.vault_read`
 * ({ command, user?, answers_on? }), named once as DATA on the computer row like `engine_call`. `command` is the reader's command
 * line, its program first and one argument exactly `{name}`, where the vault name goes; `user` the account it runs as (an engine
 * answers its vault only to its own account); `answers_on` the descriptor it writes the value on (1 when absent; never 2). A reader
 * that answers on another descriptor gets a pipe there made by its own account, so the value reaches only the shell variable that
 * holds it on the computer: never argv, a file, a log or the machine that applies. A reader that fails prints nothing. */
export function vaultReadOf(vaultRead) {
  const { command, user, answers_on: answersOn = 1 } = vaultRead ?? {};
  if (!Array.isArray(command) || command.length < 2 || !command.every(part => typeof part === 'string' && part.length > 0)
    || command.filter(part => part === '{name}').length !== 1 || command[0] === '{name}'
    || (user !== undefined && !/^[a-z_][a-z0-9_-]*$/.test(user ?? '')) || !Number.isInteger(answersOn) || answersOn < 1 || answersOn === 2 || answersOn > 9) {
    throw refused('A credential held_on the computer is read from its own vault by the row\'s runs.vault_read: { command: the reader\'s command line, its program first and one argument exactly {name}; user: the account it runs as, when not root; answers_on: the descriptor it writes the value on, when not 1 }.');
  }
  return name => {
    const argv = command.map(part => q(part === '{name}' ? name : part)).join(' ');
    const read = answersOn === 1 ? argv : `sh -c ${q(`"$@" ${answersOn}>&1 >/dev/null | cat`)} sh ${argv}`;
    return user ? `runuser -u ${q(user)} -- ${read}` : read;
  };
}

/** The command that says whether a credential held on the computer must be sealed: exit 3 when its file is absent or opens to
 * another value than the computer's vault holds, exit 4 when its file is absent and the vault answers nothing, 0 when it is kept
 * (the same value, or a vault that answers nothing while a sealed file is there: the unit keeps running on what it loads). */
export const onComputerState = (readOf, secret) => `v=$(${readOf(secret.secret_vault_key)}); `
  + `if ! test -s ${q(secret.secret_file)}; then [ -n "$v" ] || exit 4; exit 3; fi; `
  + `[ -z "$v" ] || [ "$(systemd-creds decrypt --name=${q(secret.secret_name)} ${q(secret.secret_file)} -)" = "$v" ] || exit 3`;

/** The command that seals a credential held on the computer from its own vault: the value goes from the reader into a shell
 * variable and from there (printf, a shell builtin) into systemd-creds; exit 4 when the vault answers nothing. */
export const onComputerSeal = (readOf, secret) => `install -d -m 0700 ${q(dirname(secret.secret_file))} && umask 077 && { v=$(${readOf(secret.secret_vault_key)}); `
  + `[ -n "$v" ] || exit 4; printf '%s' "$v" | systemd-creds encrypt --name=${q(secret.secret_name)} - ${q(secret.secret_file)}; }`;

const notOnComputer = secret => refused(`${secret.unit} needs the value held under the vault name ${secret.secret_vault_key} in the computer's own vault (held_on computer), and its runs.vault_read answers none.`);

/** The mode a unit's row gives its state folder and `folders` (`folder_mode`, four octal digits such as "0755"), or undefined when
 *  it names none (set-up makes them 0700). */
export function folderModeOf(unit) {
  const mode = unit.folder_mode;
  if (mode === undefined) return undefined;
  if (typeof mode !== 'string' || !/^0[0-7]{3}$/.test(mode)) throw refused(`${unit.unit} names folder_mode ${JSON.stringify(mode)}: a mode is four octal digits, such as "0755".`);
  return mode;
}

/** Apply what a computer's row says it runs: set it up, seal each secret a unit names that the computer does not hold yet, write only
 * the files that differ from what the row renders, and restart what those change. A computer that already matches gets
 * nothing written, no set-up run and nothing restarted. A file that is replaced keeps its previous bytes beside it as
 * `NAME.bak-STAMP` only for the apply's own rollback: the copies go once every restarted unit passed its boot check, and when
 * the apply fails after it began writing, each is moved back over its file (`putBackTheFiles`).
 * `held` maps a unit's `secret_vault_key` to the value the person's vault holds under that name; the value
 * reaches the computer only on the SSH channel's standard input, sealed there by systemd-creds at the unit's `secret_file`. */
// The error answers (status 400 and up) the access log's unit holds since `since` (epoch seconds): each route (path only), status,
// ip_hash (the BLAKE3 identity of the client address, never the address) and time. Read over the same route as the boot check.
// A journal that cannot be read is said so, never reported as no failures.
const JOURNAL_LINES = 5000;
async function journalErrors(machine, run, accessLogUnit, since) {
  if (!accessLogUnit) return { reachable: false, reason: 'the computer row names no access_log_unit', failures: [] };
  let text;
  try { text = await run(machine, `journalctl -u ${q(accessLogUnit)} --since @${since} -o cat --no-pager | tail -n ${JOURNAL_LINES}`); }
  catch (error) { return { reachable: false, reason: error.message, failures: [] }; }
  const failures = text.split('\n').flatMap(line => {
    let entry;
    try { entry = JSON.parse(line); } catch { return []; }
    const { request = {} } = entry;
    if (!(entry.status >= 400) || !request.uri || !request.remote_ip) return [];
    return [{ route: request.uri.split('?')[0], status: entry.status, ip_hash: makeHashCodeHexFromBytes(new TextEncoder().encode(request.remote_ip)), at: new Date(entry.ts * 1000).toISOString() }];
  });
  return { reachable: true, failures };
}

// The apply-checked fact of one restarted unit: its window (from the apply's start until its check ended), the check's result and the
// error answers in that window. Told before a failed apply throws, so a failure still reports its window.
async function applyCheckedFact(machine, run, { computer, unit, build, accessLogUnit, since, check, reason }) {
  const journal = await journalErrors(machine, run, accessLogUnit, Math.floor(since / 1000));
  return {
    computer, unit, build, down_started: new Date(since).toISOString(), down_ended: new Date().toISOString(), check,
    ...(reason && { reason }), journal_reachable: journal.reachable, ...(journal.reason && { journal_reason: journal.reason }), failures: journal.failures,
  };
}

async function memoryForASlot(machine, group, target, run) {
  const { margin_bytes: margin } = SETTINGS.slot_start;
  let need = target.start_headroom_bytes;
  if (need !== undefined && !(Number.isSafeInteger(need) && need >= 0)) throw refused(`${target.unit} start_headroom_bytes is a whole number of bytes, 0 or more.`);
  if (need === undefined) {
    need = 0;
    for (const unit of group.active) {
      const current = (await run(machine, `systemctl show -p MemoryCurrent --value ${q(unit.unit)}`)).trim();
      if (!/^[0-9]+$/.test(current)) throw refused(`${target.unit} needs the memory ${unit.unit} uses (MemoryCurrent: ${current || 'nothing'}), or its row's start_headroom_bytes, before it can start beside it.`);
      need += Number(current);
    }
    const measured = target.state ? (await run(machine, `cat ${q(`${target.state}/start-peak-bytes`)} 2>/dev/null || true`)).trim() : '';
    if (/^[0-9]+$/.test(measured)) need = Math.max(need, Number(measured));
  }
  const measuredAvailable = (await run(machine, AVAILABLE_MEMORY)).trim();
  const available = measuredAvailable === '' ? NaN : Number(measuredAvailable);
  if (!Number.isSafeInteger(available)) throw refused(`${target.unit} cannot be checked: the computer's MemAvailable in /proc/meminfo is not a number.`);
  if (available >= need + margin) return;
  throw refused(`${target.unit} was not started: it needs ${need + margin} bytes of MemAvailable and the computer has ${available}. ${group.active.length ? `${group.active.map(unit => unit.unit).join(' and ')} kept serving.` : 'No slot of it serves.'}`);
}

// The one overlap handoff: do not enable or retire anything before the candidate proves it can serve.
async function overlapSlot(machine, group, target, run, { ready, notSwitched, beforeStart, beforeRetire, afterRetire, start = 'restart' }) {
  await memoryForASlot(machine, group, target, run);
  await beforeStart?.();
  const changeSlot = (unit, phase, command) => run(machine, command).catch(cause => {
    throw slotUnconfirmed(target, unit, phase, cause);
  });
  await changeSlot(target, start, `systemctl ${start} ${q(target.unit)}`);
  try { await ready(); }
  catch (error) {
    await changeSlot(target, 'stop', `systemctl stop ${q(target.unit)}`);
    error.message = `${error.message} Candidate stop succeeded; no incumbent retirement was requested for this unit.`;
    const retained = await notSwitched();
    if (retained) error.slot_not_switched = { candidate: target.unit, incumbent: group.active[0].unit, candidate_stopped: true, ...(retained === true ? {} : retained) };
    throw error;
  }
  await beforeRetire?.();
  await changeSlot(target, 'enable', `systemctl enable ${q(target.unit)} >/dev/null 2>&1`);
  for (const unit of group.units.filter(unit => unit !== target)) await changeSlot(unit, 'retire', `systemctl disable --now ${q(unit.unit)} >/dev/null 2>&1`);
  try { await afterRetire?.(); } catch (cause) { throw slotUnconfirmed(target, target, 'readback', cause); }
  return switchOf(group, target);
}

/** A slot switch as a plan and a receipt both name it: the slot that takes over and the slots that ran. */
const switchOf = (group, target) => ({ to: target.unit, from: group.active.filter(unit => unit !== target).map(unit => unit.unit) });

/** Point `link` at `target` with one rename, so a reader finds the old target or the new one and never no file. */
const pointLink = (link, target) => `ln -sfn ${q(target)} ${q(`${link}.link-new`)} && mv -Tf ${q(`${link}.link-new`)} ${q(link)}`;

/** Point each of a slot's `live_links` at that slot's own path; answers the links moved. */
async function pointLiveLinks(machine, slot, run) {
  const links = Object.entries(slot.live_links ?? {});
  for (const [link, target] of links) await run(machine, pointLink(link, target));
  return links.map(([link]) => link);
}

function slotUnconfirmed(target, unit, phase, cause) {
  return Object.assign(new Error(`The apply did not confirm ${phase} for ${unit.unit}; read back the slots before retrying.`, { cause }), {
    exit: SLOT_SWITCH_UNCONFIRMED_EXIT, slot_switch_unconfirmed: { candidate: target.unit, affected_unit: unit.unit, phase },
  });
}

// An error says whether the computer was changed before it (`machine_touched`): until set-up, everything is read, so a refusal
// there (a row two of whose units render one path differently, a value the vault did not hand) left the computer as it was.
export async function applyWhatItRuns(machine, given, run = onMachine, held = {}, deps = {}) {
  const mark = { touched: false };
  try { return await applyMarked(machine, given, run, held, deps, mark); }
  catch (error) { throw Object.assign(error, { machine_touched: mark.touched }); }
}

// A restored Compose file builds the old pins. Its rollback must verify the bytes
// that actually ran before this apply, not the new candidate's verification text.
// Capture these declared binary identities before any write; an unreadable prior
// identity cannot establish a rollback and refuses before touching the machine.
export async function engineRollbackWrites(machine, runs, writes, live, run = onMachine) {
  if (!runs.engine_build) return writes;
  const file = engineBuildFile(runs.engine_build);
  if (!writes.some(write => write.path === file.path) || live[file.path] === undefined) return writes;
  const checks = runs.engine_build.verify_in_container ?? [];
  if (!checks.length) return writes;
  const observed = [];
  for (const { argv } of checks) {
    if (!Array.isArray(argv) || argv.length !== 2 || argv[0] !== 'sha256sum' || typeof argv[1] !== 'string' || !/^\/[A-Za-z0-9._/-]+$/.test(argv[1]) || argv[1].split('/').includes('..')) throw refused('an existing engine build needs declared sha256sum binary checks to prove its rollback before changing it');
    const value = (await run(machine, `docker exec ${q(runs.engine_build.container)} 'sha256sum' ${q(argv[1])}`)).trim().split(/\s+/)[0];
    if (!/^[0-9a-f]{64}$/.test(value)) throw refused('the prior engine binary check did not return its SHA256; no changes were made');
    observed.push(value);
  }
  const rollbackThen = engineBuildFile(runs.engine_build, { verificationValues: observed }).then;
  return writes.map(write => write.path === file.path ? { ...write, rollback_then: rollbackThen } : write);
}

async function applyMarked(machine, given, run, held, deps, mark) {
  const applyStarted = Date.now();
  const { runs, rendered, live, modesOff, present, strays, remembered, usersPresent, containersPresent, journalUncapped, portsClosed, builds, stale, switches, keys, surplus, linksOff, personsOwed } = await runsState(machine, given, run, deps);
  // A sealed key the computer lacks is made, and a plain key it still holds is removed once its unit runs from the sealed one: that unit restarts.
  const keysOwed = keys.filter(({ sealed, plain }) => !sealed || plain).map(({ unit }) => unit.unit);
  const writes = await engineRollbackWrites(machine, runs, rendered.filter(file => !isAsRendered(file, live[file.path]) || modesOff.has(file.path)), live, run);
  // A file a unit reads (its settings, access file or script) changes that unit, and each unit that names it; a unit file or
  // drop-in changes its own unit. A file that names `then` is applied by those commands instead (a site file a reload reads,
  // a page nothing needs to read again), so it restarts nothing.
  const unitsOf = path => {
    // A settings file the unit's own `files` give with `then` (a server that reads its settings at a reload) is applied by those.
    const appliedByThen = unit => (unit.files ?? []).some(file => file.path === unit.settings_file && file.then);
    const readers = runs.units.filter(unit => [appliedByThen(unit) ? undefined : unit.settings_file, unit.script_file, ...(unit.files ?? []).filter(file => !file.then).map(file => file.path)].includes(path)).map(unit => unit.unit);
    return readers.length ? readers : [path.match(/\/([^/]+\.(?:service|timer|path))(?:\.d\/[^/]+)?$/)?.[1]];
  };
  const slotted = new Set(runs.units.filter(unit => unit.slot).map(unit => unit.unit));
  const absent = (path, input) => run(machine, `${path} || exit 3`, input).then(() => false, error => { if (error.code === 3) return true; throw error; });
  const nodes = [...new Set(runs.units.map(unit => unit.node_bin).filter(Boolean))];
  const nodeMissing = (await Promise.all(nodes.map(bin => absent(`test -x ${q(`${bin}/node`)}`)))).includes(true);
  // A unit's own state and builds folders are made by set-up like the folders it names: a new unit for an account the computer
  // already has (a second route run by the same user) would otherwise start with no state folder, which systemd refuses (226).
  // A unit that names `folder_mode` (another account reads through its state folder and `folders`) has them at that mode, and
  // one at any other mode is set up again; set-up gives every other one 0700.
  const foldersMissing = (await Promise.all(runs.units.flatMap(unit => {
    const mode = folderModeOf(unit);
    const at = folder => (mode ? `test -d ${q(folder)} && [ "$(stat -c %a ${q(folder)})" = ${q(Number.parseInt(mode, 8).toString(8))} ]` : `test -d ${q(folder)}`);
    return [unit.state, ...(unit.folders ?? [])].filter(Boolean).map(folder => absent(at(folder)))
      .concat(unit.builds ? [absent(`test -d ${q(unit.builds)}`)] : []);
  }))).includes(true);
  const missing = [];
  // A credential the computer does not hold is sealed from the value handed under its vault name; one it holds that differs from the
  // value now handed (the vault is the original, so a changed value is the one to run) is sealed again, and its unit restarts to load it.
  // One held only in the computer's own vault is compared and sealed there from that vault (`runs.vault_read`); a value handed under
  // its name is not used.
  const secrets = runs.units.flatMap(secretsOf);
  const readOf = secrets.some(secret => secret.on_computer) ? vaultReadOf(runs.vault_read) : null;
  for (const secret of secrets) {
    if (secret.on_computer) {
      const state = await run(machine, onComputerState(readOf, secret)).then(() => 'kept', error => { if ([3, 4].includes(error.code)) return error.code; throw error; });
      if (state === 4) throw notOnComputer(secret);
      if (state === 3) missing.push(secret);
      continue;
    }
    const handed = typeof held[secret.secret_vault_key] === 'string' && held[secret.secret_vault_key] !== '';
    if (await absent(`test -s ${q(secret.secret_file)}`)
      || (handed && await absent(`test "$(systemd-creds decrypt --name=${q(secret.secret_name)} ${q(secret.secret_file)} -)" = "$(cat)"`, held[secret.secret_vault_key]))) missing.push(secret);
  }
  for (const unit of missing.filter(secret => !secret.on_computer)) {
    if (typeof held[unit.secret_vault_key] !== 'string' || !held[unit.secret_vault_key]) {
      throw refused(`${unit.unit} needs the value held under the vault name ${unit.secret_vault_key}: hand it on descriptor 5 as {"${unit.secret_vault_key}": value}, read from the person's vault.`);
    }
  }
  // A timer or path unit the row names starts its job only while it is active: one that is not, whether it was just written
  // or stopped, is started.
  const triggersOff = [];
  for (const unit of runs.units.filter(row => /\.(timer|path)$/.test(row.unit))) if (await absent(`systemctl is-active --quiet ${q(unit.unit)}`)) triggersOff.push(unit.unit);
  // The packages and programs the set-up data names (settings.json `machine` with the row's own over it) are made by set-up too.
  const machineData = { ...SETTINGS.machine, ...runs.machine };
  // A program is in place when its path runs and, for a program the row pins by its bytes (`binary_sha256` of this computer's kind),
  // when the bytes there are the pinned ones: a row that pins a new release is set up again (set-up installs it over the old one),
  // where a path that merely runs used to keep the old program while the units started with the new release's settings.
  const downloadInPlace = ({ path, install, files = {} }) => {
    const pinned = install ? [] : Object.entries(files).filter(([, file]) => /^[0-9a-f]{64}$/.test(file?.binary_sha256 ?? ''));
    if (!pinned.length) return `test -x ${q(path)}`;
    const kinds = pinned.map(([kind, file]) => `${q(kind)}) [ "$(sha256sum ${q(path)} | cut -c1-64)" = ${q(file.binary_sha256)} ] ;;`).join(' ');
    return `test -x ${q(path)} && case "$(uname -m)" in ${kinds} *) true ;; esac`;
  };
  const programsMissing = (await Promise.all([
    ...(machineData.packages ?? []).map(name => absent(`dpkg -s ${q(name)} >/dev/null 2>&1`)),
    ...(machineData.downloads ?? []).map(download => absent(downloadInPlace(download))),
  ])).includes(true);
  // A unit with slots switches to its other slot when it is behind (`reason`), or when a file it reads changed or a credential
  // it loads is sealed anew: its running slot read them at its start, so the other slot starts with them.
  const changed = new Set([...writes.flatMap(({ path }) => unitsOf(path)), ...missing.map(unit => unit.unit)]);
  const switching = switches.filter(group => group.reason || group.units.some(unit => changed.has(unit.unit)))
    .map(group => ({ group, target: group.units.find(unit => !group.active.includes(unit)) ?? group.units.at(-1) }));
  if (!writes.length && !missing.length && !nodeMissing && !foldersMissing && !programsMissing && !triggersOff.length && !builds.length && !stale.length && !usersPresent.length && !containersPresent.length && !journalUncapped && !present.length && !portsClosed.length && !switching.length && !keysOwed.length && !surplus.length && !linksOff.length && !personsOwed.length) return { written: [], restarted: [] };
  // What this apply does, decided once here before anything changes: the receipt is this list with what the apply measured
  // (each build's commit, the boot checks), and a plan (computerRowPlan) is this list as it stands. Until Dec 15 2026 a plan
  // whose walk stopped at a boot check rebuilt its lists from the held-back commands by their shapes: it missed the pages
  // written in one archive, the strays removed in one command and the slot switch, so a plan said 3 writes and a restart
  // where the apply wrote 128 files, removed 125 and switched its slot b to slot a (wf run 1797332486, 5:05 AM CST).
  const builtUnits = [...builds.map(({ unit }) => unit.unit), ...stale.map(({ unit }) => unit.unit)];
  const units = [...new Set([...writes.flatMap(({ path }) => unitsOf(path)), ...missing.map(unit => unit.unit), ...keysOwed, ...triggersOff, ...builtUnits].filter(Boolean))]
    .filter(unit => !slotted.has(unit));
  // A slot that takes over gets its release built into its own link (`current-<slot>`) while the running slot still serves.
  const toBuild = [...builds.map(({ unit, from }) => ({ unit, from: from || null })), ...switching.filter(({ target }) => target.source).map(({ target }) => ({ unit: target, from: null }))];
  const switchedGroups = new Set(switching.map(({ group }) => group.of));
  const linksPut = linksOff.filter(({ link }) => !switchedGroups.has(runs.units.find(unit => Object.hasOwn(unit.live_links ?? {}, link))?.slot?.of));
  const listed = (key, list) => (list.length ? { [key]: list } : {});
  const intent = {
    written: writes.map(({ path }) => path), restarted: units,
    ...listed('removed', [...present, ...usersPresent.map(user => `user ${user}`), ...containersPresent.map(name => `container ${name}`)]),
    ...listed('switched', switching.map(({ group, target }) => switchOf(group, target))),
    booted: [...switching.map(({ target }) => target.unit), ...units],
    ...listed('linked', [...switching.flatMap(({ target }) => Object.keys(target.live_links ?? {})), ...linksPut.map(({ link }) => link)]),
    ...listed('sealed', missing.map(unit => unit.secret_name)),
    ...listed('built', toBuild.map(({ unit, from }) => ({ unit: unit.unit, from }))),
    ...listed('builds_removed', surplus.flatMap(({ builds: folder, commits }) => commits.map(commit => `${folder}/${commit}`))),
    ...listed('held', personsOwed.map(({ unit, person }) => `${unit} ${person}`)),
  };
  deps.decided?.(intent);
  // Set-up makes what is missing (packages, node, accounts, folders); a computer whose accounts and node all exist needs
  // none, and running it would refresh the package lists on every apply.
  // A unit that names `uid` needs its account to have that id: one with another id is as missing, so set-up runs and refuses it
  // (it never changes an account's id). Until Nov 25 2026 the uid never reached set-up, and the receiver's account was made
  // with whatever id was free (994, not the row's 1104), so the engine's socket row for 1104 admitted nobody.
  const accounts = await Promise.all(runs.units.map(unit => run(machine, Number.isInteger(unit.uid)
    ? `[ "$(id -u ${q(unit.user)} 2>/dev/null)" = ${q(String(unit.uid))} ] || exit 3`
    : `getent passwd ${q(unit.user)} >/dev/null || exit 3`).then(() => true, error => { if (error.code === 3) return false; throw error; })));
  // The set-up data is settings.json `machine` with the row's own `machine` fields over it (its packages, its firewall). Set-up
  // reads of each unit only what it makes (its account, folders and node), so only those go in its argument: a unit's files
  // and pages (a site's bundles) can be larger than one argument may be.
  // A unit that keeps its key sealed has set-up make no plain key file.
  const setUpUnits = runs.units.map(({ unit, user, uid, state, builds, key_file, key_sealed_file, folders, folder_mode, node_bin }) => ({ unit, user, uid, state, builds, key_file: key_sealed_file ? undefined : key_file, folders, folder_mode, node_bin }));
  const needsSetup = accounts.includes(false) || nodeMissing || foldersMissing || programsMissing || portsClosed.length > 0;
  mark.touched = true;
  if (needsSetup) await run(machine, `sh -s -- ${q(JSON.stringify({ units: setUpUnits }))} ${q(JSON.stringify(machineData))}`, readFileSync(SETUP));
  await sealTheKeys(machine, keys, run);
  // The builds a unit keeps no longer go before the next is built: the disk they held may be what a build needs.
  await dropSurplusBuilds(machine, surplus, run);
  // A unit behind its row's source commit is built there once set-up has made its user, builds folder and toolchain.
  const built = [];
  for (const { unit, from } of toBuild) built.push({ unit: unit.unit, from, commit: await buildOnTheComputer(machine, unit, held, run) });
  // What the row says is absent goes only now, once every build is made, so a unit it replaces stops for the least time.
  // A unit file the row says is absent is a unit the computer must not run: it is stopped and disabled, and its drop-ins go
  // with its file. A folder the row says is absent (a program an old set-up left) goes with everything in it.
  // A stray in a folder a unit owns whole goes only after the new files are written (below): a page served now may still name it.
  for (const path of present.filter(path => !strays.includes(path))) {
    const unit = path.match(SYSTEMD_UNIT_FILE)?.[1];
    // A remembered failure and a failed one-off (transient) unit have no unit file to disable: systemd forgets them (and its file).
    if (unit && (remembered.includes(path) || path.startsWith('/run/systemd/transient/'))) { await run(machine, `systemctl reset-failed ${q(unit)}`); continue; }
    if (unit) await run(machine, `systemctl disable --now ${q(unit)} && rm -rf -- ${q(`${path}.d`)}`);
    await run(machine, `rm -rf -- ${q(path)}`);
  }
  if (present.some(path => path.startsWith('/etc/systemd/system/'))) await run(machine, 'systemctl daemon-reload');
  // The ssh server reads its drop-ins at a reload: a removed one stops admitting its user then. A user the row says is absent
  // is removed with its home folder.
  if (present.some(path => path.startsWith('/etc/ssh/sshd_config.d/'))) await run(machine, 'sshd -t && systemctl reload ssh');
  for (const user of usersPresent) await run(machine, `userdel -r ${q(user)}`);
  // A container the row says is absent is removed whatever its state (a paused one too), with what it holds in memory and swap.
  for (const name of containersPresent) await run(machine, `docker rm -f ${q(name)}`);
  if (journalUncapped) await capTheJournal(machine, run);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // A file in a folder a unit owns whole (a site's page) keeps no copy beside it: the person's own folder holds every page, and a
  // copy there would be a stray the next apply removes.
  // Those files are written in one command too, first, so a site file that names a page finds it.
  const inOwned = ownedFolders(runs);
  await writeAll(machine, run, writes.filter(({ path, check }) => inOwned(path) && !check));
  // The copies kept beside replaced files (`NAME.bak-STAMP`) are this apply's rollback only, never left for a later one: once
  // every restarted unit passed its boot check they go, and if anything fails from the first write on, they are moved back over
  // their files and the units that read them restart on them (Nov 25 2026: 21 copies no row named had piled up under /etc on
  // one computer, and one inside a config folder would be read by whatever binds that folder).
  // The files this apply makes that the computer did not have, and the units it enables and starts for the first time: a failed
  // apply removes and stops them, so the computer runs what it ran before (Nov 25 2026, 11:08 AM CST: a new sign-in unit that
  // failed its check stayed enabled with its files after the rollback and restarted about 55 times until 11:23).
  const backups = [], created = [], enabled = [];
  let switched = [], booted, linked = [], checked, computer, containersRestarted = [];
  // A sealed credential is replaced like a file: the one the computer holds is copied beside it first and a new one is
  // recorded as made, so an apply that fails from here on puts the earlier seal back (or removes the new one) with the files.
  // Until Dec 4 2026 the seals were written before this rollback began, so a failing apply left the new seal behind: a login
  // unit whose vault value had changed shape refused to run on it, and the seal it had run on was already gone.
  const sealedBy = new Map(missing.map(secret => [secret.secret_file, secret.unit]));
  try {
    for (const secret of missing) {
      if (await absent(`test -e ${q(secret.secret_file)}`)) created.push(secret.secret_file);
      else {
        await run(machine, `cp -p ${q(secret.secret_file)} ${q(`${secret.secret_file}.bak-${stamp}`)}`);
        backups.push({ path: secret.secret_file, backup: `${secret.secret_file}.bak-${stamp}` });
      }
      if (secret.on_computer) { await run(machine, onComputerSeal(readOf, secret)).catch(error => { throw error.code === 4 ? notOnComputer(secret) : error; }); continue; }
      await run(machine, `install -d -m 0700 ${q(dirname(secret.secret_file))} && umask 077 && systemd-creds encrypt --name=${q(secret.secret_name)} - ${q(secret.secret_file)}`, held[secret.secret_vault_key]);
    }
    for (const { path, text, binary, check, mode = '0644' } of writes.filter(({ path, check }) => !inOwned(path) || check)) {
      if (live[path] !== undefined && !inOwned(path)) {
        await run(machine, `cp -p ${q(path)} ${q(`${path}.bak-${stamp}`)}`);
        backups.push({ path, backup: `${path}.bak-${stamp}` });
      }
      // Through a temporary file and one rename: `install /dev/stdin FILE` fails on Ubuntu 26.04's coreutils (uutils 0.10.0)
      // whenever FILE already exists. The destination follows this text as its last word.
      const write = `install -d -m 0755 ${q(dirname(path))} && t=$(mktemp ${q(`${dirname(path)}/.write.XXXXXX`)}) && ${binary ? 'base64 -d' : 'cat'} > "$t" && chmod ${mode} "$t" && chown root:root "$t" && mv -f "$t"`;
      // A file that names `check` (an argv, `{file}` the new text's path) is written beside the live one and replaces it only
      // once that command passes: a site file its own server validates, so a bad one never reaches the running program.
      if (live[path] === undefined && !inOwned(path)) created.push(path);
      if (check) await run(machine, `${write} ${q(`${path}.new`)} && ${check.map(word => q(word.replaceAll('{file}', `${path}.new`))).join(' ')} >/dev/null && mv ${q(`${path}.new`)} ${q(path)}`, text);
      else await run(machine, `${write} ${q(path)}`, text);
    }
    // The strays of the owned folders go now, in one command: the pages written above no longer name them, and a page served
    // before this apply could load one until its replacement was in place (Nov 20 2026: old workspace bundles were removed one by
    // one, before the new pages, so a page loading then could miss its own scripts).
    if (strays.length) await run(machine, 'while IFS= read -r p; do rm -f -- "$p"; done', `${strays.join('\n')}\n`);
    // A unit whose file or drop-in was there before is restarted. A new drop-in changes how a running unit starts, so it restarts
    // it too, unless the unit's own file is new as well: a new unit is enabled and started.
    // (A unit with no template is the computer's own, so it was there.)
    const unitFile = path => path.match(/^(.+)\.d\/[^/]+$/)?.[1];
    const startedBefore = path => live[path] !== undefined || !rendered.some(file => file.path === path);
    const running = new Set([...writes.filter(({ path }) => live[path] !== undefined || (unitFile(path) && startedBefore(unitFile(path)))).flatMap(({ path }) => unitsOf(path)),
      ...[...missing.map(unit => unit.unit), ...keysOwed, ...builtUnits].filter(name => live[`/etc/systemd/system/${name}`] !== undefined)]);
    if (units.length || switching.length) await run(machine, 'systemctl daemon-reload');
    // The boot check: each restarted unit must answer its own health row (`health`, `health_listen`, and the Host its request
    // names, `health.host`), else the one the computer row
    // names, else the tool default, on the machine itself, so a unit that starts and crashes, or a route that is not served, fails the apply instead of passing it.
    const bootCheck = async unit => {
      const row = runs.units.find(given => given.unit === unit) ?? {};
      // A unit that is not an HTTP server names the command that tells it is well (`check_command`, run on the computer, exit 0).
      const container = containerOfUnit(row);
      if (row.check_command) {
        await commandPasses(machine, row.check_command, { run, wait: deps.wait ?? pause, tries: 12 }, `${unit}'s check_command`);
        if (container) await commandPasses(machine, container.ready, { run, wait: deps.wait ?? pause, tries: container.tries }, `${unit}'s container`);
        return;
      }
      const health = healthOf(row.health ?? runs.health);
      const listen = row.health_listen ?? runs.health_listen;
      if (!listen) throw refused(`${unit} restarted, and neither it nor its computer's row names health_listen: the address its boot check asks.`);
      // A unit whose first start is long (a slot fetching and installing its own copy) names how long its health may take to
      // answer (`health.wait_seconds`); it is asked every 5 s.
      const tries = Math.max(1, Math.ceil((health.wait_seconds ?? 60) / 5));
      const status = await healthStatus(machine, { listen }, health.host ?? '', { ...health, where: 'machine' }, { fetchImpl: undefined, wait: deps.wait ?? pause, tries, run });
      if (status !== health.status) throw Object.assign(new Error(`${unit} answered ${status ?? 'nothing'} on ${health.path}, not ${health.status}, after its restart.`), { unit, status });
    };
    // A switch starts the other slot, and only once it answers its boot check is it the one that starts with the computer and is
    // the slot that ran stopped: that one stops taking calls and finishes those it holds (its stop_seconds). A slot that never
    // answers is stopped again, and the slot that ran keeps serving.
    // A slot boots beside the one that runs only when the computer has the memory for both (settings.json `slot_start`): the
    // unit's `start_headroom_bytes` (what a new slot takes to start), else the larger of the memory the running slots use now
    // (their MemoryCurrent) and the start peak the last switch measured (the new slot's MemoryPeak once it passed its checks, kept
    // in the unit's state folder as `start-peak-bytes`: a release can outgrow the one it replaces while it starts), and the margin
    // over it, against the computer's MemAvailable. Too little is refused before anything stops, so the slot that
    // runs keeps serving (Nov 21 2026, 9:47 PM CST: the kernel's global out-of-memory killer ended a new slot that had reached 1.32 GB
    // beside an old one holding 1.26 GB on a 4 GB computer, and every site on the box timed out).
    switched = []; booted = []; linked = []; containersRestarted = [];
    for (const { group, target } of switching) {
      const answer = await overlapSlot(machine, group, target, run, {
        ready: async () => {
          await bootCheck(target.unit);
          if (target.switch_check_command) {
            const filled = target.switch_check_command.replaceAll('{unit}', target.unit).replaceAll('{listen}', target.health_listen ?? '');
            await commandPasses(machine, filled, { run, wait: deps.wait ?? pause, tries: Math.max(1, Math.ceil((target.switch_check_seconds ?? 60) / 5)) }, `${target.unit}'s switch_check_command`);
          }
        },
        notSwitched: async () => switching.length === 1 && group.active.length === 1 && !needsSetup && !writes.length && !present.length &&
          !usersPresent.length && !containersPresent.length && !missing.length && !keysOwed.length && !builds.length,
        beforeRetire: async () => {
          // The new slot answers and the one that ran still serves: its fixed paths move to the new slot now, so no reader is
          // sent to a slot that is stopping.
          linked.push(...await pointLiveLinks(machine, target, run));
          if (!target.state) return;
          const peak = (await run(machine, `systemctl show -p MemoryPeak --value ${q(target.unit)}`).catch(() => '')).trim();
          if (/^[0-9]+$/.test(peak)) await run(machine, `printf '%s\\n' ${q(peak)} > ${q(`${target.state}/start-peak-bytes`)}`).catch(() => {});
        },
      });
      booted.push(target.unit);
      switched.push(answer);
    }
    // A link that is off while no switch moves it (a link the row names for the first time, or one changed by hand) is put back.
    for (const { link, target } of linksPut) {
      await run(machine, pointLink(link, target));
      linked.push(link);
    }
    for (const unit of units) {
      if (!running.has(unit)) enabled.push(unit);
      await run(machine, running.has(unit) ? `systemctl restart ${q(unit)}` : `systemctl enable --now ${q(unit)} >/dev/null 2>&1`);
      const container = containerOfUnit(runs.units.find(given => given.unit === unit));
      if (container) { await run(machine, container.restart); containersRestarted.push(unit); }
    }
    // A file that names commands to run once it changed (`then`: a server's reload of its site file, the meeting point's user
    // and its ssh server's reload) runs them, each once, in order, once every unit it may send to has started. A file that
    // also names `then_when_units` (unit name patterns, `*` any run of characters) runs its `then` when this apply starts a
    // unit that matches one, changed or not: a policy over what those units make (Dec 4 2026: the server's connection-limits
    // file ran only when its own text changed, so four logins made by new units stayed without a connection limit).
    const thens = [...new Map([...writes.flatMap(({ then }) => then ?? []), ...thensForStartedUnits(runs, units)]
      .map(argv => [JSON.stringify(argv), argv])).values()];
    for (const argv of thens) await run(machine, argv.map(q).join(' '));
    computer = deps.computer ?? machine.address; checked = [];
    for (const unit of units) {
      const common = { computer, unit, build: runs.units.find(given => given.unit === unit)?.commit ?? null, accessLogUnit: runs.access_log_unit, since: applyStarted };
      try { await bootCheck(unit); }
      catch (error) {
        error.apply_checked = [...checked, await applyCheckedFact(machine, run, { ...common, check: 'failed', reason: error.message })];
        throw error;
      }
      checked.push(await applyCheckedFact(machine, run, { ...common, check: 'passed' }));
      booted.push(unit);
    }
    // The persons the row says an engine holds and it does not are held now, once every engine this apply restarted answers:
    // each on the engine's own road, then its folder read back. A person the engine refuses fails the apply as a boot check does.
    for (const { hold } of personsOwed) await run(machine, hold).catch(error => { throw error.code === 3 ? refused(`${error.message}`.trim() || 'an engine did not hold a person its row names') : error; });
  } catch (error) {
    const unitsOfPut = path => (sealedBy.has(path) ? [sealedBy.get(path)] : unitsOf(path));
    error.rolled_back = await putBackTheFiles(machine, run, backups, { unitsOf: unitsOfPut, slotted, writes, created, enabled, containerOf: unit => containerOfUnit(runs.units.find(given => given.unit === unit)) });
    // The computer is as it was only when a boot check failed (every command before it answered), the rollback did all it
    // tried, and the apply changed nothing a rollback does not undo: no slot switched or link moved, nothing removed or built.
    error.put_back = Boolean(error.apply_checked) && !error.rolled_back.failed && !switched.length && !linked.length &&
      !present.length && !usersPresent.length && !containersPresent.length && !built.length && !strays.length;
    throw error;
  }
  const backupsLeft = await dropTheBackups(machine, run, backups);
  const plainKeysRemoved = await removeThePlainKeys(machine, keys, booted, run);
  // The receipt is the decided list (`intent`), every step of which ran, with what the apply measured beside it.
  return { ...intent, ...listed('built', built), ...listed('containers_restarted', containersRestarted), ...listed('plain_keys_removed', plainKeysRemoved), ...listed('apply_checked', checked), ...listed('backups_left', backupsLeft) };
}

/** Puts back the files an apply replaced, from the copies it kept beside them, once the apply failed after it began writing:
 * each copy is moved over its file (so the copy is gone too), systemd reloads when a unit file or drop-in came back, each unit
 * that reads a restored file restarts on it, with the container that reads that unit's files (`containerOf`), (a slotted
 * unit is left to its own switch, which keeps the slot that ran), and a
 * restored file's `then` commands run once more. A job unit (a oneshot that does not stay active) is put back but not run again (`not_rerun`). A file the apply made new (`created`) has no previous bytes: it is removed,
 * after each unit the apply enabled for the first time (`enabled`) and each unit whose unit file it made is stopped (and the
 * enabled ones disabled), and a unit that reads a removed file restarts without it. A sealed credential the apply replaced is put back the
 * same way (its unit is restarted on it unless it is a job unit), and one it made new is removed. What the apply removed or built is
 * not undone here. Returns the paths put back and removed, the units stopped and restarted, and each step that could not be
 * done with why (a copy that could not move back is kept, and named, for whoever looks next). */
export async function putBackTheFiles(machine, run, backups, { unitsOf, slotted, writes, created = [], enabled = [], containerOf = () => null }) {
  const restored = [], failed = [], removed = [];
  for (const { path, backup } of backups) {
    try { await run(machine, `mv -f ${q(backup)} ${q(path)}`); restored.push(path); }
    catch (error) { failed.push({ path, backup, reason: error.message }); }
  }
  const unitFileOf = path => path.match(/^\/etc\/systemd\/system\/([A-Za-z0-9@._-]+\.(?:service|timer|path|socket))$/)?.[1];
  const stopped = [...new Set([...enabled, ...created.map(unitFileOf)].filter(unit => unit && !slotted.has(unit)))];
  for (const unit of stopped) {
    try { await run(machine, enabled.includes(unit) ? `systemctl disable --now ${q(unit)} >/dev/null 2>&1` : `systemctl stop ${q(unit)}`); }
    catch (error) { failed.push({ command: `stop ${unit}`, reason: error.message }); }
  }
  if (created.length) {
    try { await run(machine, 'while IFS= read -r p; do rm -f -- "$p"; done', `${created.join('\n')}\n`); removed.push(...created); }
    catch (error) { failed.push({ command: 'remove the files the apply made', reason: error.message }); }
  }
  const restart = [...new Set([...restored, ...removed].flatMap(unitsOf).filter(unit => unit && !slotted.has(unit) && !stopped.includes(unit)))];
  // A file the apply made new and a failed apply removed runs its `then` too: what it ran (a build from the file) is run again
  // without the file, so the program is what the checkout alone makes, not what the failed apply built.
  const thens = [...new Map(writes.filter(({ path }) => restored.includes(path) || removed.includes(path)).flatMap(({ path, then, rollback_then }) => restored.includes(path) ? (rollback_then ?? then ?? []) : (then ?? [])).map(argv => [JSON.stringify(argv), argv])).values()];
  const attempt = async (command, ...input) => { try { await run(machine, command, ...input); return true; } catch (error) { failed.push({ command, reason: error.message }); return false; } };
  if ([...restored, ...removed].some(path => path.startsWith('/etc/systemd/system/'))) await attempt('systemctl daemon-reload');
  // A job unit (Type=oneshot that does not stay active) does its work when it runs, to the machine or to a database, from the
  // values held at that moment: running it again to roll back would redo that work, not undo it (Dec 2 2026, 3:33 PM CST: the
  // rollback re-ran an old login unit and set a login to act as a role with no grants). Its file is put back; it runs at the next apply.
  const notRerun = [];
  for (const unit of restart) {
    let kind = '';
    try { kind = await run(machine, `systemctl show -p Type -p RemainAfterExit ${q(unit)}`); } catch (error) { failed.push({ command: `read the kind of ${unit}`, reason: error.message }); }
    if (/^Type=oneshot$/m.test(kind) && /^RemainAfterExit=no$/m.test(kind)) { notRerun.push(unit); continue; }
    await attempt(`systemctl restart ${q(unit)}`);
    if (containerOf(unit)) await attempt(containerOf(unit).restart);
  }
  for (const argv of thens) await attempt(argv.map(q).join(' '));
  return { restored, restarted: restart.filter(unit => !notRerun.includes(unit)), ...(notRerun.length ? { not_rerun: notRerun } : {}), ...(removed.length ? { removed } : {}), ...(stopped.length ? { stopped } : {}), ...(failed.length ? { failed } : {}) };
}

/** Removes the copies an apply kept for its rollback, once its checks passed, in one command. A copy that could not be removed
 * does not fail an apply that worked: it is returned, so the answer names it. */
export async function dropTheBackups(machine, run, backups) {
  if (!backups.length) return [];
  try { await run(machine, 'while IFS= read -r p; do rm -f -- "$p"; done', `${backups.map(({ backup }) => backup).join('\n')}\n`); return []; }
  catch { return backups.map(({ backup }) => backup); }
}

const refused = message => Object.assign(new Error(message), { exit: 2 });

/** The health check a unit or computer declares (`health`; the default is SETTINGS.health): the path and the status it must
 * answer, asked `public`ly (through its host name) or on the `machine` itself (the listen address, Host set to the name). */
export function healthOf(given = {}) {
  const health = { ...SETTINGS.health, ...given };
  if (!/^\/[A-Za-z0-9._~\/-]*$/.test(health.path) || !Number.isInteger(health.status) || health.status < 100 || health.status > 599 || !['public', 'machine'].includes(health.where)
    || (health.host !== undefined && !/^[a-z0-9.-]{1,253}$/.test(health.host))) {
    throw refused('health takes a path that starts with /, a status from 100 to 599, where: public or machine, and optionally the host name its request names (host).');
  }
  return health;
}

/**
 * A command run on the computer until it exits 0, tried `tries` times; the last failure is the error. A command that exits
 * settings `check_command.stop_trying_exit` says trying again cannot pass (a door that refused the unit's rights, say), so it
 * is the error at once: the apply fails in seconds and puts back what it changed, instead of asking for another minute.
 */
async function commandPasses(machine, command, { run, wait, tries }, what) {
  for (let i = 1; ; i++) {
    try { await run(machine, command); return; }
    catch (error) {
      if (error.code === SETTINGS.check_command.stop_trying_exit) throw Object.assign(new Error(`${what} said trying again cannot pass (exit ${error.code}): ${error.message}`), { code: error.code });
      if (i >= tries) throw Object.assign(new Error(`${what} did not pass after the restart: ${error.message}`), { code: error.code });
      await wait(5000);
    }
  }
}

/** Ask the place its health check once per try: its status, or null when nothing answers. */
async function healthStatus(machine, config, host, health, { fetchImpl, wait, tries, run }) {
  let status = null;
  for (let i = 1; i <= tries; i++) {
    try {
      status = health.where === 'machine'
        ? Number((await run(machine, `curl -s -o /dev/null -w '%{http_code}' ${host ? `-H ${q(`Host: ${host}`)} ` : ''}${q(`http://${config.listen}${health.path}`)} || true`)).trim()) || null
        : (await fetchImpl(`https://${host}${health.path}`, { redirect: 'manual', signal: AbortSignal.timeout(10000) })).status;
    } catch { status = null; }
    if (status === health.status) return status;
    if (i < tries) await wait(5000);
  }
  return status;
}

/** Cap the one log a computer keeps, the system journal, at the size every place keeps (settings `journal.system_max_use`) and stop the second copy rsyslog wrote, on a new machine. */
export async function capTheJournal(machine, run = onMachine, root = '') {
  const max = SETTINGS.journal.system_max_use;
  await run(machine, `env ROOT=${q(root)} JOURNAL_FILE=${q(JOURNAL_CAP_FILE)} JOURNAL_MAX=${q(max)} JOURNAL_WORDS=${q(journalCapWords(max))} sh -s`, readFileSync(CAP_JOURNAL));
}

/** The journal cap drop-in's words for a cap: the one place they are written, read by the difference and by cap-the-journal.sh. */
export const journalCapWords = max => `[Journal]\nSystemMaxUse=${max}\nForwardToSyslog=no\n`;
// Named to sort after every package's journald drop-in (systemd's own syslog.conf), so its words are the ones that hold
// (do-work/cap-the-journal.sh says why).
const JOURNAL_CAP_FILE = '/etc/systemd/journald.conf.d/zz-journal-cap.conf';

/** The lease kept in LEASE_FILE. */
const leaseOf = leaseFile => readLease(fileStore(absolute(leaseFile, 'LEASE_FILE')));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Rent (or adopt) the request's machine, point its name and wait for SSH: the machine any other tool may then set up. */
export async function rentAMachine(request, { machineToken, nameToken, fetchImpl = fetch, wait = pause, run = onMachine } = {}) {
  const machines = readProvider(request.machine.provider), names = request.name.provider ? readProvider(request.name.provider) : null;
  const machineRequest = machines.base ? providerClient(machines, machineToken, { fetchImpl }) : null;
  const file = absolute(request.lease_file, 'lease_file'), m = request.machine;
  const publicKey = m.public_key ?? (m.public_key_file && readFileSync(absolute(m.public_key_file, 'machine.public_key_file'), 'utf8'));
  const lease = await rentMachine({ request: machineRequest, store: fileStore(file), provider: machines, name: m.name, placement: m.placement, expiresAt: m.expires_at, firstBoot: m.first_boot, publicKey, wait });
  const price = await readPrice({ request: machineRequest, provider: machines, placement: m.placement });
  const terms_url = machines.terms_url ?? null;
  // A machine nobody can reach waits for the line to be run on it; its name and set-up follow once it has registered.
  if (lease.state === 'waiting') return { machine: null, price, arch: null, lease: { provider: lease.provider, name: lease.name, serverId: null, address: null, state: lease.state }, host_name: request.name.host_name, line: lease.line, terms_url };
  if (names) await pointName({ request: providerClient(names, nameToken, { fetchImpl }), store: fileStore(file), provider: names, zone: request.name.zone, hostName: request.name.host_name });
  const machine = { ssh: request.ssh, address: lease.address };
  const arch = (await untilSsh(machine, { wait, run })).trim();
  return { machine, price, arch, lease: { provider: lease.provider, name: lease.name, serverId: lease.serverId, address: lease.address, state: lease.state }, host_name: request.name.host_name, terms_url };
}

/** Rent (or adopt) the request's machine and apply its computer row to it: set-up, the units' source builds, the files the row
 * renders and the restarts, then the row's health page (`runs.health`) asked through its public name. */
export async function startAComputer(request, { machineToken, nameToken, held = {}, fetchImpl = fetch, wait = pause, tries = 48, run = onMachine, ask = null, here = runHere } = {}) {
  if (Object.hasOwn(request, 'scope')) throw refused('engine scope is not supported by start; use the row apply owner.');
  const runs = runsOf(request);
  const sites = await checkBeforeAnyWrite(request, { held, ask, here });
  const rented = await rentAMachine(request, { machineToken, nameToken, fetchImpl, wait, run });
  if (rented.lease.state === 'waiting') return rented;
  const { machine, price, arch, lease, host_name } = rented;
  const applied = await applyWhatItRuns(machine, runs, run, held, { pages: readPages(request), wait, computer: request.machine.name });
  await capTheJournal(machine, run);
  const status = await healthStatus(machine, {}, host_name, { ...healthOf(runs.health), where: 'public' }, { fetchImpl, wait, tries, run });
  return { lease, host_name, arch, price, applied: sites.length ? { ...applied, sites_checked: sites } : applied, health_status: status };
}

/** A unit's verdict from its `systemctl show` values: an alert when it is not active, or has restarted past the budget
 * (`read-data/settings.json` `unit_restarts.budget`). NRestarts counts restarts since the unit was loaded. */
export function unitVerdict(show, budget = SETTINGS.unit_restarts.budget) {
  const nrestarts = Number(show.NRestarts);
  if (!Number.isInteger(nrestarts) || !show.Id) throw refused('systemctl show did not name the unit or its restart count.');
  const alert = show.ActiveState !== 'active' || nrestarts > budget;
  return { unit: show.Id, active: show.ActiveState, sub: show.SubState, nrestarts, budget, alert };
}

/** Read a running computer's unit over SSH (`request.unit`, the unit's name) and give its verdict. */
export async function unitStatus(leaseFile, request, { run = onMachine } = {}) {
  const lease = await leaseOf(leaseFile), machine = { ssh: request.ssh, address: lease.address };
  const { unit } = request;
  if (typeof unit !== 'string' || !/^[A-Za-z0-9@._-]+\.service$/.test(unit)) throw refused('unit reads request.unit, a service name such as example.service.');
  const show = Object.fromEntries((await run(machine, `systemctl show ${q(unit)} -p Id -p ActiveState -p SubState -p NRestarts`)).trim().split('\n').map(line => line.split('=')));
  return unitVerdict(show);
}

/** The monthly price the request's machine would cost, read before anything is rented. */
export async function priceOfAComputer(request, { machineToken, fetchImpl = fetch } = {}) {
  const row = readProvider(request.machine.provider);
  return { provider: row.id, terms_url: row.terms_url ?? null, placement: { ...row.placement, ...request.machine.placement }, price: await readPrice({ request: row.base ? providerClient(row, machineToken, { fetchImpl }) : null, provider: row, placement: request.machine.placement }) };
}

export async function computerStatus(leaseFile, { machineToken, fetchImpl = fetch } = {}) {
  const store = fileStore(absolute(leaseFile, 'LEASE_FILE')), lease = await readLease(store), row = readProvider(lease.providerFile);
  const machine = await readMachine({ request: row.base ? providerClient(row, machineToken, { fetchImpl }) : null, store, provider: row });
  const health = healthOf();
  if (health.where !== 'public') throw refused('A status reads the public health row only: the place is not asked on its machine.');
  const status = lease.hostName ? await healthStatus(machine, {}, lease.hostName, health, { fetchImpl, wait: pause, tries: 1 }) : null;
  return { name: lease.name, provider: lease.provider, lease_state: lease.state, machine, host_name: lease.hostName ?? null, health_status: status };
}

/** Forget the public name, then give the machine back (an adopted machine is only forgotten). */
export async function removeAComputer(leaseFile, { machineToken, nameToken, fetchImpl = fetch } = {}) {
  const store = fileStore(absolute(leaseFile, 'LEASE_FILE')), lease = await readLease(store), row = readProvider(lease.providerFile);
  if (lease.recordId) await forgetName({ request: providerClient(readProvider(lease.namesFile), nameToken, { fetchImpl }), store });
  const done = await releaseMachine({ request: row.base ? providerClient(row, machineToken, { fetchImpl }) : null, store, provider: row });
  return { name: done.name, provider: done.provider, state: done.state, adopted: Boolean(done.adopted) };
}

/** What the computer runs: `request.computer_row` is the computer's own row (a `record:computer`: its address, name and
 * `runs`, the units and set-up it runs), handed in with the request; this tool reads no store for it. */
export function runsOf(request) {
  const runs = request.computer_row?.runs;
  if (!runs || typeof runs !== 'object' || !Array.isArray(runs.units)) throw refused('computer_row is the computer\'s own row: its `runs` names the units the computer runs.');
  return runs;
}

/** The pages a web server answers itself, handed in as `pages_folder` (the person's own folder, resolved against the request
 * file): every file of it, as { name, bytes }; undefined when the request names none. A link in it is followed, so a folder
 * kept where its owner keeps it (a site's own repository) is handed in by a link, never copied. */
export function readPages(request) {
  if (request.pages_folder === undefined) return undefined;
  const folder = absolute(request.pages_folder, 'pages_folder');
  const walk = at => readdirSync(at).flatMap(name => {
    const path = `${at}/${name}`, kind = statSync(path);
    return kind.isDirectory() ? walk(path) : kind.isFile() ? [{ name: relative(folder, path), bytes: readFileSync(path) }] : [];
  });
  return walk(folder);
}

/** A unit may declare `pages_hosts`: the host names whose pages it was built with. Each host's link in the request's
 * pages_folder (realpath) must point into the unit's `source.commit`, so the pages and the program that serves them switch
 * together; a missing link, or one pointing elsewhere, refuses the apply before any write. A unit without the field is not checked. */
export function checkPagesFollowCommit(request) {
  for (const unit of runsOf(request).units.filter(given => given.pages_hosts !== undefined)) {
    const { unit: name, pages_hosts: hosts } = unit, commit = unit.source?.commit ?? '';
    if (!Array.isArray(hosts) || !hosts.every(host => typeof host === 'string' && /^[A-Za-z0-9.-]+$/.test(host))) throw refused(`${name} pages_hosts is a list of host names.`);
    if (!/^[0-9a-f]{40}$/.test(commit)) throw refused(`${name} pages_hosts needs source.commit, the full commit id its pages were built with.`);
    for (const host of hosts) {
      if (request.pages_folder === undefined) throw refused(`${name} pages_hosts names ${host}: the request needs pages_folder, the folder holding that host's link.`);
      const link = `${absolute(request.pages_folder, 'pages_folder')}/${host}`;
      let target;
      try { target = realpathSync(link); } catch { throw refused(`${host} has no link at ${link} in pages_folder; ${name} pages_hosts needs it to point at source.commit ${commit}. Apply refused before any write.`); }
      if (!target.includes(commit)) throw refused(`${host} pages: ${link} points at ${target}, not ${name}'s source.commit ${commit}. Apply refused before any write.`);
    }
  }
}

/** What every apply and start checks before it touches a computer: each unit's pages follow its commit (checkPagesFollowCommit),
 * and each unit that serves a site serves a release whose source passes that site's rules (check-a-sites-release.mjs). Answers
 * the facts each site check read; a refusal stops the run before any write. */
async function checkBeforeAnyWrite(request, { held, ask, here }) {
  checkPagesFollowCommit(request);
  return checkSiteReleases(runsOf(request), { held, ask, here });
}

/** The SQL a site check reads its row and rules with: this computer's SQL reader (the local_reader of tools/run-sql-in-my-database's
 * computer settings), asked only when a unit serves a site; null when none does or the computer names no reader, which refuses a
 * site unit's apply. */
function siteAsk(runs) {
  if (!runs.units.some(unit => unit.serves_site !== undefined)) return null;
  const reader = sqlReader();
  return reader ? readerAsk(reader) : null;
}

/** Apply a computer's row to the computer the request names (`machine.address`, `ssh`), already running: the same
 * apply a start does, with the values its units name by vault name (`held`). */
export const ROW_ENGINE_SCOPE_PROTOCOL = 1;
export const ROW_ENGINE_PREBUILT_PROTOCOL = 1;
const ENGINE_TEMPLATE = 'tools/keep-an-engine-on-a-computer/serve-computer.service';
const service = /^[A-Za-z0-9@._-]+\.service$/;
const exactKeys = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));

function pinnedEngineSource(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source) || typeof source.commit !== 'string' || !/^[0-9a-f]{40}$/.test(source.commit) ||
      !exactKeys(source.prebuilt, ['blake3']) || typeof source.prebuilt.blake3 !== 'string' || !/^[0-9a-f]{64}$/.test(source.prebuilt.blake3)) {
    throw refused('the engine scope needs a full commit and BLAKE3 pin for both the candidate and the retained rollback.');
  }
  return source;
}

const withReleasePins = (source, { commit, prebuilt }) => ({ ...source, commit, prebuilt });

export function readEngineScope(scope, internal = false) {
  if (!exactKeys(scope, internal ? ['kind', 'unit', 'incumbent', 'rollback'] : ['kind', 'unit', 'incumbent']) ||
      scope.kind !== 'engine-slot' || typeof scope.unit !== 'string' || !service.test(scope.unit) ||
      !exactKeys(scope.incumbent, ['unit', 'pid', 'invocation']) || typeof scope.incumbent.unit !== 'string' || !service.test(scope.incumbent.unit) ||
      !Number.isSafeInteger(scope.incumbent.pid) || scope.incumbent.pid < 1 || typeof scope.incumbent.invocation !== 'string' || !/^(?!0{32}$)[0-9a-f]{32}$/.test(scope.incumbent.invocation)) {
    throw refused('unsupported apply scope; engine-slot needs one declared unit and its incumbent unit, PID and invocation.');
  }
  if (internal) pinnedEngineSource(scope.rollback);
  return scope;
}

/** Discovery is a separate read-only request. Mutating callers always use readEngineScope. */
export function readEngineInspectionScope(scope, internal = false) {
  if (scope && Object.hasOwn(scope, 'incumbent')) return readEngineScope(scope, internal);
  if (!exactKeys(scope, internal ? ['kind', 'unit', 'rollback'] : ['kind', 'unit']) ||
      scope.kind !== 'engine-slot' || typeof scope.unit !== 'string' || !service.test(scope.unit)) {
    throw refused('engine inspection needs one declared unit; an optional incumbent must include its exact PID and invocation.');
  }
  if (internal) pinnedEngineSource(scope.rollback);
  return scope;
}

const outsideEngine = ['prepare', 'site', 'owned_folders', 'script'];
const allRunningCheck = `curl -s -m 5 http://{listen}/readyz | grep -q '\"all_running\":true'`;

function engineReadinessSeconds(unit) {
  const health = unit.health?.wait_seconds === undefined ? 60 : unit.health.wait_seconds;
  const switched = unit.switch_check_command === allRunningCheck ? (unit.switch_check_seconds === undefined ? 60 : unit.switch_check_seconds) : 0;
  // The held upgrade has one bounded readiness budget: positive integer seconds, at most five minutes in total.
  if (!Number.isSafeInteger(health) || health < 1 || health > 300 ||
      !Number.isSafeInteger(switched) || switched < 0 || (unit.switch_check_command === allRunningCheck && switched < 1) || health + switched > 300) {
    throw refused('the engine readiness budget needs positive integer seconds and may not exceed 300 seconds in total.');
  }
  return health + switched;
}

function engineMetadata(unit) {
  if (unit.files !== undefined && (!Array.isArray(unit.files) || unit.files.some(file =>
    !exactKeys(file, ['path', 'text']) || typeof file.path !== 'string' || !file.path.startsWith('/') || /[\0\r\n]/.test(file.path) || typeof file.text !== 'string'))) {
    throw refused('the engine scope can preserve only plain owned text files, without hooks or credential reads.');
  }
  // This one existing readiness contract is interpreted as JSON below; the row's shell text is never executed.
  if (unit.switch_check_command !== undefined && unit.switch_check_command !== allRunningCheck) {
    throw refused('the engine scope accepts only its fixed all_running readiness check, not a custom switch command.');
  }
  engineReadinessSeconds(unit);
}

function selectedEngine(row, scope, { inspection = false } = {}) {
  const actual = row?.runs?.units;
  const selected = Array.isArray(actual) ? actual.filter(unit => unit.unit === scope.unit) : [];
  const engine = selected[0];
  if (selected.length !== 1 || engine.template !== ENGINE_TEMPLATE || !engine.slots || Object.keys(engine.slots).length !== 2 ||
      outsideEngine.some(key => Object.hasOwn(engine, key))) {
    throw refused('the engine scope needs one two-slot engine without a program prepare, site, owned folders or script.');
  }
  engineMetadata(engine);
  const effective = withSlots({ units: [engine] }).units;
  const all = withSlots({ units: actual }).units;
  const source = pinnedEngineSource(engine.source);
  for (const slot of effective) {
    engineMetadata(slot);
    if (slot.template !== ENGINE_TEMPLATE || outsideEngine.some(key => Object.hasOwn(slot, key)) || !isDeepStrictEqual(slot.parts, engine.parts) ||
        !isDeepStrictEqual(slot.files, engine.files) || slot.switch_check_command !== engine.switch_check_command ||
        !isDeepStrictEqual(slot.source, source) || all.filter(other => other.unit === slot.unit).length !== 1 ||
        !/^127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(slot.health_listen ?? '')) throw refused('the engine scope needs unique slots with the same release pin and their own loopback readiness addresses.');
    sourceOf(slot);
  }
  if (effective[0].health_listen === effective[1].health_listen ||
      (scope.incumbent ? !effective.some(slot => slot.unit === scope.incumbent.unit) : !inspection)) {
    throw refused('the scope does not name the incumbent of two distinct engine slots.');
  }
  return { engine, effective, source };
}

const engineDoorSitePointers = { app_host: '/app_host', site_host: '/site_host', server_name: '/name', command_word: '/cli' };

/** The selected engine may read door labels from the exact file the owner row binds to the `site` setting, nowhere else. */
export function engineScopeSiteFile(row, scope, options) {
  const { engine } = selectedEngine(row, scope, options);
  if (engine.parts === undefined) return undefined;
  if (engine.parts === null || typeof engine.parts !== 'object' || Array.isArray(engine.parts)) throw refused('engine site parts must be an object.');
  const readsWorkshop = part => Boolean(part) && typeof part === 'object' && Object.hasOwn(part, 'workshop_file');
  const fromWorkshop = Object.entries(engine.parts).filter(([, part]) => readsWorkshop(part));
  for (const [at, part] of fromWorkshop) {
    if (!(exactKeys(part, ['workshop_file']) || exactKeys(part, ['workshop_file', 'pointer'])) || !WORKSHOP_PART.test(part.workshop_file) || !at.startsWith('/settings/')) {
      throw refused('engine Workshop parts may put only a JSON file under tools/ of the Workshop into the engine settings.');
    }
  }
  const doorParts = Object.entries(engine.parts).filter(([, part]) => !readsWorkshop(part));
  if (!doorParts.length) return undefined;
  const bindings = row.runs.units.filter(unit => unit.parts && Object.hasOwn(unit.parts, '/settings/site')).map(unit => unit.parts['/settings/site']);
  const file = bindings[0]?.file;
  if (bindings.length !== 1 || !exactKeys(bindings[0], ['file']) || typeof file !== 'string' ||
      !/^(?:[A-Za-z0-9_-]+\/)+[A-Za-z0-9_-]+\.json$/.test(file)) {
    throw refused('engine site parts need one relative owner file bound to the entire site setting.');
  }
  for (const [at, part] of doorParts) {
    const field = /^\/settings\/doors\/(?:0|[1-9][0-9]*)\/(app_host|site_host|server_name|command_word)$/.exec(at)?.[1];
    if (!field || !exactKeys(part, ['file', 'pointer']) || part.file !== file || part.pointer !== engineDoorSitePointers[field]) {
      throw refused('engine site parts may fill only the declared door fields from their owner site setting.');
    }
  }
  return file;
}

/** The fact that this is an engine release, not a partial whole-row reconcile, is proved by comparing the complete rows. */
export function engineScopeForEdit(before, after, asked) {
  const scope = readEngineScope(asked);
  const old = selectedEngine(before, scope), next = selectedEngine(after, scope);
  engineScopeSiteFile(after, scope);
  const expected = structuredClone(before);
  expected.runs.units.find(unit => unit.unit === scope.unit).source = withReleasePins(old.source, next.source);
  if (!isDeepStrictEqual(expected, after) || old.source.commit === next.source.commit || old.source.prebuilt.blake3 === next.source.prebuilt.blake3) {
    throw refused('an engine-slot apply changes just the selected unit’s source pin, not another field or the last whole-render pin.');
  }
  return { ...scope, rollback: old.source };
}

// A row can set persistent resource properties from a declared file action. Recognize
// only the exact guarded command, never execute it. Bind the producer and its outputs
// to the same hash batch as the service files, and check the effective properties too.
const slotControls = Symbol('declared slot controls');
function bindSlotControls(row, units, rendered) {
  const producers = new Map();
  for (const slot of units) {
    const prefix = `systemctl cat ${slot.unit} >/dev/null 2>&1 && systemctl set-property ${slot.unit} `;
    for (const owner of row.runs.units) for (const file of owner.files ?? []) {
      if (typeof file.text !== 'string' || !file.text.includes(prefix) ||
          !isDeepStrictEqual(file.then, [['sh', file.path]])) continue;
      if (!/^\/[A-Za-z0-9_./-]+$/.test(file.path) || file.path.split('/').includes('..')) throw refused('invalid resource control file path.');
      for (const line of file.text.split('\n')) {
        if (!line.startsWith(prefix)) continue;
        const found = /^MemoryHigh=(infinity|[1-9]\d*[KMGT]?) MemoryMax=(infinity|[1-9]\d*[KMGT]?)$/.exec(line.slice(prefix.length));
        if (!found || slot[slotControls]) throw refused(`${slot.unit} needs one unambiguous resource control declaration.`);
        if (producers.has(file.path) && producers.get(file.path) !== file) throw refused('conflicting resource control producers.');
        if (!producers.has(file.path)) {
          rendered.push({ path: file.path, text: file.text });
          producers.set(file.path, file);
        }
        slot[slotControls] = ['MemoryHigh', 'MemoryMax'].map((name, index) => {
          const raw = found[index + 1];
          const [, digits, suffix] = /^([1-9]\d*)([KMGT]?)$/.exec(raw) ?? [];
          const power = { '': 0n, K: 1n, M: 2n, G: 3n, T: 4n };
          const value = digits ? String(BigInt(digits) * 1024n ** power[suffix]) : raw;
          const path = `/etc/systemd/system.control/${slot.unit}.d/50-${name}.conf`;
          const text = `# This is a drop-in unit file extension, created via "systemctl set-property"\n# or an equivalent operation. Do not edit.\n[Service]\n${name}=${value}\n`;
          rendered.push({ path, text });
          return { path, name, value };
        });
      }
    }
  }
}

function checkedEngineRequest(request) {
  const allowed = new Set(['machine', 'ssh', 'computer_row', 'scope', 'prebuilt_preparation']);
  if (Object.keys(request).some(key => !allowed.has(key))) throw refused('the engine scope does not accept page, name or other apply arguments.');
  const scope = readEngineScope(request.scope, true);
  const next = selectedEngine(request.computer_row, scope);
  if (next.engine.parts !== undefined) throw refused('the selected engine’s site parts were not hydrated by its request reader.');
  if (!isDeepStrictEqual(withReleasePins(scope.rollback, next.source), next.source)) {
    throw refused('the engine scope cannot change source metadata other than the commit and prebuilt byte pin.');
  }
  if (scope.rollback.commit === next.source.commit || scope.rollback.prebuilt.blake3 === next.source.prebuilt.blake3 ||
      request.machine?.address !== request.computer_row.address) throw refused('the engine scope needs distinct pins and its owner row’s machine address.');
  const incumbent = next.effective.find(unit => unit.unit === scope.incumbent.unit), candidate = next.effective.find(unit => unit !== incumbent);
  const units = [incumbent, candidate];
  if (Object.hasOwn(request, 'prebuilt_preparation')) {
    const preparation = request.prebuilt_preparation;
    const pin = value => exactKeys(value, ['commit', 'blake3']) && /^[0-9a-f]{40}$/.test(value.commit ?? '') && /^[0-9a-f]{64}$/.test(value.blake3 ?? '');
    const proof = value => exactKeys(value, ['unit', 'pid', 'invocation', 'commit', 'blake3']) && typeof value.unit === 'string' &&
      Number.isSafeInteger(value.pid) && value.pid >= 0 && typeof value.invocation === 'string' && pin({ commit: value.commit, blake3: value.blake3 });
    if (!exactKeys(preparation, ['protocol', 'incumbent', 'candidate', 'previous_selection']) || preparation.protocol !== ROW_ENGINE_PREBUILT_PROTOCOL ||
        !proof(preparation.incumbent) || !proof(preparation.candidate) || !(preparation.previous_selection === null || pin(preparation.previous_selection)) ||
        preparation.incumbent.unit !== incumbent.unit || preparation.incumbent.pid !== scope.incumbent.pid || preparation.incumbent.invocation !== scope.incumbent.invocation ||
        preparation.incumbent.commit !== scope.rollback.commit || preparation.incumbent.blake3 !== scope.rollback.prebuilt.blake3 ||
        preparation.candidate.unit !== candidate.unit || preparation.candidate.pid !== 0 || preparation.candidate.commit !== next.source.commit || preparation.candidate.blake3 !== next.source.prebuilt.blake3) {
      throw refused('the engine preparation must identify this exact incumbent, candidate, byte pin and previous standby selection.');
    }
  }
  const before = { ...incumbent, source: scope.rollback };
  const rendered = renderWhatItRuns({ units: [before, candidate] });
  if (!isDeepStrictEqual(rendered, renderWhatItRuns({ units }))) throw refused('the engine scope would change a rendered file; use its owner to reconcile that drift separately.');
  bindSlotControls(request.computer_row, [before, candidate], rendered);
  if (new Set(rendered.map(file => file.path)).size !== rendered.length) throw refused('conflicting scoped file declarations.');
  return { scope, machine: { address: request.machine.address, ssh: request.ssh }, units, incumbent: before, candidate, rendered, preparation: request.prebuilt_preparation };
}

const slotFields = ['Id', 'LoadState', 'ActiveState', 'SubState', 'UnitFileState', 'MainPID', 'InvocationID', 'NeedDaemonReload', 'Job', 'FragmentPath', 'DropInPaths'];
async function scopeSlotState(machine, unit, run) {
  const controls = unit[slotControls] ?? [];
  const fields = [...slotFields, ...controls.map(control => control.name)];
  const output = await run(machine, `systemctl show ${fields.map(field => `-p ${field}`).join(' ')} ${q(unit.unit)}`);
  const state = Object.fromEntries(output.trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  const fragment = `/etc/systemd/system/${unit.unit}`;
  const dropIns = (unit.drop_ins ?? []).map(path => `${fragment}.d/${dropInName(path)}.conf`).concat(controls.map(control => control.path)).sort();
  if (controls.some(({ name, value }) => state[name] !== value)) throw refused(`${unit.unit} has different effective memory limits.`);
  if (state.Id !== unit.unit || state.LoadState !== 'loaded' || state.NeedDaemonReload !== 'no' || !['0', ''].includes(state.Job) ||
      state.FragmentPath !== fragment || !isDeepStrictEqual(state.DropInPaths?.split(/\s+/).filter(Boolean).sort(), dropIns)) {
    throw refused(`${unit.unit} has unmanaged unit or job drift; no scoped change is admitted.`);
  }
  return state;
}

function checkSlotIdentity(unit, state, { running, enabled, expected }) {
  const { MainPID: pid, InvocationID: invocation } = state;
  const process = running ? /^[1-9][0-9]*$/.test(pid) && /^(?!0{32}$)[0-9a-f]{32}$/.test(invocation) : pid === '0';
  if (!process || state.ActiveState !== (running ? 'active' : 'inactive') || state.SubState !== (running ? 'running' : 'dead') ||
      state.UnitFileState !== (enabled ? 'enabled' : 'disabled') || (expected && (Number(pid) !== expected.pid || invocation !== expected.invocation))) {
    throw refused(`${unit.unit} does not match the expected running or standby identity.`);
  }
}

async function residentHash(machine, source, run) {
  const file = `${source.builds}/${source.commit}/${source.program}`;
  const actual = (await run(machine, `test -x ${q(file)} && [ "$(realpath -- ${q(file)})" = ${q(file)} ] && b3sum --no-names < ${q(file)}`)).trim();
  if (!/^[0-9a-f]{64}$/.test(actual)) throw refused('the resident executable did not report a BLAKE3 identity.');
  return actual;
}

async function scopedSlotProof(machine, unit, run, identity) {
  const state = await scopeSlotState(machine, unit, run);
  checkSlotIdentity(unit, state, identity);
  const { MainPID: pid, InvocationID: invocation } = state;
  const source = sourceOf(unit), file = `${source.builds}/${source.commit}/${source.program}`, link = `${source.builds}/${source.current}`;
  const selected = (await run(machine, `readlink -- ${q(link)}`)).trim();
  if (selected !== source.commit) throw refused(`${unit.unit} does not select the required resident release.`);
  const actual = await residentHash(machine, source, run);
  if (actual !== source.prebuilt) throw refused(`${unit.unit} resident executable does not match the row’s BLAKE3 pin.`);
  if (identity.running && (await run(machine, `readlink -f -- /proc/${pid}/exe`)).trim() !== file) throw refused(`${unit.unit} does not run its selected resident executable.`);
  if (!isDeepStrictEqual(state, await scopeSlotState(machine, unit, run))) throw refused(`${unit.unit} changed while its process and bytes were checked.`);
  return { unit: unit.unit, pid: Number(pid), invocation, commit: source.commit, blake3: source.prebuilt };
}

async function standbySelection(machine, source, run) {
  const link = `${source.builds}/${source.current}`;
  const selected = (await run(machine, `if [ -L ${q(link)} ]; then readlink -- ${q(link)}; elif [ ! -e ${q(link)} ]; then printf '\\n'; else exit 2; fi`)).trim();
  if (!selected) return null;
  if (!/^[0-9a-f]{40}$/.test(selected)) throw refused('the standby selection is not a canonical resident release link.');
  return { commit: selected, blake3: await residentHash(machine, { ...source, commit: selected }, run) };
}

async function stagedStandby(machine, unit, run, { resident = true } = {}) {
  const state = await scopeSlotState(machine, unit, run);
  checkSlotIdentity(unit, state, { running: false, enabled: false });
  const source = sourceOf(unit), selection = await standbySelection(machine, source, run);
  if (resident && await residentHash(machine, source, run) !== source.prebuilt) throw refused(`${unit.unit} staged executable does not match the row's BLAKE3 pin.`);
  if (!isDeepStrictEqual(selection, await standbySelection(machine, source, run)) || !isDeepStrictEqual(state, await scopeSlotState(machine, unit, run))) {
    throw refused('the standby changed while its selection and resident bytes were checked.');
  }
  return { proof: { unit: unit.unit, pid: 0, invocation: state.InvocationID, commit: source.commit, blake3: source.prebuilt }, selection };
}

async function admitScopedEngine(request, run, { stage = false, resident = true } = {}) {
  const planned = checkedEngineRequest(request);
  const { scope, machine, incumbent, candidate, rendered, preparation } = planned;
  const observed = await readAll(machine, run, rendered);
  // The batch read reports only hash mismatches. A slot can hold the same settings written
  // with a different key order. Require lossless renderer output as well as equal values so
  // parsing cannot hide duplicate keys. Every other file still requires exact bytes.
  for (const file of rendered) {
    if (observed[file.path] === file.text) continue;
    const slot = planned.units.find(unit => unit.settings_file === file.path && unit.settings && !unit.settings_lines);
    if (slot && observed[file.path] !== undefined && file.path.endsWith('.json')) {
      const live = await readIfPresent(machine, run, file.path);
      if (isAsRendered(file, live) && unitSettings({ ...slot, settings: JSON.parse(live) }, slot.unit).text === live) continue;
    }
    throw refused('the selected engine’s existing rendered files differ; the scoped apply does not write files.');
  }
  const incumbentProof = await scopedSlotProof(machine, incumbent, run, { running: true, enabled: true, expected: scope.incumbent });
  const standby = stage || preparation ? await stagedStandby(machine, candidate, run, { resident }) : undefined;
  const candidateProof = standby?.proof ?? await scopedSlotProof(machine, candidate, run, { running: false, enabled: false });
  if (preparation && (!isDeepStrictEqual(incumbentProof, preparation.incumbent) || !isDeepStrictEqual(candidateProof, preparation.candidate) || !isDeepStrictEqual(standby.selection, preparation.previous_selection))) {
    throw refused('the incumbent, candidate or previous standby selection changed since preparation.');
  }
  return { ...planned, incumbentProof, candidateProof, previousSelection: standby?.selection };
}

// Observe the existing slot and standby without transferring bytes or minting a preparation.
// The candidate pin is the requested target. Only the held apply proves its resident bytes.
export async function planScopedEngine(request, { run = onMachine } = {}) {
  if (Object.hasOwn(request, 'prebuilt_preparation')) throw refused('a scoped plan cannot reuse a preparation.');
  const { machine, incumbent, candidate, incumbentProof, previousSelection } =
    await admitScopedEngine(request, run, { stage: true, resident: false });
  await memoryForASlot(machine, { active: [incumbent] }, candidate, run);
  const source = sourceOf(candidate);
  const target = { unit: candidate.unit, commit: source.commit, blake3: source.prebuilt };
  return {
    read_only: true, written: [], removed: [], restarted: [], booted: [candidate.unit], retired: [incumbent.unit],
    links: candidate.live_links ?? {}, incumbent: incumbentProof, previous_selection: previousSelection, target,
    requires_stage_prebuilt: previousSelection?.commit !== target.commit || previousSelection?.blake3 !== target.blake3,
    differences: [{ unit: candidate.unit, from: previousSelection, to: target }, { active: incumbent.unit, requested: candidate.unit }],
    not_run: ['stage and verify immutable bytes', 'select and start standby', 'check readiness and switch live links', 'retire incumbent'],
  };
}

/** Stage only unselected immutable bytes under the caller's existing row hold. This owner alone captures the preparation;
 * the public row request cannot supply it. Revalidation after transfer rejects any slot or selection change during staging. */
export async function prepareScopedEngine(request, { run = onMachine, store = prebuiltStore() } = {}) {
  if (Object.hasOwn(request, 'prebuilt_preparation')) throw refused('preparation must be made from the current slots by their row owner.');
  const { machine, candidate, incumbentProof, candidateProof, previousSelection } = await admitScopedEngine(request, run, { stage: true, resident: false });
  await stagePrebuilt(machine, sourceOf(candidate), run, store);
  const preparation = { protocol: ROW_ENGINE_PREBUILT_PROTOCOL, incumbent: incumbentProof, candidate: candidateProof, previous_selection: previousSelection };
  await checkScopedEngine({ ...request, prebuilt_preparation: preparation }, { run });
  return preparation;
}

/** A read-only check of the exact renderer and the two resident pins. It does not prepare or select any bytes. */
export async function checkScopedEngine(request, { run = onMachine } = {}) {
  const { machine, incumbent, candidate, incumbentProof, candidateProof } = await admitScopedEngine(request, run);
  await memoryForASlot(machine, { active: [incumbent] }, candidate, run);
  return { incumbent: incumbentProof, candidate: candidateProof };
}

// Selection compare-and-set is conditional readlink plus atomic rename under the row owner's hold. It does not fence an
// arbitrary writer outside that owner. Slot identity and the selected bytes are checked immediately around every change.
async function changeStandbySelection(machine, unit, expected, target, run, phase) {
  const source = sourceOf(unit), link = `${source.builds}/${source.current}`;
  const same = expected === null ? `[ ! -e ${q(link)} ] && [ ! -L ${q(link)} ]` : `[ -L ${q(link)} ] && [ "$(readlink -- ${q(link)})" = ${q(expected.commit)} ]`;
  const inactive = [['ActiveState', 'inactive'], ['SubState', 'dead'], ['UnitFileState', 'disabled'], ['MainPID', '0']]
    .map(([field, value]) => `[ "$(systemctl show -p ${field} --value ${q(unit.unit)})" = ${q(value)} ]`).join(' && ');
  const change = target === null ? `rm -- ${q(link)}` : `tmp=$(mktemp -d ${q(`${source.builds}/.selection.XXXXXX`)}); trap 'rm -f -- "$tmp/link"; rmdir -- "$tmp"' EXIT; trap 'exit 1' HUP INT TERM; ` +
    `ln -s -- ${q(target.commit)} "$tmp/link"; chown -h ${q(source.user)}:${q(source.user)} "$tmp/link"; mv -T -- "$tmp/link" ${q(link)}`;
  try { await run(machine, `set -e; ${inactive} || exit 2; ${same} || exit 2; ${change}`); }
  catch (cause) { throw slotUnconfirmed(unit, unit, phase, cause); }
}

async function applyScopedEngine(request, run, wait) {
  const mark = { touched: false };
  try { return await applyAdmittedScopedEngine(request, run, wait, mark); }
  catch (error) {
    if (!mark.touched) {
      if (request.prebuilt_preparation) {
        // A pre-start refusal authorizes row undo only while the exact incumbent and the untouched standby are still proved.
        // If this readback fails, no known-failure receipt is issued: another slot state must not be explained as our rollback.
        await admitScopedEngine(request, run);
        error.prebuilt_retained = request.prebuilt_preparation;
      }
      error.apply_not_started = true;
    }
    throw error;
  }
}

async function applyAdmittedScopedEngine(request, run, wait, mark) {
  const { machine, units, scope, incumbent, candidate, incumbentProof, preparation } = await admitScopedEngine(request, run);
  const final = async (unit, enabled, expected) => scopedSlotProof(machine, unit, run, { running: true, enabled, expected });
  const standby = (unit, enabled = false) => scopedSlotProof(machine, unit, run, { running: false, enabled });
  let running, confirmed, linked = [];
  const switched = await overlapSlot(machine, { units, active: [units[0]] }, candidate, run, {
    start: 'start',
    beforeStart: async () => {
      // Headroom has just been checked. Revalidate the captured selection before the first host effect, not before a possible
      // second memory refusal. A failed command acknowledgement is uncertain even when its preliminary guard might have refused.
      if (preparation) await admitScopedEngine(request, run);
      mark.touched = true;
      if (preparation) {
        await changeStandbySelection(machine, candidate, preparation.previous_selection, preparation.candidate, run, 'select');
        try { await standby(candidate); await final(incumbent, true, incumbentProof); }
        catch (cause) { throw slotUnconfirmed(candidate, candidate, 'selection-readback', cause); }
      }
    },
    ready: async () => {
      const seconds = engineReadinessSeconds(candidate);
      await commandPasses(machine, `curl --fail --silent --max-time 5 ${q(`http://${candidate.health_listen}/readyz`)}`, {
        run: async (target, command) => {
          const body = JSON.parse(await run(target, command));
          if (body.release_commit !== candidate.source.commit || body.draining !== false ||
              (candidate.switch_check_command === allRunningCheck && body.kept_running?.all_running !== true)) throw refused('the candidate readiness response did not prove the requested release and readiness contract.');
        }, wait, tries: Math.max(1, Math.ceil(seconds / 5)),
      }, `${candidate.unit} readiness`);
      running = await final(candidate, false);
      await final(incumbent, true, incumbentProof);
    },
    notSwitched: async () => {
      try {
        await final(incumbent, true, incumbentProof);
        await standby(candidate);
        if (!preparation) return true;
        await changeStandbySelection(machine, candidate, preparation.candidate, preparation.previous_selection, run, 'restore-selection');
        const restored = await stagedStandby(machine, candidate, run);
        if (!isDeepStrictEqual(restored.selection, preparation.previous_selection)) throw refused('the prior standby selection was not restored.');
        await final(incumbent, true, incumbentProof);
        return { prebuilt_restored: preparation };
      } catch (cause) {
        if (cause.slot_switch_unconfirmed) throw cause;
        throw slotUnconfirmed(candidate, candidate, 'standby-readback', cause);
      }
    },
    beforeRetire: async () => { linked = await pointLiveLinks(machine, candidate, run); },
    afterRetire: async () => {
      confirmed = await final(candidate, true, running);
      await standby(incumbent);
    },
  });
  return { written: [], restarted: [], booted: [candidate.unit], switched: [switched], ...(linked.length ? { linked } : {}), engine_scope: { unit: scope.unit, incumbent: incumbentProof, candidate: confirmed, ...(preparation && { prebuilt_preparation: preparation }) } };
}

function checkOrdinaryApplyFields(request) {
  if (Object.keys(request).some(key => !['machine', 'ssh', 'computer_row', 'pages_folder', 'engine_call'].includes(key))) throw refused('unknown apply request field.');
}

export async function applyAComputerRow(request, { held = {}, run = onMachine, fetchImpl = fetch, wait = pause, ask = null, here = runHere } = {}) {
  if (Object.hasOwn(request, 'scope')) return applyScopedEngine(request, run, wait);
  checkOrdinaryApplyFields(request);
  const sites = await checkBeforeAnyWrite(request, { held, ask, here });
  const unitsApplied = await applyWhatItRuns({ ssh: request.ssh, address: request.machine.address }, runsOf(request), run, held, { pages: readPages(request), computer: request.machine.name });
  const applied = sites.length ? { ...unitsApplied, sites_checked: sites } : unitsApplied;
  try {
    const names = await keepTheNames(request, { held, fetchImpl, apply: true });
    return names.length ? { ...applied, names } : applied;
  } catch (error) {
    // Successful unit apply is distinct from names that the provider did not confirm.
    return { ...applied, names_unconfirmed: error instanceof Error ? error.message : 'DNS failed without a verified result.' };
  }
}

export const ROW_APPLY_RESULT_PROTOCOL = 1;
export const SLOT_SWITCH_UNCONFIRMED_EXIT = 5;
export const computerRowApplyExit = answer => answer.names_unconfirmed !== undefined || (answer.names ?? []).some(name => name.unanswered) ? 4 : 0;
export const computerRowApplyReceipt = answer => ({ ...answer, row_apply_protocol: ROW_APPLY_RESULT_PROTOCOL });

// A failed ordinary apply's receipt says which of the two outcomes the row can be put back on holds: the computer was not changed
// (`apply_not_started`, a refusal before set-up), or its rollback put back all it changed (`put_back`). Any other failure says
// neither, so its row and the computer are read back before a retry (Nov 25 2026, 11:08 and 11:15 AM CST: a check that stopped
// at once and a render refusal both left their row edit in place, the second a second copy of a unit the row already held).
export function computerRowApplyFailure(error, { ordinary = false } = {}) {
  const { apply_checked, slot_not_switched, slot_switch_unconfirmed, rolled_back } = error;
  if (apply_checked || slot_not_switched || slot_switch_unconfirmed) {
    return computerRowApplyReceipt({ apply_checked, slot_not_switched, slot_switch_unconfirmed, ...(rolled_back ? { rolled_back } : {}), ...(error.put_back === true ? { put_back: true } : {}), error: error.message });
  }
  if (error.apply_not_started === true || (ordinary && error.machine_touched !== true)) return computerRowApplyReceipt({ apply_not_started: true, ...(error.prebuilt_retained && { prebuilt_retained: error.prebuilt_retained }), error: error.message });
}

/** What the computer the request names runs that its row does not render: [] when it matches. A name of the row that does not
 * answer with the row's address alone is one difference (its provider's key on descriptor 5, as for apply). */
/** A runner that sends the computer only what reads it, and records every other command unsent, answered as if it passed: the
 * apply's own steps run through it make its plan without changing anything. A command is sent only when it begins as one of the
 * apply's reads and names no writing verb, no redirect into a file and no download; a read it cannot tell from a write is held
 * back too, so the plan may show more than the apply would do, never less. The computer-vault read (onComputerState: the value
 * kept in a shell variable there, only an exit code answered) is sent, so a credential is sealed in the plan as it would be. */
const AVAILABLE_MEMORY = "awk '/^MemAvailable:/ { print $2 * 1024 }' /proc/meminfo";
const PLAN_READS = /^(test |cat |ls |ufw status |if \[ -[df] |\[ "\$\(id -u |\[ "\$\(cat |getent passwd |dpkg -s |systemctl (is-active|is-enabled|is-failed|show) |docker inspect |readlink |stat |sha256sum |while IFS= read -r p; do if \[ -f "\$p" \]; then sha256sum |v=\$\()/;
const PLAN_WRITES = /\brm\b|\bmv\b|\binstall\b|\btee\b|\bchmod\b|\bchown\b|\bln\b|\bcp\b|\bdd\b|\btouch\b|\bmkdir\b|\bsed -i|\buser(add|del|mod)\b|\bencrypt\b|\bpsql\b|\bkill|\bdocker\b(?! inspect )|\bapt(-get)? +(install|remove|purge|upgrade|update)|\bwget\b|\bsh -s\b|\bsystemctl +(start|stop|restart|reload|enable|disable|daemon-reload|try-|mask|unmask|reset-failed)|\bjournalctl +--(vacuum|rotate)|>(?!\s*\/dev\/null|&[12])/;
export function readsOnly(run = onMachine) {
  const notRun = [];
  const guarded = async (machine, command, input) => {
    // Use the identical memory measurement when planning a slot change.
    if (command === AVAILABLE_MEMORY) return run(machine, command, input);
    // readOne emits this exact command for text files (cat) and binary ones (base64 -w0). A literal filename such
    // as docker-compose.override.yml cannot turn this command into a write. Until Dec 15 2026 the binary read was held back,
    // so every binary file the row renders was planned as written (the gateway's cli/install, which the apply left alone).
    if (/^if \[ -f '(\/[A-Za-z0-9_./-]+)' \]; then (cat|base64 -w0) '\1'; else exit 3; fi$/.test(command)) {
      return run(machine, command, input);
    }
    const binaryRead = command.match(/^docker exec '[A-Za-z0-9][A-Za-z0-9_.-]{0,127}' 'sha256sum' '(\/[A-Za-z0-9._/-]+)'$/);
    if (binaryRead && !binaryRead[1].split('/').includes('..')) return run(machine, command, input);
    if (PLAN_READS.test(command) && !PLAN_WRITES.test(command) && !/\b(curl|wget)\s+(-|https?:)/.test(command.replace(/^v=\$\([^)]*agent\.sock[^)]*\)/, ''))) return run(machine, command, input);
    notRun.push(command);
    return '';
  };
  return { run: guarded, notRun };
}

/** What an apply of the request would do: the list the apply's own steps (applyWhatItRuns) decide before they change anything,
 * the same list the apply's receipt is made of (the files it would write, the units it would restart, what it would remove,
 * the slots it would switch, the links it would move, what it would seal and build), with every command it would send that
 * changes the computer, in order, none of them sent (the walk runs through readsOnly). A refusal the apply would meet before it
 * decides (a credential the vault does not hold yet) is the plan's answer. A check that reads what an unsent change would make
 * (a restarted unit's health) cannot pass, so the walk stops there and `checks_after_the_changes` says which check stopped. */
export async function computerRowPlan(request, { run = onMachine, held = {} } = {}) {
  const reads = readsOnly(run);
  let decided;
  const plan = check => ({ written: [], restarted: [], removed: [], ...decided, ...(check && { checks_after_the_changes: check }), not_run: reads.notRun });
  try {
    await applyWhatItRuns({ ssh: request.ssh, address: request.machine.address }, runsOf(request), reads.run, held, { pages: readPages(request), computer: request.machine.name, wait: async () => {}, decided: intent => { decided = intent; } });
    return plan();
  } catch (error) {
    if (!decided) return { refused: error.message, not_run: reads.notRun };
    return plan(error.message);
  }
}

export async function computerRowDifferences(request, { run = onMachine, held = {}, fetchImpl = fetch } = {}) {
  const units = await runsDifferences({ ssh: request.ssh, address: request.machine.address }, runsOf(request), run, { pages: readPages(request) });
  const names = (await keepTheNames(request, { held, fetchImpl, apply: false })).filter(name => !name.matches || name.records_match === false)
    .map(name => ({ path: name.host_name, reason: name.records_match === false && name.matches ? 'its record sets differ from its row' : name.unanswered ? `not known: ${name.unanswered}` : `answers ${name.answers.join(', ') || 'no address'}; its row says ${name.address}` }));
  return { differences: [...units, ...names] };
}

/** The names a computer's row says answer at its address (`runs.names`): each `{ host_name, provider, adopt? }`, where
 * `provider` is the DNS provider description (an absolute path of the person's own file, or one published in this Workshop such
 * under this tool's providers/) and its key is the value descriptor 5 holds under the description's
 * `vault_key`. The name is kept answering with the row's `address` alone (tools/move-the-public-door keepHealthyRecords): the
 * address is added when missing, records this row made for other addresses are removed, and a record nobody marked is left
 * untouched and refused unless the row says `adopt`; with `adopt` the name is the row's, so every other address record of the
 * name is removed too (named in `removed`), and a record the provider cannot list or remove is named in `unremovable`.
 * Nothing here names a provider or a domain. */
export function namesOf(request) {
  const row = request.computer_row ?? {}, names = row.runs?.names ?? [];
  if (!Array.isArray(names)) throw refused('runs.names is a list of { host_name, provider, adopt? }.');
  return names.map((name, n) => {
    if (typeof name?.host_name !== 'string' || typeof name.provider !== 'string') throw refused(`runs.names[${n}] names its host_name and its DNS provider description (provider).`);
    return { host_name: name.host_name.toLowerCase(), provider: readProvider(publishedFile(name.provider, `runs.names[${n}] provider`)), adopt: name.adopt === true, address: row.address, records: recordsOf(name.records, n) };
  });
}

/** The engine call a `transport: "engine"` DNS provider is sent through: the request's `engine_call`, the command line of the
 * engine that holds the person's connections (its program and every argument, one of them exactly `{run}`, where the run's JSON
 * goes), run with no shell and its answer read as JSON. This tool names no engine: whoever applies says which one answers. The run
 * carries no credential: the engine holds it and refreshes it. */
export function engineCallOf(command) {
  if (!Array.isArray(command) || command.length < 2 || !command.every(part => typeof part === 'string' && part.length > 0)
    || command.filter(part => part === '{run}').length !== 1 || command[0] === '{run}') {
    throw refused('The engine call needs engine_call: the engine\'s command line, its program first and one argument exactly {run}.');
  }
  return async run => {
    const argv = command.slice(1).map(part => (part === '{run}' ? JSON.stringify(run) : part));
    let stdout;
    try {
      ({ stdout } = await execFileAsync(command[0], argv, { maxBuffer: 16 * 1024 * 1024, timeout: 150000 }));
    } catch (error) { throw refused(`The engine call to ${run.tool} failed (exit ${error.code ?? 'none'}).`); }
    try { return JSON.parse(stdout); } catch { throw refused(`The engine call to ${run.tool} answered without JSON.`); }
  };
}

/** Each name of the row read (apply false: { matches, answers }) or kept (apply true: what changed). A name kept through an engine
 * provider needs an engine call: the request's `engine_call` when it gives one, else the row's own `runs.engine_call` (named once as DATA
 * on the computer row, so every apply and differences of the row keeps its names with nothing more), checked for every name before any
 * call is sent; `call` is the engine call (tests give a fake; default: engineCallOf of that command line). A name through a held-key provider needs its key under its vault name. */
export async function keepTheNames(request, { held = {}, fetchImpl = fetch, apply, call, waits = [3000, 10000] }) {
  const named = namesOf(request);
  const engineCall = request.engine_call ?? request.computer_row?.runs?.engine_call;
  for (const name of named) if (name.provider.transport === 'engine' && !engineCall) throw refused(`${name.host_name} is kept through ${name.provider.name} by the engine: the computer row names its runs.engine_call (or the request its engine_call).`);
  const kept = [];
  for (const name of named) {
    let dns;
    if (name.provider.transport === 'engine') dns = dnsClient(null, { provider: name.provider, call: call ?? engineCallOf(engineCall) });
    else {
      const key = held[name.provider.vault_key];
      if (typeof key !== 'string' || !key) throw refused(`${name.host_name} is kept through ${name.provider.name} with the key held under the vault name ${name.provider.vault_key}: hand it on descriptor 5 as {"${name.provider.vault_key}": value}, read from the person's vault.`);
      dns = dnsClient(key, { fetchImpl, provider: name.provider });
    }
    // A provider that does not answer is asked again after each of `waits`; one still silent after that leaves the name as it is
    // and is reported as `unanswered`, never as a failed apply: the units are already applied, and nothing was changed at the name.
    // Every other refusal (a record this row does not own, a name that is not one A record) still ends the apply.
    let outcome;
    for (let attempt = 0; ; attempt++) {
      try {
        if (!apply) {
          const answers = await addressesOfName({ hostname: name.host_name, request: dns, provider: name.provider });
          outcome = { host_name: name.host_name, address: name.address, answers, matches: answers.length === 1 && answers[0] === name.address };
        } else {
          const answer = await keepHealthyRecords({ hostname: name.host_name, candidates: [{ address: name.address }], check: () => true, request: dns, provider: name.provider, adopt: name.adopt });
          outcome = { host_name: name.host_name, address: name.address, added: answer.added.map(row => row.address), removed: answer.removed.map(row => row.content), ...(answer.unremovable.length ? { unremovable: answer.unremovable } : {}) };
        }
        break;
      } catch (error) {
        if (!/did not answer/.test(error.message)) throw error;
        if (attempt >= waits.length) { outcome = { host_name: name.host_name, address: name.address, unanswered: error.message, ...(apply ? {} : { matches: false }) }; break; }
        await new Promise(resolve => setTimeout(resolve, waits[attempt]));
      }
    }
    if (name.records.length && !outcome.unanswered) {
      if (apply) outcome.records = await keepRecordSets({ hostname: name.host_name, declared: name.records, request: dns, provider: name.provider });
      else outcome.records_match = JSON.stringify(await recordSetsOf({ hostname: name.host_name, declared: name.records, request: dns, provider: name.provider })) === JSON.stringify(declaredSetsOf(name.records));
    }
    kept.push(outcome);
  }
  return kept;
}

/** A names entry's own record sets beside its address record: `records` is a list of { type, value, priority? } rows (an MX's
 * priority is its own key). The address record (A) and CNAME are the row's address, never a record set here. */
function recordsOf(records, n) {
  if (records === undefined) return [];
  if (!Array.isArray(records) || !records.every(record => typeof record?.type === 'string' && /^[A-Z]+$/.test(record.type) && typeof record.value === 'string' && record.value && (record.priority === undefined || Number.isInteger(record.priority)))) throw refused(`runs.names[${n}] records is a list of { type, value, priority? } rows.`);
  if (records.some(record => record.type === 'A' || record.type === 'CNAME')) throw refused(`runs.names[${n}] records names an A or CNAME record: the address is the row's own address record.`);
  return records;
}

/** A request read from its file, each of its paths resolved against the file's own folder. */
export function readRequest(file, { inspection = false } = {}) {
  const request = JSON.parse(readFileSync(absolute(file, 'REQUEST_FILE'), 'utf8')), here = dirname(file);
  const resolveIn = (holder, key) => { if (holder && typeof holder[key] === 'string') holder[key] = resolvePath(here, holder[key]); };
  resolveIn(request, 'lease_file');
  resolveIn(request, 'pages_folder');
  // The computer's row may be its own file (`computer_row_file`): the row is that file's JSON, read here.
  let rowHere = here;
  const scoped = Object.hasOwn(request, 'scope');
  if (scoped) (inspection ? readEngineInspectionScope : readEngineScope)(request.scope, true);
  if (typeof request.computer_row_file === 'string') {
    const rowFile = resolvePath(here, request.computer_row_file);
    request.computer_row = JSON.parse(readFileSync(rowFile, 'utf8'));
    rowHere = dirname(rowFile);
    delete request.computer_row_file;
  }
  // A unit's `parts` fill it from what the person keeps (any file: their own description, a provider's): each key is a JSON
  // Pointer (RFC 6901) into the unit (its settings, a web server's site, any field), each value `{ file, pointer }`, the value at
  // that pointer of the file's JSON (pointer "" or none: the whole file), read relative to the computer row's file, or
  // `{ workshop_file, pointer }`, read from a JSON file under tools/ of the Workshop this program runs from (the commit the apply
  // renders). The tool names no setting and no field: which value goes where is the person's.
  const scopeSiteFile = scoped ? engineScopeSiteFile(request.computer_row, request.scope, { inspection }) : undefined;
  let ownerSite;
  if (scopeSiteFile) {
    const source = resolvePath(realpathSync(rowHere), scopeSiteFile);
    if (realpathSync(source) !== source) throw refused('the engine’s owner site setting file may not be redirected.');
    ownerSite = JSON.parse(readFileSync(source, 'utf8'));
  }
  const partsUnits = scoped ? request.computer_row.runs.units.filter(unit => unit.unit === request.scope.unit) : request.computer_row?.runs?.units ?? [];
  for (const unit of partsUnits) {
    for (const [target, part] of Object.entries(unit.parts ?? {})) {
      const where = `${unit.unit} parts ${target}`;
      const fromWorkshop = Boolean(part) && typeof part === 'object' && Object.hasOwn(part, 'workshop_file');
      const named = fromWorkshop ? part.workshop_file : part?.file;
      if (!target.startsWith('/') || !part || typeof named !== 'string' || (fromWorkshop && Object.hasOwn(part, 'file')) || (part.pointer !== undefined && typeof part.pointer !== 'string')) {
        throw refused(`${where}: each key is a JSON Pointer into the unit (it starts with /) and each value { file, pointer } or { workshop_file, pointer }.`);
      }
      if (fromWorkshop && !WORKSHOP_PART.test(named)) throw refused(`${where}: workshop_file is a JSON file under tools/ of the Workshop, named without . or .. parts.`);
      const content = fromWorkshop ? JSON.parse(readFileSync(new URL(named, WORKSHOP_ROOT), 'utf8')) : scoped ? ownerSite : JSON.parse(readFileSync(resolvePath(rowHere, part.file), 'utf8'));
      const value = pointed(content, part.pointer ?? '', `${where} reads ${named}`);
      if (scoped && !fromWorkshop && (typeof value !== 'string' || !value)) throw refused('the engine door field must be nonempty text in the owner site setting.');
      const keys = pointerKeys(target), last = keys.pop();
      const holder = keys.reduce((held, key) => held?.[key], unit);
      if (!holder || typeof holder !== 'object') throw refused(`${where}: the unit holds nothing at ${target.slice(0, target.lastIndexOf('/')) || '/'} to put it in.`);
      holder[Array.isArray(holder) ? Number(last) : last] = value;
    }
    delete unit.parts;
  }
  resolveIn(request.machine, 'provider');
  resolveIn(request.name, 'provider');
  resolveIn(request.machine, 'public_key_file');
  resolveIn(request.ssh, 'known_hosts');
  resolveIn(request.ssh, 'identity_file');
  return request;
}

/** The reference tokens of a JSON Pointer (RFC 6901): `~1` is `/` and `~0` is `~`. */
const pointerKeys = pointer => pointer === '' ? [] : pointer.slice(1).split('/').map(key => key.replaceAll('~1', '/').replaceAll('~0', '~'));

/** The value at `pointer` in `whole`; a pointer that names nothing is refused with where it was read. */
function pointed(whole, pointer, where) {
  if (pointer !== '' && !pointer.startsWith('/')) throw refused(`${where}: ${pointer} is not a JSON Pointer.`);
  let at = whole;
  for (const key of pointerKeys(pointer)) {
    if (at === null || typeof at !== 'object' || !(key in at)) throw refused(`${where}: nothing is at ${pointer}.`);
    at = at[key];
  }
  return at;
}

/** The values descriptor 5 hands, as one JSON object of vault name to value; anything else is refused without echoing it. */
function heldValues(text) {
  let values;
  try { values = JSON.parse(text || '{}'); } catch { throw refused('Descriptor 5 holds no JSON object of vault name to value.'); }
  if (!values || typeof values !== 'object' || Array.isArray(values) || Object.values(values).some(value => typeof value !== 'string')) throw refused('Descriptor 5 holds no JSON object of vault name to value.');
  return values;
}

async function pipe(fd) {
  let text = '';
  try { for await (const bytes of createReadStream(null, { fd, autoClose: false })) { text += bytes; if (text.length > 65536) throw new Error(`Descriptor ${fd} exceeds its private input bound.`); } }
  catch (error) { if (error.code === 'EBADF') return ''; throw error; }
  return text.trim();
}

if (startedAsThisProgram()) {
  const [operation, first, second, third] = process.argv.slice(2);
  const usage = 'usage: start-a-computer.mjs price REQUEST_FILE | rent REQUEST_FILE | start REQUEST_FILE | apply REQUEST_FILE | differences REQUEST_FILE | status LEASE_FILE | unit LEASE_FILE REQUEST_FILE | remove LEASE_FILE | register LEASE_FILE ADDRESS (the one-time token from the rent line on fd 3) (machine credential on fd 3, name credential on fd 4, the values a computer row names by vault name on fd 5)';
  const json = path => {
    const request = readRequest(resolvePath(path));
    if (operation !== 'apply' && Object.hasOwn(request, 'scope')) throw refused('engine scope is not supported by this operation.');
    return request;
  };
  let ordinary = false;
  try {
    if (operation === 'register') {
      if (!first || !second || third) throw Object.assign(new Error(usage), { exit: 2 });
      const lease = await registerMachine({ store: fileStore(resolvePath(first)), token: await pipe(3), address: second });
      process.stdout.write(`${JSON.stringify({ name: lease.name, provider: lease.provider, state: lease.state, address: lease.address })}\n`);
      process.exit(0);
    }
    if (operation === 'apply' || operation === 'differences' || operation === 'plan') {
      if (!first || second) throw Object.assign(new Error(usage), { exit: 2 });
      ordinary = operation === 'apply';
      const request = json(first), scoped = Object.hasOwn(request, 'scope');
      ordinary = operation === 'apply' && !scoped;
      if (!scoped && operation === 'apply') checkOrdinaryApplyFields(request);
      const runs = scoped ? null : await withPrepared(runsOf(request), { pages: readPages(request) });
      const named = !scoped && (request.computer_row?.runs?.names ?? []).length > 0;
      if (scoped && operation === 'plan') throw refused('a plan is made for an ordinary apply: an engine scope has its own preflight.');
      const held = !scoped && ((operation !== 'differences' && runs.units.some(needsHeld)) || named) ? heldValues(await pipe(5)) : {};
      const answer = operation === 'apply' ? await applyAComputerRow(request, { held, ask: scoped ? null : siteAsk(runs) }) : operation === 'plan' ? await computerRowPlan(request, { held }) : await computerRowDifferences(request, { held });
      process.stdout.write(`${JSON.stringify(operation === 'apply' ? computerRowApplyReceipt(answer) : answer)}\n`);
      process.exit(operation === 'apply' ? computerRowApplyExit(answer) : 0);
    }
    if (!first || third || !['price', 'rent', 'start', 'status', 'unit', 'remove'].includes(operation) || (operation === 'unit') !== Boolean(second)) throw Object.assign(new Error(usage), { exit: 2 });
    const asked = ['price', 'rent', 'start'].includes(operation), lease = asked ? null : await readLease(fileStore(resolvePath(first)));
    const needsName = ['rent', 'start'].includes(operation) ? Boolean(json(first).name?.provider) : operation === 'remove' && Boolean(lease.recordId);
    const needsMachine = operation !== 'unit' && Boolean(readProvider(asked ? json(first).machine.provider : lease.providerFile).base);
    const startRuns = operation === 'start' ? await withPrepared(runsOf(json(first)), { pages: readPages(json(first)) }) : null;
    const tokens = { machineToken: needsMachine ? await pipe(3) : '', nameToken: needsName ? await pipe(4) : '', held: (startRuns?.units ?? []).some(needsHeld) ? heldValues(await pipe(5)) : {} };
    const answer = operation === 'price' ? await priceOfAComputer(json(first), tokens)
      : operation === 'rent' ? await rentAMachine(json(first), tokens).then(({ lease, host_name, arch, price, line, terms_url }) => ({ lease, host_name, arch, price, terms_url, ...(line && { line }) }))
      : operation === 'start' ? await startAComputer(json(first), { ...tokens, ask: siteAsk(startRuns) })
      : operation === 'status' ? await computerStatus(resolvePath(first), tokens)
        : operation === 'unit' ? await unitStatus(resolvePath(first), json(second))
          : await removeAComputer(resolvePath(first), tokens);
    process.stdout.write(`${JSON.stringify(answer)}\n`);
    if (answer.alert === true) process.exitCode = 3;
  } catch (error) {
    const receipt = computerRowApplyFailure(error, { ordinary });
    if (receipt) process.stdout.write(`${JSON.stringify(receipt)}\n`);
    process.stderr.write(`${error.message}\n`);
    process.exitCode = error.exit ?? 1;
  }
}

// Whether node was started with this file, compared by real path: a run through a linked folder (the Workshop place is a link to
// its tree) is this program too. A string compare of argv[1] with this file's URL made such runs exit 0 having done nothing.
function startedAsThisProgram() {
  const fs = process.getBuiltinModule('node:fs');
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)); } catch { return false; }
}
