// tools/start-a-computer/do-work/render-what-a-computer-runs.mjs
//
// Renders the files one computer runs: each service unit, its drop-ins and the files it reads. What it runs is the `runs` of
// that computer's own row (request.computer_row, handed in with the request); a unit's template, script and drop-ins are files
// a row names by path, the program's own text with a {field} for each value a computer declares. A field the row does not give
// is refused, so a template never renders half-filled. A unit's settings object is written as JSON to its settings_file. A
// program's own grammar (a web server's site file, a database's access file) is its own kit's `prepare` module, never this tool's.
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { fill } from './fill-fields.mjs';
import { WAYS, renderMeetingPoint } from '../../reach-a-computer-with-no-open-incoming-port/do-work/carry-a-computer.mjs';

// The Workshop this tool runs from: a path a row names is read inside it, at the commit the tool runs at.
const WORKSHOP = fileURLToPath(new URL('../../../', import.meta.url));
/** The text of a file a row names (a unit's `template`, `script` or `drop_ins`): the program's own file, published by its
 *  owner. A relative path is read inside this Workshop (it may not leave it); an absolute path is the person's own file. The
 *  tool keeps no list of programs: whatever file a row names is what the computer runs. */
export const publishedFile = (path, where) => {
  if (typeof path !== 'string' || !path) throw new Error(`${where} names no file`);
  const file = isAbsolute(path) ? path : resolve(WORKSHOP, path);
  if (!isAbsolute(path) && (relative(WORKSHOP, file).startsWith('..') || isAbsolute(relative(WORKSHOP, file)))) throw new Error(`${where} names a file outside the Workshop: ${path}`);
  if (!existsSync(file)) throw new Error(`${where} names a file that does not exist: ${path}`);
  return file;
};
const publishedText = (path, where) => readFileSync(publishedFile(path, where), 'utf8');
// The values a unit's template reads when its row gives none (read-data/settings.json `unit_defaults`): the build link it
// runs (`current`) and how long its stop may take (`stop_seconds`).
const UNIT_DEFAULTS = JSON.parse(readFileSync(new URL('../read-data/settings.json', import.meta.url), 'utf8')).unit_defaults;
const SYSTEMD = '/etc/systemd/system';
/** The name a drop-in file a unit lists is written under: its file's name without the extension. */
export const dropInName = path => path.split('/').pop().replace(/\.[^.]*$/, '');
/** A unit's settings as the file it reads at its `settings_file`: its `settings_lines`, one line each, or its `settings` object as JSON
 * (an engine's computer config is one: trillion-rust src/native_entry/computer.rs). */
export const unitSettings = (unit, where) => {
  if (typeof unit.settings_file !== 'string') throw new Error(`${where} gives settings and needs settings_file`);
  return { path: unit.settings_file, text: unit.settings_lines ? `${unit.settings_lines.join('\n')}\n` : `${JSON.stringify(unit.settings, null, 2)}\n` };
};

/** A computer's `runs` with each unit that names `prepare` handed to that file first: the program's own module (a path read
 * like a template), which knows its program and answers { unit, firewall_allow? }. The unit it answers is the one the computer
 * runs (its `files` are written beside it), and the ports it opens join the row's. `given` is what the request hands every
 * module (the pages a web server answers, `pages`). start-a-computer knows no program: whatever a unit's own module says is
 * what runs. */
export async function withPrepared(runs, given = {}) {
  const units = [], firewall = [];
  for (const row of runs.units ?? []) {
    if (row.prepare === undefined) { units.push(row); continue; }
    const { prepare: path, ...unit } = row;
    const where = `unit ${row.unit} prepare`;
    const { prepare } = await import(pathToFileURL(publishedFile(path, where)).href);
    if (typeof prepare !== 'function') throw new Error(`${where}: ${path} exports no prepare`);
    const answer = await prepare(unit, given);
    units.push(answer.unit);
    firewall.push(...(answer.firewall_allow ?? []));
  }
  const machine = { ...runs.machine };
  if (firewall.length) {
    if (machine.firewall_allow === null) throw new Error('a unit opens a port, and this computer\'s firewall is kept by another program (machine.firewall_allow null)');
    machine.firewall_allow = [...(machine.firewall_allow ?? []), ...firewall];
  }
  return { ...runs, units, machine };
}

/** A computer's `runs` with each unit that names `slots` made into one unit per slot, so a new release starts beside the
 * running one and takes over only once it answers (start-a-computer's apply switches between them; plan "a deploy never drops
 * anything"). `slots` maps each slot's name to the values that slot has of its own, each at its dotted path in the unit
 * (`settings.listen`, `health_listen`): the port it serves on, say. Each slot's unit is the unit's name with `-<slot>` before
 * its extension, its settings file the same, and the build it runs is `current-<slot>` in the unit's builds folder; every
 * other value is the one unit's. Each slot unit carries `slot`: the unit it came from (`of`) and the units of every slot (`units`). */
export function withSlots(runs) {
  const units = [];
  const named = (path, slot) => path.replace(/(\.[A-Za-z0-9]+)?$/, ext => `-${slot}${ext}`);
  for (const given of runs.units ?? []) {
    if (given.slots === undefined) { units.push(given); continue; }
    const where = `unit ${given.unit} slots`;
    const names = Object.keys(given.slots ?? {});
    if (given.slots === null || typeof given.slots !== 'object' || names.length < 2 || !names.every(name => /^[a-z0-9]{1,8}$/.test(name))) {
      throw new Error(`${where} names two or more slots, each a short word of small letters and digits, with the values that slot has of its own`);
    }
    const { slots, ...unit } = given;
    const unitsOf = names.map(name => named(unit.unit, name));
    // `live_links` maps a fixed path to the path of the slot that runs, with `{slot}` where the slot's name goes: the apply
    // points each link at the running slot's own file once that slot serves (a socket, a settings file, a build link), so
    // whoever reads the fixed path reaches the slot that runs and never a stopped one's file.
    const links = Object.entries(unit.live_links ?? {});
    if (unit.live_links !== undefined && (unit.live_links === null || typeof unit.live_links !== 'object' || Array.isArray(unit.live_links) ||
        !links.every(([link, target]) => /^\/[A-Za-z0-9._\/-]+$/.test(link) && typeof target === 'string' && /^\/[A-Za-z0-9._\/{}-]+$/.test(target) && target.includes('{slot}')))) {
      throw new Error(`${where}: live_links maps absolute paths to absolute paths that name {slot}`);
    }
    for (const name of names) {
      const slot = structuredClone(unit);
      Object.assign(slot, { unit: named(unit.unit, name), current: `current-${name}`, slot: { of: unit.unit, units: unitsOf, name } });
      if (links.length) slot.live_links = Object.fromEntries(links.map(([link, target]) => [link, target.replaceAll('{slot}', name)]));
      if (typeof unit.settings_file === 'string') slot.settings_file = named(unit.settings_file, name);
      for (const [path, value] of Object.entries(slots[name] ?? {})) {
        const keys = path.split('.');
        if (keys.some(key => !/^[A-Za-z0-9_]+$/.test(key)) || ['unit', 'slot', 'current'].includes(keys[0])) throw new Error(`${where} ${name} sets ${path}, which is not a value of the unit a slot may have of its own`);
        let at = slot;
        for (const key of keys.slice(0, -1)) {
          if (at[key] === null || typeof at[key] !== 'object') at[key] = {};
          at = at[key];
        }
        at[keys.at(-1)] = value;
      }
      units.push(slot);
    }
  }
  return { ...runs, units };
}

/** A unit's `credentials` ({ vault_key, name, file, env? }) as its template's fields: `credential_lines`, one
 * LoadCredentialEncrypted line each, and `credential_env`, each one that names an `env` read into that variable before the
 * program starts. A credential with no `env` is read by the program itself from its credentials folder, by its name.
 * A unit's `files_read_at_start` ({ name, file }) are files another program on this computer keeps (the front door's
 * certificate and key): `file_lines`, one LoadCredential line each, so systemd copies each into the unit's credentials
 * folder at its start (/run/credentials/<unit>/<name>, readable by the unit's user only) and the unit's user needs no
 * right to the owner's folder. A file that changes later reaches the unit at its next start. */
const NAME = /^[A-Za-z0-9._-]+$/, ENV = /^[A-Z][A-Z0-9_]*$/;
const withCredentials = (unit, where) => {
  const credentials = unit.credentials ?? [], files = unit.files_read_at_start ?? [];
  for (const { name, file, env } of credentials) {
    if (!NAME.test(name ?? '') || !String(file ?? '').startsWith('/') || (env !== undefined && !ENV.test(env))) throw new Error(`${where} credentials need a name, an absolute file and, when given, an env of capitals`);
  }
  for (const { name, file } of files) {
    if (!NAME.test(name ?? '') || !/^\/[A-Za-z0-9._/-]+$/.test(file ?? '')) throw new Error(`${where} files_read_at_start need a name and an absolute file`);
  }
  return {
    ...unit,
    credential_lines: credentials.map(({ name, file }) => `LoadCredentialEncrypted=${name}:${file}`).join('\n'),
    credential_env: credentials.filter(({ env }) => env).map(({ name, env }) => `${env}="$(cat "$CREDENTIALS_DIRECTORY/${name}")" && export ${env} && `).join(''),
    file_lines: files.map(({ name, file }) => `LoadCredential=${name}:${file}`).join('\n'),
  };
};

const q = text => `'${String(text).replace(/'/g, `'\\''`)}'`;
const ROW_DOCKERFILE = 'Dockerfile.from-the-row';
const ARG_NAME = /^[A-Z][A-Z0-9_]*$/, FIELD_NAME = /^[a-z][a-z0-9_]*$/, COMPOSE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/, ARG_VALUE = /^[A-Za-z0-9._-]{1,200}$/;

/** The build of a program a container stack builds on the computer from a checkout (`runs.engine_build`, Elestio's engine
 * pipeline: its Dockerfile names each pin as an ARG with a default). The row gives the checkout's `directory`, the compose
 * `service`, the running `container`, `args` (each Docker build argument's name, mapped to the field of this same object that
 * holds its value) and `verify_in_container` (each { argv, output_starts_with: a field }, a command run in the container whose
 * first word of output must be that field's value). The file written is the stack's `docker-compose.override.yml`, which
 * compose reads beside the checkout's own compose file, and names a Dockerfile copy (`Dockerfile.from-the-row`) in which each
 * of those arguments has no default, so the Dockerfile on the branch holds no pin that matters and a branch push is no road to
 * one. Its `then` makes that copy, builds, recreates the container and reads each check back: an apply whose
 * build fails or whose container does not hold the row's value fails, and the file it wrote is put back (T26, Dec 9 2026:
 * three pins reached the build by direct pushes to the branch while the row recorded the same pins and nothing built from it).
 * `services` (optional) lays the row's own settings over the checkout's compose services: each `{ set, reset }`, where `set` maps
 * a compose key to its value (written as JSON, which YAML reads as it is) and `reset` names keys the checkout's file gives that
 * this service must not have (compose's `!reset`). The row is then the source of how the stack's containers share a network too:
 * Dec 9 2026, 5:32:58 PM CST, an out-of-memory kill restarted Elestio's engine container in place, and the carrier, which
 * joined the engine's own network namespace, stayed in the dead one and was carried nowhere until it was recreated. */
export function engineBuildFile(build, { verificationValues = null } = {}) {
  const { directory, service, container, args, verify_in_container: verify = [], services = {} } = build;
  if (typeof directory !== 'string' || !/^\/[A-Za-z0-9._/-]+$/.test(directory) || directory.split('/').includes('..')) throw new Error('engine_build.directory takes the absolute folder of the checkout the stack is built from');
  if (!COMPOSE_NAME.test(service ?? '') || !COMPOSE_NAME.test(container ?? '')) throw new Error('engine_build.service and engine_build.container take names');
  const entries = Object.entries(args ?? {});
  if (!entries.length) throw new Error('engine_build.args maps each Docker build argument to the field of engine_build that holds its value');
  const lines = entries.map(([arg, field]) => {
    if (!ARG_NAME.test(arg) || !FIELD_NAME.test(field ?? '')) throw new Error(`engine_build.args names ${arg} and ${field}: an argument is upper case, a field lower case`);
    if (typeof build[field] !== 'string' || !ARG_VALUE.test(build[field])) throw new Error(`engine_build.${field} (the value of ${arg}) is missing or is not a plain value`);
    return `        ${arg}: ${JSON.stringify(build[field])}`;
  });
  if (verificationValues !== null && (!Array.isArray(verificationValues) || verificationValues.length !== verify.length)) throw new Error('the rollback needs one observed value for each engine check');
  const checks = verify.map(({ argv, output_starts_with: field }, index) => {
    if (!Array.isArray(argv) || !argv.length || argv.some(word => typeof word !== 'string') || typeof build[field] !== 'string' || !ARG_VALUE.test(build[field])) throw new Error('engine_build.verify_in_container takes { argv, output_starts_with: a field of engine_build }');
    const expected = verificationValues === null ? build[field] : verificationValues[index];
    if (typeof expected !== 'string' || !ARG_VALUE.test(expected)) throw new Error('an observed engine check must be one plain value');
    return `[ "$(docker exec ${q(container)} ${argv.map(q).join(' ')} | cut -d' ' -f1)" = ${q(expected)} ] || { echo ${q(`${container}: ${argv.join(' ')} does not give ${expected}`)} >&2; exit 1; }`;
  });
  // The image is built from a copy of the checkout's Dockerfile with each of the row's arguments declared without a default
  // (`ARG NAME`), so the Dockerfile holds no second source of a pin: an argument the row does not give builds empty and the build
  // fails, and `docker compose up -d --build` builds before it recreates, so the container that ran keeps serving. The copy is
  // made from the checkout's own text each time, so a branch's Dockerfile can never put a default back. An argument the Dockerfile
  // does not declare, or still gives a default in the copy, stops the apply before any build.
  const names = entries.map(([arg]) => arg);
  const strip = `sed -E 's/^ARG (${names.join('|')})=.*$/ARG \\1/' Dockerfile > ${q(ROW_DOCKERFILE)}.new`;
  const declared = names.map(arg => `grep -qx ${q(`ARG ${arg}`)} ${q(ROW_DOCKERFILE)}.new || { echo ${q(`the Dockerfile declares no ARG ${arg}, which engine_build.args gives`)} >&2; exit 1; }`);
  const script = ['set -eu', `cd ${q(directory)}`, strip, ...declared, `mv -f ${q(ROW_DOCKERFILE)}.new ${q(ROW_DOCKERFILE)}`, 'docker compose up -d --build', ...checks].join('\n');
  const overlay = serviceOverlay(services, service, 'engine_build.services');
  const named = [service, ...Object.keys(services).filter(name => name !== service)];
  const blocks = named.map(name => [`  ${name}:`, ...(name === service ? ['    build:', `      dockerfile: ${ROW_DOCKERFILE}`, '      args:', ...lines] : []), ...(overlay[name] ?? [])].join('\n'));
  const text = `# Written from this computer's row (runs.engine_build). It gives the build arguments of the ${service} image and the Dockerfile copy\n# that declares them with no default (${ROW_DOCKERFILE}, made from the checkout's Dockerfile when this file changes), so the row is\n# the only source of what is built and a branch push is not; and the row's own settings of each service it names (services).\nservices:\n${blocks.join('\n')}\n`;
  return { path: `${directory}/docker-compose.override.yml`, text, then: [['sh', '-c', script]] };
}

const COMPOSE_KEY = /^[a-z][a-z0-9_]*$/;

/** Each service's overlay lines: `set` keys as JSON values and `reset` keys as compose's `!reset`. The build service's own `build`
 * is the row's pins and is never set here. */
function serviceOverlay(services, buildService, field) {
  if (services === null || typeof services !== 'object' || Array.isArray(services)) throw new Error(`${field} maps a compose service name to { set, reset }`);
  return Object.fromEntries(Object.entries(services).map(([name, { set = {}, reset = [], ...extra } = {}]) => {
    if (!COMPOSE_NAME.test(name)) throw new Error(`${field} names ${name}, which is not a compose service name`);
    if (Object.keys(extra).length) throw new Error(`${field}.${name} takes only set and reset, not ${Object.keys(extra).join(', ')}`);
    if (set === null || typeof set !== 'object' || Array.isArray(set) || !Array.isArray(reset)) throw new Error(`${field}.${name}: set maps compose keys to values and reset lists compose keys`);
    const keys = [...Object.keys(set), ...reset];
    const bad = keys.find(key => typeof key !== 'string' || !COMPOSE_KEY.test(key));
    if (bad !== undefined) throw new Error(`${field}.${name} names ${bad}, which is not a compose key`);
    if (new Set(keys).size !== keys.length) throw new Error(`${field}.${name} both sets and resets one key`);
    if (name === buildService && keys.includes('build')) throw new Error(`${field}.${name} may not give build: the row's pins are its build`);
    return [name, [...Object.entries(set).map(([key, value]) => `    ${key}: ${JSON.stringify(value)}`), ...reset.map(key => `    ${key}: !reset null`)]];
  }));
}

/** Any other compose project on a computer (`runs.compose_stacks`, a list of `{ directory, services }`): the same row-owned overlay
 * `engine_build.services` lays, for a stack that has no build of its own to pin. Each stack's `docker-compose.override.yml` is written
 * beside the checkout's compose file, which compose reads with it, and `docker compose up -d` recreates only the services whose
 * settings changed (no build, so a running service whose settings did not change is not touched). A service's memory is bounded
 * here as `mem_limit` and `memswap_limit` (Dec 9 2026, 5:32 PM CST: Elestio's 7.7 GB went out of memory and its site containers
 * and nginx, with no limit, were among what held it). One folder is one stack: two entries for a folder, or one for the
 * `engine_build` folder, are two writers of one file and are refused. */
export function composeStackFile(stack) {
  const { directory, services, ...extra } = stack ?? {};
  if (Object.keys(extra).length) throw new Error(`compose_stacks takes only directory and services, not ${Object.keys(extra).join(', ')}`);
  if (typeof directory !== 'string' || !/^\/[A-Za-z0-9._/-]+$/.test(directory) || directory.split('/').includes('..')) throw new Error('compose_stacks.directory takes the absolute folder of the compose project');
  if (services === null || typeof services !== 'object' || Array.isArray(services) || !Object.keys(services).length) throw new Error(`compose_stacks[${directory}].services maps each compose service name to { set, reset }`);
  const overlay = serviceOverlay(services, undefined, `compose_stacks[${directory}].services`);
  const blocks = Object.keys(services).map(name => [`  ${name}:`, ...overlay[name]].join('\n'));
  const text = `# Written from this computer's row (runs.compose_stacks). The row's own settings of each compose service it names.\nservices:\n${blocks.join('\n')}\n`;
  return { path: `${directory}/docker-compose.override.yml`, text, then: [['sh', '-c', ['set -eu', `cd ${q(directory)}`, 'docker compose up -d'].join('\n')]] };
}

/** Every file a computer's `runs` declares: { path, text, binary?, check?, then? }. A unit's drop-ins are the files it lists in
 * `drop_ins`. A unit with no `template` is one whose unit file the computer already has (a package's own); only its drop-ins and
 * files are written. The machine's own files (`machine.files`: a file that decides how a package installs) are rendered too, so
 * `differences` compares them and an apply writes one that changed: set-up writes them only when it runs, so a file added to
 * the row of a computer already set up was never written while the apply exited 0 (Nov 25 2026, 8:47 AM CST:
 * /etc/apt/apt.conf.d/99-no-automatic-reboot). */
export function renderWhatItRuns(given) {
  const runs = withSlots(given);
  const files = [];
  // A meeting point (`meeting_point`: { way, values }) runs the host half of that way row
  // (tools/reach-a-computer-with-no-open-incoming-port read-data/ways.json), the same for every computer carried to it: its files are
  // written like every other, and its commands (`then`) run, in order, after one of them changed.
  if (runs.meeting_point) {
    const way = WAYS.find(row => row.id === runs.meeting_point.way);
    if (!way) throw new Error(`meeting_point names an unknown way ${runs.meeting_point.way}`);
    const { steps } = renderMeetingPoint({ way, relay_host: { hostname: runs.meeting_point.values?.host ?? 'localhost' }, computers: [], values: runs.meeting_point.values ?? {} });
    const then = steps.filter(step => step.run).map(step => step.run);
    files.push(...steps.filter(step => step.file).map(step => ({ path: step.file.path, text: step.file.text, then })));
  }
  for (const file of runs.machine?.files ?? []) {
    if (typeof file?.path !== 'string' || !file.path.startsWith('/') || typeof file.text !== 'string') throw new Error('machine.files takes { path, text }: an absolute path and its text');
    files.push({ path: file.path, text: file.text });
  }
  if (runs.engine_build !== undefined) files.push(engineBuildFile(runs.engine_build));
  for (const stack of runs.compose_stacks ?? []) files.push(composeStackFile(stack));
  for (const unit of runs.units ?? []) {
    const where = `unit ${unit.unit}`;
    if (unit.workshop_commit !== undefined && !/^[0-9a-f]{40}$/.test(unit.workshop_commit)) throw new Error(`${where} workshop_commit must be a full commit id`);
    if (unit.template !== undefined) files.push({ path: `${SYSTEMD}/${unit.unit}`, text: fill(publishedText(unit.template, `${where} template`), withCredentials({ ...UNIT_DEFAULTS, ...unit }, where), where) });
    if (unit.settings !== undefined || unit.settings_lines !== undefined) files.push(unitSettings(unit, where));
    if (unit.script !== undefined) files.push({ path: fill('{script_file}', unit, where), text: publishedText(unit.script, `${where} script`) });
    files.push(...(unit.files ?? []));
    for (const path of unit.drop_ins ?? []) {
      const name = dropInName(path);
      files.push({ path: `${SYSTEMD}/${unit.unit}.d/${name}.conf`, text: fill(publishedText(path, `${where} drop-in`), unit, `${where} drop-in ${path}`) });
    }
  }
  // A file several units name (one script two jobs run) is one file; two different texts for one path are refused.
  const byPath = new Map();
  for (const file of files) {
    const seen = byPath.get(file.path);
    if (seen && seen.text !== file.text) throw new Error(`two units render different text at ${file.path}`);
    if (!seen) byPath.set(file.path, file);
  }
  return [...byPath.values()];
}

/** The files whose live text is not what the computer row renders: { path, reason }. Empty means the computer matches. */
export function differences(rendered, live) {
  return rendered.flatMap(file => {
    if (live[file.path] === undefined) return [{ path: file.path, reason: 'missing on the computer' }];
    return isAsRendered(file, live[file.path]) ? [] : [{ path: file.path, reason: 'differs from the computer row' }];
  });
}

/** Whether the computer's text at a rendered file's path is that file: the same bytes, or for a `.json` file that is not binary,
 * the same JSON value (objects compared whatever their key order, arrays in order). The reader of a JSON file reads its value,
 * so a key order that came from a different road to the same row (a row read through another tool, whose answer orders keys
 * its own way) is not a change, and an apply rewrites nothing for it (Nov 25 2026: differences named computer.json and
 * receiver.json of a computer that held them content-equal). `differences` and an apply's writes both ask this. */
export function isAsRendered({ path, text, binary }, liveText) {
  if (liveText === undefined) return false;
  if (liveText === text) return true;
  if (binary || !path.endsWith('.json')) return false;
  try { return isDeepStrictEqual(JSON.parse(liveText), JSON.parse(text)); } catch { return false; }
}
