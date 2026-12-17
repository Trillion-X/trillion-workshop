// apply-a-computer-row.mjs [--dry-run | --plan | --make] --targets FILE REQUEST_FILE   (the database connection string on descriptor 3)
//
// Verify the selected child's result contract and a completed response from every probe URL before a row or link write.
// Missing machine results need readback; missing final probe evidence is separate and never rolls back a verified switch.
// Changes a computer's row in its database and applies it to that computer, in one run: read the row, make the request's
// compare-and-set edits, write it back (read back equal), unpack the Workshop commit whose start-a-computer applies, probe the
// computer's public addresses while the apply runs, run the apply, and print one JSON summary. The exit code is the apply's.
//
// The request file: { computer, workshop_commit, edits: [{ at, from?, to?, remove?, add? }], links?: { folder, set: { name: target } } }.
//  - `at` is a path of dotted keys whose array steps may select an element by one of its fields, runs.units[unit=example.service].source.commit,
//    or by position, runs.units[0]. `from` is compared (deep equal) with what is at `at` before `to` is written or `remove` deletes
//    it; `add` appends its value to the array at `at` unless an equal element is there. One edit that cannot be made, a `from`
//    that does not match, a selector that matches none or several, refuses the whole request before anything is written.
//  - `links.set` names the symlinks of `links.folder` an apply carries (a site's pages folder; `{home}` in the folder or a target is this
//    computer's home): they are set after the row is
//    written, before the apply reads them, and put back as they were when the apply fails.
//  - A failed apply puts the row back to exactly what was read, by the same compare-and-set (it changes the row only while it still
//    is what this run wrote): the computer keeps serving what it served, so the row must keep saying so. The summary says
//    `row_put_back` and whether the database read back what was put. The apply's receipt says when that holds: it refused before
//    changing the computer (`apply_not_started`), or a boot check failed and its rollback put back everything it changed
//    (`put_back`, with what `rolled_back` did). A failure whose receipt says neither keeps the row for readback.
//  - The row keeps the Workshop commit its computer was last applied from, `runs.rendered_from_workshop`, written by the same
//    compare-and-set as the edits. Every unit renders from the request's commit, so a commit that is not that one or one after it
//    renders an older kit over the computer (Nov 22 2026, 6:15 AM CST: an apply from a commit made before the web server kit learned
//    to send each www name to its first name took that away for ten minutes). Such a request is refused before anything is written;
//    a commit not found here is fetched once first. A row that records no commit yet is applied and then records one.
//  - An act (a `vault_readers` entry's `act`: the tools a key may run) is only the grant written in the row. A row that gives one
//    as { derive_from } is refused before anything is written, by the place it is at: the act must be written out as its grant.
// The machine's ssh identity, known_hosts and pages folder, by the row's address, and the program that reads a held value by vault
// name are the person's own: they come from the file `--targets` names (its `machines` and `held_value_reader`), laid over the
// defaults of read-data/apply-a-computer-row.json (the SQL process, the probe's timings). A shared tool names no one's machine. The row is read and written by the SQL
// tool's own process (the connection string on its descriptor 3). Values the row's units name by vault name are handed to the apply on
// descriptor 5, as start-a-computer takes them; none is in argv, a file or the summary. `--dry-run` stops after the edits and the commit
// check, says what the check found, and writes nothing. `--plan` goes further and still writes nothing: it renders the edited row
// at the request's commit and runs the computer's own apply steps through start-a-computer's readsOnly runner, so the summary says
// which files the apply would write, which units it would restart, what it would remove and every changing command, none sent.
// `--make` reads the row and prints the request the file wants with each `to` and `remove` edit's `from` filled from the row as it is
// now (requestFromRow), so the request a window runs was checked against the live row when it was made; it writes nothing.
// One apply of a row at a time: a run holds the row (an advisory lock on a database session of its own, do-work/hold-a-computer-row.mjs)
// from before it reads it until after its last write-back, and a second run of the same row is refused at once with who holds it and
// since when (exit 3). A dry run takes no hold.
import { spawn, execFile } from 'node:child_process';
import { resolve4 } from 'node:dns/promises';
import { closeSync, createReadStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { createRequire } from 'node:module';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { engineScopeForEdit, engineScopeSiteFile, prebuiltStore, readEngineScope, repositoryCache, ROW_ENGINE_SCOPE_PROTOCOL, ROW_ENGINE_PREBUILT_PROTOCOL } from './start-a-computer.mjs';
import { withSlots } from './render-what-a-computer-runs.mjs';
import { WORKSHOP_REPOSITORY, gitEnvironment } from './contained-source.mjs';
import { holdComputerRow } from './hold-a-computer-row.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const run = promisify(execFile);
const refused = message => Object.assign(new Error(message), { exit: 2 });
const COMMIT = /^[0-9a-f]{40}$/;
const APPLY_PROTOCOL = 1;
const SWITCH_UNCONFIRMED = 5;
const PROBE_EVIDENCE_UNCONFIRMED = 7;

function confirmedApplyExit({ exit, receipt } = {}) {
  if (receipt?.row_apply_protocol === APPLY_PROTOCOL) {
    if (exit === SWITCH_UNCONFIRMED && isObject(receipt.slot_switch_unconfirmed)) return exit;
    const failed = exit === 1 || exit === 2;
    if (failed && receipt.apply_not_started === true && typeof receipt.error === 'string') return exit;
    if (failed && receipt.put_back === true && Array.isArray(receipt.apply_checked) && isObject(receipt.rolled_back) &&
        Array.isArray(receipt.rolled_back.restored) && !Object.hasOwn(receipt.rolled_back, 'failed') && typeof receipt.error === 'string') return exit;
    const stopped = receipt.slot_not_switched;
    if ((exit === 1 || exit === 2) && stopped?.candidate_stopped === true &&
        typeof stopped.incumbent === 'string' && typeof stopped.candidate === 'string' && stopped.incumbent !== stopped.candidate) return exit;
    const validUnits = !Object.hasOwn(receipt, 'error') && Array.isArray(receipt.written) && receipt.written.every(path => typeof path === 'string') &&
      Array.isArray(receipt.restarted) && receipt.restarted.every(unit => typeof unit === 'string');
    const validNames = receipt.names === undefined || (Array.isArray(receipt.names) && receipt.names.every(isObject));
    if (validUnits && validNames && (receipt.names_unconfirmed === undefined || typeof receipt.names_unconfirmed === 'string')) {
      const namesPending = receipt.names_unconfirmed !== undefined || (receipt.names ?? []).some(name => name.unanswered);
      if (exit === (namesPending ? 4 : 0)) return exit;
    }
  }
  throw Object.assign(new Error(`the apply ${Number.isInteger(exit) ? `exited ${exit}` : 'did not report an exit'} without a matching machine result.`), {
    exit: exit || 1, child_exit: exit,
  });
}

/** A path of the DATA: `{home}` is the home of whoever runs this, read at run time. */
const placed = (path, tokens = {}) => Object.entries({ home: homedir(), ...tokens }).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, value), path);

/** The steps of a path: `{ key }`, or `{ key, field, value }` / `{ key, index }` when the key's array is entered by selector. */
export function parsePath(at) {
  if (typeof at !== 'string' || !at) throw refused('an edit needs `at`, the path it changes.');
  const steps = [];
  let i = 0;
  while (i < at.length) {
    let j = i;
    while (j < at.length && at[j] !== '.' && at[j] !== '[') j++;
    const step = { key: at.slice(i, j) };
    if (!step.key) throw refused(`"${at}" has an empty step at character ${i}.`);
    if (at[j] === '[') {
      const close = at.indexOf(']', j);
      const inner = close < 0 ? '' : at.slice(j + 1, close);
      const equals = inner.indexOf('=');
      if (/^\d+$/.test(inner)) step.index = Number(inner);
      else if (equals > 0) Object.assign(step, { field: inner.slice(0, equals), value: inner.slice(equals + 1) });
      else throw refused(`"${at}" has a selector that is neither [field=value] nor [position].`);
      j = close + 1;
    }
    steps.push(step);
    if (j < at.length) {
      if (at[j] !== '.' || j + 1 >= at.length) throw refused(`"${at}" has a misplaced "${at[j]}" at character ${j}.`);
      j++;
    }
    i = j;
  }
  return steps;
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Where `at` is in `root`: the object or array that holds it, its key there, and whether it is there. */
function locate(root, at) {
  const steps = parsePath(at);
  let container = root;
  for (const [position, step] of steps.entries()) {
    const last = position === steps.length - 1;
    if (!isObject(container)) throw refused(`${at}: ${step.key} is not under an object.`);
    if (step.field === undefined && step.index === undefined) {
      if (last) return { container, key: step.key, found: Object.hasOwn(container, step.key) };
      if (!Object.hasOwn(container, step.key)) throw refused(`${at}: no ${step.key} to enter.`);
      container = container[step.key];
      continue;
    }
    const list = container[step.key];
    if (!Array.isArray(list)) throw refused(`${at}: ${step.key} is not an array.`);
    const matches = step.index !== undefined ? (step.index < list.length ? [step.index] : [])
      : list.flatMap((element, index) => (isObject(element) && String(element[step.field]) === step.value ? [index] : []));
    if (matches.length > 1) throw refused(`${at}: ${step.field}=${step.value} matches ${matches.length} elements of ${step.key}; name one.`);
    if (!matches.length) {
      if (last) return { container: list, key: -1, found: false };
      throw refused(`${at}: no element of ${step.key} has ${step.field}=${step.value}.`);
    }
    if (last) return { container: list, key: matches[0], found: true };
    container = list[matches[0]];
  }
  throw refused(`${at} names no path.`);
}

const operationOf = (edit, where) => {
  if (!isObject(edit)) throw refused(`${where} is no edit object.`);
  const named = ['to', 'remove', 'add'].filter(name => Object.hasOwn(edit, name));
  if (named.length !== 1) throw refused(`${where} needs exactly one of to, remove, add.`);
  if (named[0] === 'remove' && edit.remove !== true) throw refused(`${where} remove is true.`);
  if (named[0] === 'add' && Object.hasOwn(edit, 'from')) throw refused(`${where} add checks nothing with from; it appends only when absent.`);
  return named[0];
};

/**
 * `row` with every edit made, in order, and what each changed ({ at, op, before, after }). `row` itself is not touched. An edit that
 * cannot be made, or whose `from` is not what is there, throws: nothing is half-applied.
 */
export function applyEdits(row, edits) {
  const edited = structuredClone(row), changes = [];
  for (const [index, edit] of edits.entries()) {
    const where = `edits[${index}] (${edit?.at})`;
    const op = operationOf(edit, where);
    const { container, key, found } = locate(edited, edit.at);
    const before = found ? structuredClone(container[key]) : undefined;
    if (Object.hasOwn(edit, 'from') && !isDeepStrictEqual(before, edit.from)) {
      throw refused(`${where}: it holds ${before === undefined ? 'nothing' : JSON.stringify(before)}, not ${JSON.stringify(edit.from)}. The row changed or the request is stale; nothing was written.`);
    }
    if (op === 'to') {
      if (!found && Array.isArray(container)) throw refused(`${where}: no element is there to replace.`);
      container[key] = structuredClone(edit.to);
    } else if (op === 'remove') {
      if (!found) throw refused(`${where}: nothing is there to remove.`);
      if (Array.isArray(container)) container.splice(key, 1); else delete container[key];
    } else {
      if (!found || !Array.isArray(container[key])) throw refused(`${where}: add needs an array there.`);
      if (!container[key].some(element => isDeepStrictEqual(element, edit.add))) container[key].push(structuredClone(edit.add));
    }
    changes.push({ at: edit.at, op, before, after: op === 'remove' ? undefined : structuredClone(container[key]) });
  }
  if (edited.name !== row.name) throw refused('an edit changed the row name; a rename is not an apply.');
  if (!isObject(edited.runs)) throw refused('the edited row has no runs object.');
  return { row: edited, changes };
}

/**
 * A request made from what its author wants and the row as it is now: each `to` or `remove` edit that names no `from` gets the value
 * there now (after the edits before it), so the apply refuses it if the row moves between this read and its own. An `add` checks
 * nothing (applyEdits). The edits are made once here too, so one that cannot be made is refused now, not at the window.
 */
export function requestFromRow(row, { computer, workshop_commit, edits, ...rest }) {
  const filled = [];
  for (const [index, edit] of (edits ?? []).entries()) {
    const op = operationOf(edit, `edits[${index}] (${edit?.at})`);
    if (op === 'add' || Object.hasOwn(edit, 'from')) { filled.push(edit); continue; }
    const { row: before } = applyEdits(row, filled);
    const { container, key, found } = locate(before, edit.at);
    filled.push({ at: edit.at, ...(found ? { from: structuredClone(container[key]) } : {}), ...(op === 'to' ? { to: edit.to } : { remove: true }) });
  }
  applyEdits(row, filled);
  // The request as its author would write it: checked as the apply checks it, and handed back unnormalized, so it reads the same.
  const request = { computer, workshop_commit, edits: filled, ...rest };
  checkRequest(request);
  return request;
}

/** Set the links and return their undo. If installation fails partway through, undo the links already set. */
export function setLinks(folder, set) {
  const readTarget = path => {
    try { return readlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
  };
  const changes = Object.entries(set).map(([name, to]) => {
    const path = join(folder, name);
    return { path, from: readTarget(path), to };
  }).filter(({ from, to }) => from !== to);
  const remove = path => { try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; } };
  const point = (path, target) => {
    const staged = `${path}.apply-${process.pid}`;
    symlinkSync(target, staged);
    try { renameSync(staged, path); } catch (error) { remove(staged); throw error; }
  };
  const installed = [];
  const put = () => {
    const errors = [];
    for (const { path, from, to } of installed) {
      try {
        const current = readTarget(path);
        if (current === from) continue;
        if (current !== to) throw new Error(`${path} changed since this run set it`);
        if (from === null) remove(path); else point(path, from);
      } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join('; '));
  };
  try {
    for (const change of changes) {
      point(change.path, change.to);
      installed.push(change);
    }
  } catch (error) {
    try { put(); } catch (restoreError) { throw new Error(`${error.message}; could not restore links: ${restoreError.message}`, { cause: error }); }
    throw error;
  }
  return put;
}

/** The host names a row says it answers (`host_name`, `host`, `hosts`, `accepts_hosts` anywhere in it), in the order found. An IP
 *  address or a .localhost name is never one (Nov 24 2026: a unit's internal host 127.0.0.1 became a probe URL and the apply refused),
 *  and neither is a `host` named beside a `port` that is not 80 or 443: that is a target the row reaches (a database), not a page it
 *  serves (Nov 25 2026, 10:55 AM CST: an engine's report.private_targets {host, port: 5432} became a probe URL; the name answered
 *  Elestio's self-signed default once another pipeline was made, and the apply refused before writing anything). */
export function hostsOf(row) {
  const found = [];
  const walk = value => {
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (!isObject(value)) return;
    const reached = value.port !== undefined && ![80, 443, '80', '443'].includes(value.port);
    for (const [key, inner] of Object.entries(value)) {
      if (['host_name', 'host'].includes(key) && typeof inner === 'string') { if (!reached) found.push(inner); }
      else if (['hosts', 'accepts_hosts'].includes(key) && Array.isArray(inner)) found.push(...inner.filter(host => typeof host === 'string'));
      else walk(inner);
    }
  };
  walk(row);
  return [...new Set(found.filter(host => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) && !isIP(host) && !host.endsWith('.localhost')))];
}


/** A scoped engine probe uses the existing front door's exact engine route and slot pool, never its root redirect. */
export function engineProbeOf(row, scope) {
  const units = row.runs.units;
  const engines = units.filter(unit => unit.unit === scope.unit);
  if (engines.length !== 1) throw refused('the engine probe needs its one declared engine.');
  const engine = engines[0], slots = withSlots({ units: [engine] }).units;
  const listen = slots.map(slot => slot.health_listen).sort();
  const accepted = (engine.settings?.doors ?? []).flatMap(door => door.accepts_hosts ?? []);
  const path = '/.well-known/oauth-protected-resource';
  const doors = units.filter(unit => unit.prepare === 'tools/keep-a-caddy-front-door-on-a-computer/prepare-a-caddy-site.mjs' &&
    Array.isArray(unit.site?.pools?.engine?.listen) && isDeepStrictEqual([...unit.site.pools.engine.listen].sort(), listen) &&
    ((unit.site.site_file === 'single-name-front-door' &&
      unit.site.engine_routes?.includes('tools/keep-an-engine-on-a-computer/caddy-route-engine.caddy') &&
      unit.site.engine_paths?.includes(path)) || unit.site.site_file === 'each-name-its-own-folder'));
  if (doors.length !== 1 || listen.length !== 2 || new Set(listen).size !== 2) {
    throw refused('the engine probe needs one declared front door with the exact engine pool and metadata path.');
  }
  const { site } = doors[0];
  const carried = site.site_file === 'each-name-its-own-folder';
  const host = carried ? carrierHost(row, site) : site.door_host;
  if (typeof host !== 'string' || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || !accepted.includes(host)) {
    throw refused('the engine probe host must be a public name the selected engine accepts.');
  }
  return { url: `https://${host}${path}`, expectedResource: `https://${host}/mcp`, ...(carried && { pin: row.name }) };
}

function carrierHost(row, site) {
  const carriers = row.runs.units.filter(u => u.template === 'tools/reach-a-computer-with-no-open-incoming-port/on-a-computer/carry-a-computer.service');
  const [carrier] = carriers;
  const files = carrier?.files?.filter(file => carrier.settings_file && file.path === carrier.settings_file);
  if (carriers.length !== 1 || files?.length !== 1) throw refused('the engine probe needs one carrier and its settings file.');
  let settings;
  try { settings = JSON.parse(files[0].text); } catch { throw refused('the carrier settings must be JSON.'); }
  const doors = site.inner_doors?.filter(door => door.pool === 'engine');
  const port = settings?.local_port;
  if (typeof row.name !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(row.name) || settings?.computer_id !== row.name ||
      settings.way?.transport_kind !== 'reverse_tunnel' || !Number.isInteger(port) || port < 1 || port > 65535 ||
      doors?.length !== 1 || doors[0].listen !== `127.0.0.1:${port}`) {
    throw refused('the carrier must name this computer and its one loopback engine door.');
  }
  return settings.relay_host?.hostname;
}

// Gateway metadata alone cannot prove that the computer behind the tunnel answered.
async function checkCarrier(probe, deps, siteSetting) {
  if (!probe?.pin) return;
  try {
    const { cli, app_host } = JSON.parse(siteSetting);
    const { origin, hostname } = new URL(probe.url);
    if (app_host !== hostname || typeof cli !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(cli)) throw refused('invalid site command or origin');
    const answer = await deps.readPinnedTools(origin, probe.pin, cli);
    if (Array.isArray(answer?.tools) && answer.tools.length === 1 && typeof answer.tools[0]?.id === 'string' && answer.tools[0].id) return;
  } catch { /* Keep command output out of the receipt. */ }
  throw refused('the pinned carrier read did not confirm the engine.');
}

/** The vault names a row's units and names ask for: sealed secrets, credentials, a source's key and a name provider's key. A
 *  credential that says `held_on: "computer"` is read on the computer from its own vault, so it is never asked of the reader here. */
export function heldNamesOf(row) {
  const names = [];
  for (const unit of row.runs.units ?? []) {
    names.push(unit.secret_vault_key, unit.source?.credential, ...(unit.credentials ?? []).filter(credential => credential.held_on === undefined).map(credential => credential.vault_key));
  }
  names.push(...(row.runs.names ?? []).map(name => name.provider?.vault_key));
  return [...new Set(names.filter(name => typeof name === 'string' && name))];
}

/** Refuses a row that gives an act as { derive_from }: an act is only the grant the row writes out, never made by the apply. */
export function refuseDerivedActs(row) {
  const found = [];
  const walk = (value, path) => {
    if (Array.isArray(value)) return value.forEach((item, i) => walk(item, [...path, i]));
    if (!isObject(value)) return;
    if (isObject(value.act) && value.act.derive_from !== undefined) found.push([...path, 'act'].join('.'));
    for (const [key, item] of Object.entries(value)) if (key !== 'act') walk(item, [...path, key]);
  };
  walk(row.runs, ['runs']);
  if (found.length) throw refused(`${found.join(', ')} ${found.length === 1 ? 'gives' : 'give'} the act as { derive_from }: an act is only the grant written in the row, so write it out ({ tools, ... }) in place of derive_from.`);
}

const timeOf = ms => new Date(ms).toLocaleTimeString('en-US', { timeZoneName: 'short' });

/** The request, checked: every field it may carry and nothing the program would have to guess. */
export function checkRequest(request) {
  if (!isObject(request)) throw refused('the request is one JSON object.');
  const unknown = Object.keys(request).find(key => !['computer', 'workshop_commit', 'edits', 'links', 'scope'].includes(key));
  if (unknown) throw refused(`unknown apply request field: ${unknown}.`);
  const scope = Object.hasOwn(request, 'scope') ? readEngineScope(request.scope) : undefined;
  if (scope && Object.hasOwn(request, 'links')) throw refused('the engine scope does not accept page links.');
  if (typeof request.computer !== 'string' || !request.computer) throw refused('the request needs `computer`, the row name.');
  if (!COMMIT.test(request.workshop_commit ?? '')) throw refused('the request needs `workshop_commit`, a full commit id.');
  if (request.edits !== undefined && !Array.isArray(request.edits)) throw refused('`edits` is an array.');
  const links = request.links;
  if (links !== undefined && (!isObject(links) || typeof links.folder !== 'string' || !isObject(links.set) || Object.values(links.set).some(target => typeof target !== 'string'))) {
    throw refused('`links` is { folder, set: { name: target } }.');
  }
  if (links && Object.keys(links.set).some(name => !name || name.includes('/'))) throw refused('a link name is one folder entry, with no "/".');
  return { computer: request.computer, workshop_commit: request.workshop_commit, edits: request.edits ?? [], links, scope };
}

/**
 * One whole run. `deps` is everything outside the program's own logic: `store` (read(name) answers { computer, siteSetting, rowVersion },
 * write(name, computer) answers { read_back_equal }), `targets` (read-data/apply-a-computer-row.json), `heldValues(names)`,
 * `archive(commit, folder)`, `runFolder(name)`, `startProbe({ tree, urls, log })` (answers `stop()`), `runApply({ tree, requestFile, held, out, err })`
 * (answers the exit code), `addressesOf(host)` (a fresh lookup of a name's addresses), `isAncestor(older, newer)` (true, false, or
 * null when either commit is not known even after one fetch), `sleep(ms)`, `now()`, and `holdRow(name)` (do-work/hold-a-computer-row.mjs:
 * the row held from before it is read until after its last write-back, or a refusal naming who holds it; a dry run takes none).
 */
export async function applyARow(rawRequest, { dryRun = false, plan = false, differences = false, stagePrebuilt = false }, deps) {
  const request = checkRequest(rawRequest);
  if ([dryRun, plan, differences].filter(Boolean).length > 1) throw refused('Choose one read-only row operation.');
  if (stagePrebuilt && (dryRun || plan || differences || !request.scope || typeof deps.holdRow !== 'function')) throw refused('--stage-prebuilt requires a real engine-slot apply with its row hold.');
  // A plan holds no row and writes none: the edited row is rendered and the computer's apply steps run reading only.
  if (plan || differences) return applyHeld(request, { plan, differences }, deps, null);
  if (dryRun || !deps.holdRow) return applyHeld(request, { dryRun }, deps, null);
  const hold = await deps.holdRow(request.computer);
  try { return await applyHeld(request, { dryRun, stagePrebuilt }, deps, hold); } finally { await hold.release(); }
}

/** The run of one request, with the row held (`hold`, null for a dry run, which writes nothing). */
async function applyHeld(request, { dryRun, plan, differences, stagePrebuilt }, deps, hold) {
  const { computer, siteSetting, rowVersion } = await deps.store.read(request.computer);
  const { row, changes } = applyEdits(computer, request.edits);
  refuseDerivedActs(row);
  const scope = request.scope ? engineScopeForEdit(computer, row, request.scope) : undefined;
  const engineProbe = scope ? engineProbeOf(row, scope) : undefined;
  const machine = deps.targets.machines?.[row.address];
  if (!machine) throw refused(`${row.name} is at ${row.address}, which the targets file names no ssh identity for.`);
  const workshopCheck = await checkWorkshopCommit(computer, request.workshop_commit, deps.isAncestor);
  await checkPinsAreTheirRepositories(row, deps);
  if (dryRun) return { code: 0, summary: { dry_run: true, computer: row.name, workshop_check: workshopCheck, changes, ...(scope && { scope: scope.unit, renderer: request.workshop_commit }) } };

  if (!plan && !differences) await checkCarrier(engineProbe, deps, siteSetting);
  if (!scope) row.runs.rendered_from_workshop = request.workshop_commit;
  const held = scope ? {} : await deps.heldValues(heldNamesOf(row));
  const changed = !isDeepStrictEqual(row, computer);

  const siteFile = scope ? engineScopeSiteFile(row, scope) : (row.runs.units ?? []).map(unit => unit.parts?.['/settings/site']?.file).find(Boolean);
  if (scope && siteFile) {
    let owned;
    try { if (typeof siteSetting === 'string') owned = JSON.parse(siteSetting); } catch { /* no readable site setting */ }
    if (!isObject(owned)) throw refused('the selected engine needs the owner’s site setting from the same row-store read.');
  }
  const log = deps.runFolder(row.name);
  const rowFolder = join(log, 'row'), tree = join(log, 'tree');
  mkdirSync(rowFolder, { recursive: true });
  writeFileSync(join(rowFolder, 'computer.json'), `${JSON.stringify(row, null, 1)}\n`);
  if (siteFile && siteSetting) {
    mkdirSync(dirname(join(rowFolder, siteFile)), { recursive: true });
    writeFileSync(join(rowFolder, siteFile), `${siteSetting}\n`);
  }
  await deps.archive(request.workshop_commit, tree);
  const renderer = await deps.checkApplyProtocol(tree, scope, { stagePrebuilt });
  if (stagePrebuilt && (renderer.ROW_ENGINE_PREBUILT_PROTOCOL !== ROW_ENGINE_PREBUILT_PROTOCOL || typeof renderer.prepareScopedEngine !== 'function' || typeof hold?.beginEffects !== 'function')) {
    throw refused('the selected owner and renderer do not support held prebuilt preparation; no changes were made.');
  }
  const applyRequest = join(log, 'request.json');
  const childRequest = {
    machine: { address: row.address },
    ssh: { known_hosts: placed(machine.ssh.known_hosts), identity_file: placed(machine.ssh.identity_file) },
    computer_row_file: join(rowFolder, 'computer.json'),
    ...(scope ? { scope } : machine.pages_folder && { pages_folder: placed(machine.pages_folder) }),
  };
  const writeRequest = () => writeFileSync(applyRequest, `${JSON.stringify(childRequest, null, 1)}\n`);
  writeRequest();

  if (scope && (plan || differences)) {
    if (typeof renderer.planScopedEngine !== 'function') throw refused('the selected Workshop commit cannot plan a scoped release.');
    const report = await renderer.planScopedEngine(renderer.readRequest(applyRequest));
    if (report?.read_only !== true || !Array.isArray(report.differences)) throw refused('the scoped plan did not return its read-only observations.');
    return { code: 0, summary: { ...(plan ? { plan } : { operation: 'differences' }), computer: row.name,
      workshop_check: workshopCheck, changes, ...report, log_folder: log } };
  }
  if (differences) {
    if (typeof renderer.computerRowDifferences !== 'function') throw refused('the selected Workshop commit cannot read computer-row differences.');
    const report = await deps.runApply({ tree, requestFile: applyRequest, held, out: join(log, 'differences.out'), err: join(log, 'differences.err'), operation: 'differences' });
    if (report.exit !== 0 || !isObject(report.receipt) || !Array.isArray(report.receipt.differences)) throw new Error(`the differences read did not finish (exit ${report.exit}); logs are in ${log}.`);
    return { code: 0, summary: { operation: 'differences', read_only: true, computer: row.name, workshop_check: workshopCheck, changes, ...report.receipt, log_folder: log } };
  }
  if (plan) {
    if (typeof renderer.computerRowPlan !== 'function') throw refused('the selected Workshop commit cannot plan an apply.');
    const report = await deps.runApply({ tree, requestFile: applyRequest, held, out: join(log, 'plan.out'), err: join(log, 'plan.err'), operation: 'plan' });
    if (report.exit !== 0 || !isObject(report.receipt)) throw new Error(`the plan did not finish (exit ${report.exit}); logs are in ${log}.`);
    return { code: report.receipt.refused ? 1 : 0, summary: { plan: true, computer: row.name, workshop_check: workshopCheck, changes, ...report.receipt, log_folder: log } };
  }
  const preparation = stagePrebuilt ? await renderer.prepareScopedEngine(renderer.readRequest(applyRequest)) : undefined;
  if (preparation) { childRequest.prebuilt_preparation = preparation; writeRequest(); }
  const preflight = scope ? await renderer.checkScopedEngine(renderer.readRequest(applyRequest)) : undefined;
  const hosts = hostsOf(row).slice(0, deps.targets.probe?.max_urls ?? 6);
  const urls = engineProbe ? [engineProbe.url] : hosts.length ? hosts.map(host => `https://${host}/`) : [`https://${row.address}/`];
  // The probe's 20 requests a second prove no downtime while something is restarted. An apply the computer's own plan (reads only,
  // a superset of what the apply does) says restarts and removes nothing is asked at `quiet_every_ms` (1000), not every 50 ms: on
  // Nov 30 2026 13 applies that restarted nothing sent 2,300 to 3,300 requests each (about 35,000 to the sites in one evening).
  let everyMs;
  if (!scope && typeof renderer?.computerRowPlan === 'function') {
    const planned = await deps.runApply({ tree, requestFile: applyRequest, held, out: join(log, 'plan.out'), err: join(log, 'plan.err'), operation: 'plan' }).catch(() => null);
    const receipt = planned?.exit === 0 ? planned.receipt : undefined;
    // A slot switch is a start too: the plan names it in `switched`, never as a restart (the same list the apply's receipt holds).
    if (isObject(receipt) && !receipt.refused && Array.isArray(receipt.restarted) && !receipt.restarted.length && Array.isArray(receipt.removed) && !receipt.removed.length && !receipt.switched?.length) everyMs = deps.targets.probe?.quiet_every_ms ?? 1000;
  }
  const started = deps.now();
  const probe = await deps.startProbe({ tree, urls, log: join(log, 'probe-requests.jsonl'), deadlineMs: deps.targets.probe?.startup_deadline_ms, ...(everyMs && { everyMs }), ...(engineProbe && { expectedResource: engineProbe.expectedResource }) });
  if (typeof probe?.stop !== 'function') throw refused('the apply probe did not confirm startup; no row was written.');
  let written = false, rowWriteAttempted = false, applyStarted = false, put, code, ended, probed, putBack, failure, probeFailure, engineProof, refusal, childReport, holdLoss;
  const problems = [];
  try {
    if (stagePrebuilt) await hold.beginEffects();
    else await hold?.check();
    // A retaken hold can hide a write during the gap, even when the same values were written back.
    if (hold?.retaken?.length) {
      const { computer: currentComputer, rowVersion: currentVersion } = await deps.store.read(row.name);
      if (currentVersion !== rowVersion || !isDeepStrictEqual(currentComputer, computer)) {
        const gaps = hold.retaken.map(({ lost_at, cause, retaken_at }) => `lost at ${lost_at} (${cause}), taken back at ${retaken_at}`).join('; ');
        throw refused(`the ${row.name} row changed while the hold was lost (${gaps}); nothing was written or applied. Read it again and redo the edit.`);
      }
    }
    if (stagePrebuilt && !isDeepStrictEqual(preflight, await renderer.checkScopedEngine(renderer.readRequest(applyRequest)))) {
      throw refused('the scoped preparation changed before the row compare-and-set; nothing was written or applied.');
    }
    if (stagePrebuilt) await hold.check();
    rowWriteAttempted = changed;
    written = changed && (await deps.store.write(row.name, row)).read_back_equal === true;
    if (changed && !written) throw new Error('the database did not read back what was written; no apply was run.');
    if (request.links) put = setLinks(placed(request.links.folder), Object.fromEntries(Object.entries(request.links.set).map(([name, target]) => [name, placed(target)])));
    if (stagePrebuilt) await hold.check();
    applyStarted = true;
    const report = await deps.runApply({ tree, requestFile: applyRequest, held, out: join(log, 'apply.out'), err: join(log, 'apply.err') });
    childReport = report;
    const verified = confirmedApplyExit(report);
    if (scope) {
      if (verified === 0) {
        engineProof = report.receipt.engine_scope;
        const { candidate } = engineProof ?? {};
        if (engineProof?.unit !== scope.unit || !isDeepStrictEqual(engineProof.incumbent, preflight.incumbent) ||
            candidate?.unit !== preflight.candidate.unit || candidate.commit !== preflight.candidate.commit || candidate.blake3 !== preflight.candidate.blake3 ||
            !Number.isSafeInteger(candidate.pid) || candidate.pid < 1 || !/^(?!0{32}$)[0-9a-f]{32}$/.test(candidate.invocation) ||
            report.receipt.written.length || report.receipt.restarted.length ||
            (stagePrebuilt && !isDeepStrictEqual(engineProof.prebuilt_preparation, preparation))) throw new Error('the scoped apply did not return its exact engine readback.');
      } else if (verified === 1 || verified === 2) {
        if (report.receipt.apply_not_started === true) {
          if (stagePrebuilt && !isDeepStrictEqual(report.receipt.prebuilt_retained, preparation)) throw new Error('the staged pre-start refusal does not prove the captured incumbent and retained standby selection.');
        } else {
          const stopped = report.receipt.slot_not_switched;
          if (stopped?.incumbent !== preflight.incumbent.unit || stopped?.candidate !== preflight.candidate.unit ||
              (stagePrebuilt && !isDeepStrictEqual(stopped.prebuilt_restored, preparation))) throw new Error('the scoped refusal does not prove the preflight slots and restored standby selection.');
        }
      } else if (verified !== SWITCH_UNCONFIRMED) throw new Error('the scoped apply returned an unrelated result.');
    }
    code = verified;
    if (stagePrebuilt) await hold.check();
    if ((code === 1 || code === 2) && (report.receipt.apply_not_started === true || report.receipt.put_back === true)) {
      refusal = { apply_error: report.receipt.error, ...(report.receipt.apply_not_started === true ? { apply_not_started: true } : { rolled_back: report.receipt.rolled_back }) };
    }
  } catch (error) {
    failure = error;
    if (error?.apply_not_started === true) applyStarted = false;
    holdLoss = stagePrebuilt && (hold.effectsLost || (error.row_hold_lost_after_effects && error.hold_loss));
    if (holdLoss && written) problems.push(`The row hold was lost after effects began; the row and links were retained for readback, without reacquisition or replay. Logs are in ${log}.`);
    else if (applyStarted && code === undefined) problems.push(`The apply outcome is unknown; the row and links were not put back. Read back the machine before retrying; logs are in ${log}.`);
  } finally {
    ended = deps.now();
    if (stagePrebuilt) {
      try { await hold.check(); } catch (error) { holdLoss = hold.effectsLost || error.hold_loss; failure ??= error; }
    }
    if (!holdLoss && (!applyStarted || code === 1 || code === 2)) {
      try { put?.(); } catch (error) { problems.push(`Links were not all put back: ${error.message}`); }
      if (written) {
        try {
          const { read_back_equal } = await deps.store.write(row.name, computer);
          putBack = { row_put_back: read_back_equal };
        } catch (error) { putBack = { row_put_back: false, row_put_back_error: error.message }; }
      }
    }
    try { if (applyStarted) await deps.sleep(deps.targets.probe?.stop_after_ms ?? 0); }
    catch (error) { probeFailure = `The probe's after-apply wait failed: ${error.message}`; }
    try {
      probed = await probe.stop({ after: ended });
      if (applyStarted) await checkCarrier(engineProbe, deps, siteSetting);
      if (!completeProbeSummary(probed)) throw new Error('the probe did not report complete measurement totals.');
      if (engineProbe && (probed.ok !== probed.sent || probed.failed || probed.retried || probed.resource_checked !== probed.sent)) {
        probeFailure = 'The engine probe window was not clean: every dispatched request must report matching resource metadata, without a failure or retry.';
      }
    } catch (error) { probeFailure = [probeFailure, error.message].filter(Boolean).join(' '); }
    if (stagePrebuilt) {
      try { await hold.check(); } catch (error) { holdLoss = hold.effectsLost || error.hold_loss; failure ??= error; }
    }
  }
  if (holdLoss && written && !problems.some(problem => problem.startsWith('The row hold'))) problems.push(`The row hold was lost after effects began; read back the retained row and any child result before retrying. Logs are in ${log}.`);
  if (stagePrebuilt && rowWriteAttempted && !written) problems.push(`The row write was not confirmed; no apply was launched. Read back the row before retrying; logs are in ${log}.`);
  if (failure || problems.length) {
    if (!problems.length) throw Object.assign(failure, { ...(!written && !applyStarted && { apply_not_started: true }) });
    throw Object.assign(new Error([failure?.message, ...problems].filter(Boolean).join(' '), { cause: failure }), {
      exit: failure?.exit ?? (code || 1),
      ...(holdLoss && written ? { apply_outcome: 'row_hold_lost_after_effects', row_hold_loss: holdLoss, row_written: written, row_put_back: putBack?.row_put_back, child_exit: childReport?.exit, child_receipt: childReport?.receipt, log_folder: log }
        : stagePrebuilt && rowWriteAttempted && !written ? { apply_outcome: 'row_write_unconfirmed', apply_not_started: true, log_folder: log }
          : applyStarted && code === undefined && { apply_outcome: 'unknown_needs_readback', child_exit: failure?.child_exit, log_folder: log }),
    });
  }
  // Each address is judged by what it did before and after the apply. One that answered before and not after was taken away by the
  // apply, and one the edits add that does not answer after was not brought up: either puts the row back and applies it again. One
  // the old row already named that answered neither before nor after is a finding, never a pass. (Dec 17 2026.)
  const downBefore = new Set(probe.down_before ?? []);
  let addresses;
  if (!scope && code === 0 && completeProbeSummary(probed)) {
    const asked = probe.urls ?? urls; // the addresses the probe itself asked
    const answered = new Set(probed.answered_after ?? asked);
    const oldHosts = hostsOf(computer);
    const before = new Set(oldHosts.length ? oldHosts.map(host => `https://${host}/`) : [`https://${computer.address}/`]);
    addresses = {
      down_before: asked.filter(url => downBefore.has(url)),
      brought_up: asked.filter(url => downBefore.has(url) && answered.has(url)),
      taken_down: asked.filter(url => !downBefore.has(url) && !answered.has(url)),
      not_brought_up: asked.filter(url => downBefore.has(url) && !before.has(url) && !answered.has(url)),
      still_down: asked.filter(url => downBefore.has(url) && before.has(url) && !answered.has(url)),
    };
    if (addresses.taken_down.length || addresses.not_brought_up.length) {
      const broken = [...addresses.taken_down, ...addresses.not_brought_up];
      writeFileSync(join(rowFolder, 'computer.json'), `${JSON.stringify(computer, null, 1)}\n`);
      let reapplied;
      try {
        putBack = { row_put_back: written ? (await deps.store.write(row.name, computer)).read_back_equal === true : true };
        const report = await deps.runApply({ tree, requestFile: applyRequest, held, out: join(log, 'put-back.out'), err: join(log, 'put-back.err') });
        reapplied = { exit: report.exit };
      } catch (error) { reapplied = { error: error.message }; }
      code = 1;
      refusal = { apply_error: `after the apply these addresses did not answer: ${broken.join(', ')}; the row was put back and applied again`, put_back_apply: reapplied };
    } else if (addresses.still_down.length) probeFailure = [probeFailure, `These addresses answered neither before nor after the apply: ${addresses.still_down.join(', ')}.`].filter(Boolean).join(' ');
  }
  const { failures, slow_requests, answered_after, ...totals } = completeProbeSummary(probed) ? probed : {};
  const elsewhere = !scope && code === 0 && !probeFailure ? await namesAnsweringElsewhere(row, deps.addressesOf) : [];
  return {
    code: elsewhere.length ? 6 : code || (probeFailure ? PROBE_EVIDENCE_UNCONFIRMED : 0),
    summary: {
      computer: row.name, workshop_commit: request.workshop_commit, workshop_check: workshopCheck, row_written: written, ...putBack, ...refusal,
      ...(hold && { row_held_since: hold.holder.since }),
      ...(hold?.retaken?.length && { row_hold_retaken: hold.retaken }),
      started: timeOf(started), ended: timeOf(ended), apply_exit: code,
      ...(code === SWITCH_UNCONFIRMED && { apply_outcome: 'slot_switch_unconfirmed' }),
      ...(request.links && { links: code === 1 || code === 2 ? 'put back' : 'set' }),
      ...(elsewhere.length && { names_answering_elsewhere: elsewhere }),
      ...(probeFailure && { probe_outcome: 'evidence_unconfirmed', probe_error: probeFailure }),
      ...(scope && { unit: scope.unit, renderer: request.workshop_commit, last_whole_render: row.runs.rendered_from_workshop, engine_scope: engineProof }),
      ...(preparation && { prebuilt_preparation: preparation }),
      probe: { urls, ...totals, ...(addresses && { addresses }), ...(engineProbe?.pin && applyStarted && !probeFailure && { pinned_before_and_after: engineProbe.pin }) },
      log_folder: log,
    },
  };
}

/** Whether `commit` may render `computer`: it is the commit the row records as last applied (`runs.rendered_from_workshop`), one after
 *  it, or the row records none. Answers what was found, in words; refuses an older commit, or one whose ancestry cannot be read. */
export async function checkWorkshopCommit(computer, commit, isAncestor) {
  const recorded = computer.runs.rendered_from_workshop;
  if (recorded === undefined) return 'the row records no commit yet';
  if (recorded === commit) return 'the commit the row was last applied from';
  const after = await isAncestor(recorded, commit);
  if (after === true) return `after ${recorded}, the commit the row was last applied from`;
  if (after === null) throw refused(`${computer.name} was last applied from Workshop commit ${recorded}; ${commit} or ${recorded} is not in the Workshop repository here, even after a fetch, so whether ${commit} comes after it cannot be read. Nothing was written.`);
  throw refused(`${computer.name} was last applied from Workshop commit ${recorded}; ${commit} is not that commit or one after it, so applying it would render an older kit over the computer. Ask with ${recorded} or a later commit. Nothing was written.`);
}

/** Refuses, in words and before anything is written, a unit whose pinned `source.commit` is not in the repository its own `source` names, or
 *  whose prebuilt program was not built from that commit. Every apply, dry run and plan of a row passes through here, so a row cannot
 *  name one repository and pin another's commit (Dec 8 2026: the gateway row named trillion-rust while pinning a trillion-x commit, and
 *  the next move would have built trillion-rust's main over the program that serves /mcp and the vault). `commitIsIn(repository, commit)`
 *  answers true, false, or null when the repository cannot be read; `programBytes(blake3)` answers the stored program's bytes or null.
 *  A program records the commit it was built from in its own bytes (the release commit built in), so a prebuilt whose bytes do not
 *  hold the pin was built from another commit. */
export async function checkPinsAreTheirRepositories(row, { commitIsIn, programBytes }) {
  for (const unit of row.runs?.units ?? []) {
    const source = unit.source;
    if (!isObject(source) || !COMMIT.test(source.commit ?? '')) continue;
    if (typeof source.repository === 'string') {
      const found = await commitIsIn(source.repository, source.commit);
      if (found === null) throw refused(`${unit.unit} pins commit ${source.commit}, and ${source.repository}, the repository its row names, could not be read to see whether the commit is in it. Nothing was written.`);
      if (found === false) throw refused(`${unit.unit} pins commit ${source.commit}, which is not in ${source.repository}, the repository its row names. Its row names one repository and pins another's commit; correct the row's repository or its commit. Nothing was written.`);
    }
    if (isObject(source.prebuilt) && typeof source.prebuilt.blake3 === 'string') {
      const bytes = await programBytes(source.prebuilt.blake3);
      if (bytes && !bytes.includes(source.commit)) throw refused(`${unit.unit} pins commit ${source.commit}, but the program the row names by BLAKE3 ${source.prebuilt.blake3} was built from another commit: its bytes do not record ${source.commit}. Nothing was written.`);
    }
  }
}

/** Whether `commit` is in `repository`, read from a commits-only copy this computer keeps under `cache` (settings.json
 *  `repository_cache`), refreshed once when the commit is not yet in it: true when a branch of the repository holds it, false when none
 *  does, null when the repository cannot be fetched. */
export const commitIsInRepository = cache => async (repository, commit) => {
  const folder = join(cache, createHash('sha256').update(repository).digest('hex').slice(0, 24));
  const git = args => run('git', ['-C', folder, ...args], { env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' } });
  const held = () => git(['for-each-ref', '--count=1', '--contains', commit, 'refs/remotes/origin']).then(({ stdout }) => stdout.trim() !== '', () => false);
  if (!existsSync(folder)) { mkdirSync(folder, { recursive: true }); await git(['init', '--quiet', '--bare']); }
  if (await held()) return true;
  try { await git(['fetch', '--quiet', '--no-tags', '--filter=tree:0', repository, '+refs/heads/*:refs/remotes/origin/*']); } catch { return null; }
  return held();
};

/** The folder of the Workshop tree this program runs from: the tool sits at tools/start-a-computer/do-work in it. The tree is a git
 *  checkout or an installed read-only copy with no .git, so its place is read from this file's own path, never from git. */
export const workshopRootOf = programFolder => join(programFolder, '..', '..', '..');

/** The bare copy of the Workshop repository this computer keeps under `cache` (beside the commits-only copies of the repositories
 *  rows name): the one place ancestry and a commit's archive are read from, so no run needs a .git inside the Workshop tree it
 *  runs from. It is made once with `repository` as its `origin`, and answers the folder. */
export async function keptWorkshopRepository(cache, repository = WORKSHOP_REPOSITORY) {
  const folder = join(cache, `workshop-${createHash('sha256').update(repository).digest('hex').slice(0, 24)}`);
  if (!existsSync(folder)) {
    mkdirSync(folder, { recursive: true });
    await run('git', ['-C', folder, 'init', '--quiet', '--bare']);
    await run('git', ['-C', folder, 'remote', 'add', 'origin', repository]);
    // Ancestry needs the commits only: the copy takes no file contents (the Workshop's history is 4 GiB of them, and a first
    // fetch of all of it ran at 0.8 MB/s on Dec 9 2026, over an hour; its commits and trees are 67 thousand small objects).
    await run('git', ['-C', folder, 'config', 'remote.origin.promisor', 'true']);
    await run('git', ['-C', folder, 'config', 'remote.origin.partialclonefilter', 'blob:none']);
  }
  return folder;
}

/** A mover already fetched main. Read that exact object without another fetch or the working tree.
 *  Other callers use the bare copy under `cache` that holds only the commits asked for, each fetched once
 *  with its own files and no history (one Workshop commit is 22 thousand files, 230 MB). */
export async function archiveOfCommit(cache, commit, repository = WORKSHOP_REPOSITORY, local) {
  if (!COMMIT.test(commit)) throw refused('An archive needs a full commit id.');
  if (local) {
    const env = { ...gitEnvironment(), GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '' };
    const read = (args, options) => run('git', ['-C', local, ...args], { env, ...options });
    const origin = await read(['remote', 'get-url', 'origin']);
    if (origin.stdout.trim() !== repository) throw refused('The local archive origin differs from the Workshop source.');
    const admitted = await read(['merge-base', '--is-ancestor', commit, 'refs/remotes/origin/main'])
      .then(() => true, () => false);
    if (!admitted) throw refused('The requested commit is missing or outside the local origin/main history.');
    return (await read(['archive', '--format=tar', commit], { encoding: 'buffer', maxBuffer: 1 << 30 })).stdout;
  }
  const folder = join(cache, `workshop-commits-${createHash('sha256').update(repository).digest('hex').slice(0, 24)}`);
  const git = (args, options) => run('git', ['-C', folder, ...args], options);
  if (!existsSync(folder)) {
    mkdirSync(folder, { recursive: true });
    await git(['init', '--quiet', '--bare']);
  }
  const held = () => git(['cat-file', '-e', `${commit}^{commit}`]).then(() => true, () => false);
  const shallowLock = join(folder, 'shallow.lock');
  const until = performance.now() + 60_000;
  let collision;
  while (!(await held())) {
    if (collision && performance.now() >= until) throw collision;
    try {
      await git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--depth', '1', repository, commit]);
      break;
    } catch (error) {
      if (!/shallow\.lock['"]?: File exists/i.test(error.stderr ?? '')) throw error;
      collision = error;
      // Git owns the metadata lock. Wait for its writer, then check whether it already fetched this exact commit.
      while (existsSync(shallowLock) && performance.now() < until) await delay(250);
    }
  }
  return (await git(['archive', commit], { encoding: 'buffer', maxBuffer: 1 << 30 })).stdout;
}

/** Whether commit `older` is `newer` or before it in the Workshop repository at `workshop`: null when a named commit is absent.
 *  Parallel computer plans share this object store. Fetch missing commits without updating shared refs or FETCH_HEAD. */
export const isAncestorIn = workshop => async (older, newer) => {
  const git = args => run('git', ['-C', workshop, ...args], { env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' } });
  const commits = [...new Set([older, newer])];
  const missing = async () => (await Promise.all(commits.map(commit =>
    git(['cat-file', '-e', `${commit}^{commit}`]).then(() => null, () => commit)))).filter(Boolean);
  const needed = await missing();
  if (needed.length) {
    try {
      await git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--refmap=', '--', 'origin', ...needed]);
    } catch (error) {
      if (!/not our ref|couldn't find remote ref/i.test(error.stderr ?? '')) throw error;
    }
    if ((await missing()).length) return null;
  }
  return git(['merge-base', '--is-ancestor', older, newer]).then(() => true, error => { if (error.code === 1) return false; throw error; });
};

/** The names of `runs.names` that do not answer with the row's address alone, each with what a fresh lookup answered. A name with a
 *  second address beside the row's (a provider's redirect record that no remove call can name, kept beside an adopted A record)
 *  sends some fresh visitors to a host that may not serve the site, which a probe over kept connections cannot see: one fresh
 *  visit in two hung on such an address after an apply that passed (Nov 22 2026, 3:54 AM CST). Such a run exits 6. */
export async function namesAnsweringElsewhere(row, addressesOf) {
  const off = [];
  for (const name of row.runs?.names ?? []) {
    if (typeof name?.host_name !== 'string') continue;
    const addresses = await addressesOf(name.host_name).then(found => [...new Set(found)].sort(), error => [`not found: ${error.code ?? error.message}`]);
    if (addresses.length !== 1 || addresses[0] !== row.address) off.push({ host_name: name.host_name, addresses });
  }
  return off;
}

/** The rows of a SQL answer as objects, whichever shape the SQL process gave them. */
const objectsOf = ({ columns, rows }) => rows.map(row => (Array.isArray(row) ? Object.fromEntries(columns.map((column, index) => [column?.name ?? column, row[index]])) : row));

/**
 * The row store over a SQL process (`sql(statement, params)` answers the SQL tool's { columns, rows }): a row is read as it is
 * and written back by one statement that changes it only while it still is what was read, and answers what the database now holds.
 */
export function sqlRowStore(sql) {
  const readAs = new Map();
  const valuesOf = ({ address, os, arch, libc, what_this_is, runs }) => [address, os, arch, libc, what_this_is, runs];
  return {
    async read(name) {
      // The tuple's inserting transaction identifies its version for the lifetime of this apply.
      const span = 262144;
      const [row] = objectsOf(await sql(`select name, address, os, arch, libc, what_this_is,
        left(runs::text, $2) as runs, length(runs::text) as characters, xmin::text as version,
        (select value::text from setting where name = 'site') as site from computer where name = $1`, [name, span]));
      if (!row) throw refused(`no computer row named ${name}`);
      // Bound each reply on slow links. A concurrent edit invalidates the
      // whole read, including when only the very last part changed.
      for (let offset = span; offset < row.characters; offset += span) {
        const [part] = objectsOf(await sql(`select substring(runs::text from $3::integer for $4::integer) as chunk
          from computer where name = $1 and xmin::text = $2`, [name, row.version, offset + 1, span]));
        if (!part || typeof part.chunk !== 'string') throw refused(`the ${name} row changed during the read`);
        row.runs += part.chunk;
      }
      readAs.set(name, [...valuesOf(row), row.version]);
      const computer = { _what: row.what_this_is, name: row.name, address: row.address, os: row.os, arch: row.arch, ...(row.libc ? { libc: row.libc } : {}), runs: JSON.parse(row.runs) };
      return { computer, siteSetting: row.site ?? null, rowVersion: row.version };
    },
    async write(name, computer) {
      const was = readAs.get(name);
      const next = [computer.address, computer.os, computer.arch, computer.libc ?? null, computer._what, JSON.stringify(computer.runs)];
      const [now] = objectsOf(await sql(`update computer set address = $2, os = $3, arch = $4, libc = $5, what_this_is = $6, runs = $7
        where name = $1 and address is not distinct from $8 and os is not distinct from $9 and arch is not distinct from $10
        and libc is not distinct from $11 and what_this_is is not distinct from $12 and runs::text = $13 and xmin::text = $14
        returning address, os, arch, libc, what_this_is, runs::text = $7::json::text as runs_equal, xmin::text as version`, [name, ...next, ...was]));
      if (!now) throw new Error(`the ${name} row changed since it was read; read it again and redo the edit`);
      // Compare the exact JSON text in Postgres. Returning a second copy of a
      // multi-megabyte deployment over a slow connection can time out the write.
      const read_back_equal = now.runs_equal === true && isDeepStrictEqual(valuesOf({ ...now, runs: next[5] }), next);
      if (read_back_equal) readAs.set(name, [...next, now.version]);
      return { read_back_equal };
    },
  };
}

async function pipe(fd) {
  let text = '';
  try { for await (const bytes of createReadStream(null, { fd, autoClose: false })) { text += bytes; if (text.length > 65536) throw new Error(`Descriptor ${fd} exceeds its private input bound.`); } }
  catch (error) { if (error.code === 'EBADF') return ''; throw error; }
  return text.trim();
}

/** One statement run by the SQL tool's own process (argv from the DATA; the statement on its stdin, the connection on its descriptor 3).
 * The SQL tool refuses a request that names no connection (Nov 21 2026), so each one names the held connection the targets file says
 * this run was handed (`row_connection_name`). */
export const sqlBy = (argv, connection, connectionName) => (statement, params) => new Promise((done, fail) => {
  const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { err += chunk; });
  child.on('error', fail).on('close', code => {
    if (code !== 0) fail(new Error(err.trim() || `the SQL process exited ${code}`));
    else done(JSON.parse(out));
  });
  child.stdio[3].end(connection);
  child.stdin.end(JSON.stringify({ credential_name: connectionName, sql: statement, params }));
});

/** The held value of each vault name, read by the program the DATA names (`held_value_reader` argv, the name last). A name that
 *  cannot be read is left out: the apply refuses the unit that needs it, and the value is never printed here. */
const heldValuesBy = reader => async names => {
  const held = {};
  for (const name of names) {
    try { held[name] = (await run(placed(reader[0]), [...reader.slice(1).map(part => placed(part)), name], { maxBuffer: 1 << 20 })).stdout; } catch { /* left out */ }
  }
  return held;
};

/** A new folder for one run, by its real path. A program in the unpacked tree runs its main block only when its argv path equals
 *  its module's own (real) path; under a temporary folder reached through a symlink (/var -> /private/var) the two differ, and
 *  start-a-computer exited 0 having done nothing (12:58 AM CST Nov 22). */
export const runFolder = name => realpathSync(mkdtempSync(join(tmpdir(), `row-${name}-`)));

const computerEntry = tree => join(tree, 'tools/start-a-computer/do-work/start-a-computer.mjs');

/** Importing the pinned module verifies its declaration. The apply child is started only after the row CAS. */
export async function checkApplyProtocol(tree, scope, { stagePrebuilt = false } = {}) {
  const entry = computerEntry(tree);
  if (!existsSync(entry)) throw refused('the selected Workshop commit has no computer apply program.');
  const owner = await import(pathToFileURL(entry).href);
  if (owner.ROW_APPLY_RESULT_PROTOCOL !== APPLY_PROTOCOL) throw refused('the selected Workshop commit cannot report the required computer apply result; no changes were made.');
  if (scope && (owner.ROW_ENGINE_SCOPE_PROTOCOL !== ROW_ENGINE_SCOPE_PROTOCOL || typeof owner.checkScopedEngine !== 'function' || typeof owner.readRequest !== 'function')) {
    throw refused('the selected Workshop commit does not support the requested engine scope; no changes were made.');
  }
  if (stagePrebuilt && (owner.ROW_ENGINE_PREBUILT_PROTOCOL !== ROW_ENGINE_PREBUILT_PROTOCOL || typeof owner.prepareScopedEngine !== 'function')) {
    throw refused('the selected Workshop commit cannot prepare immutable engine bytes; no changes were made.');
  }
  return owner;
}

function completeProbeSummary(value) {
  return isObject(value) && ['sent', 'ok', 'failed', 'retried', 'slow'].every(key => Number.isSafeInteger(value[key]) && value[key] >= 0) &&
    value.sent > 0 && value.ok + value.failed <= value.sent && value.retried <= value.sent && value.slow <= value.sent &&
    typeof value.started === 'string' && typeof value.stopped === 'string' &&
    Number.isFinite(Date.parse(value.started)) && Date.parse(value.stopped) >= Date.parse(value.started);
}

/** Whether one probe log line is a clean, completed answer: the probe's own rule for an answer that is up (probe-while-applying.mjs:
 *  no error and under 500), so a name with no page at / answers 404 and is up (Nov 24 2026); an engine probe also needs its resource. */
const cleanSample = (sample, expectedResource) => Number.isInteger(sample.status) && sample.status >= 200 && sample.status < 500 &&
  !Object.hasOwn(sample, 'error') && !Object.hasOwn(sample, 'retried') &&
  (expectedResource === undefined || (sample.status === 200 && sample.resource_ok === true));

/** The probe log's well-formed lines for `urls`. */
const probeSamples = (text, urls) => text.split('\n').flatMap(line => {
  let sample;
  try { sample = JSON.parse(line); } catch { return []; }
  return isObject(sample) && urls.has(sample.url) && typeof sample.at === 'string' && Number.isFinite(Date.parse(sample.at)) &&
    Number.isFinite(sample.ms) && sample.ms >= 0 && Number.isFinite(sample.lag_ms) && sample.lag_ms >= 0 ? [sample] : [];
});

/** Start the probe and wait, up to the startup deadline, for each URL's first clean, completed response in this run's own log. A URL
 * that gave none by the deadline is answered as `down_before`: it was already not answering, so the apply cannot take it away and it
 * does not block the apply (Dec 17 2026, 12:19 AM CST: after a server a site passed through was deleted, the apply that served the
 * site from its own computer was refused because that very name, and a retired one, were down before it).
 * `stop({ after })` also answers which URLs gave at least one clean answer at or after `after` (`answered_after`), so the
 * caller judges each URL by what it did before and after the apply. A probe that exits before the deadline still refuses. */
export async function startApplyProbe({ tree, urls, log, deadlineMs, expectedResource, everyMs }) {
  const script = join(tree, 'tools/start-a-computer/do-work/probe-while-applying.mjs');
  if (!existsSync(script)) throw new Error('the archived Workshop commit has no apply probe.');
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0 || !urls.length) {
    throw refused('the apply probe needs a positive startup deadline and at least one URL.');
  }
  const until = performance.now() + deadlineMs;
  // Exclusive create makes stale lines unusable even if a caller accidentally reuses the run folder.
  const fd = openSync(log, 'wx+', 0o600);
  let child, closed, out = '';
  const required = new Set(urls), pending = new Set(required);
  try {
    child = spawn(process.execPath, [script, '--log', log, ...(everyMs === undefined ? [] : ['--every-ms', String(everyMs)]), ...(expectedResource === undefined ? [] : ['--expected-resource', expectedResource]), ...urls], { stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout.on('data', chunk => { out += chunk; });
    closed = new Promise(done => child.once('close', (code, signal) => done({ code, signal })));
    await new Promise((done, fail) => child.once('spawn', done).on('error', fail));
    const bytes = Buffer.alloc(4096), decode = new StringDecoder('utf8');
    let rest = '';
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`the probe exited (${child.signalCode ?? child.exitCode}) before each URL completed a clean response; see ${log}.`);
      }
      if (performance.now() >= until) break;
      const count = readSync(fd, bytes, 0, bytes.length, null);
      rest += decode.write(bytes.subarray(0, count));
      const lines = rest.split('\n');
      rest = lines.pop();
      for (const sample of probeSamples(lines.join('\n'), required)) {
        if (cleanSample(sample, expectedResource)) pending.delete(sample.url);
        else pending.add(sample.url);
      }
      if (rest.length > 65536) throw new Error(`the probe log has an oversized unfinished line; see ${log}.`);
      if (!pending.size && count < bytes.length) break;
      if (count < bytes.length) await delay(Math.max(0, Math.min(25, until - performance.now())));
    }
  } catch (error) {
    if (child) child.kill('SIGKILL');
    await closed;
    throw error;
  } finally { closeSync(fd); }
  return { urls, down_before: urls.filter(url => pending.has(url)), async stop({ after } = {}) {
    const asked = child.kill('SIGTERM');
    // A last request can take two five-second attempts; do not wait forever when the child cannot finish.
    const bounded = setTimeout(() => child.kill('SIGKILL'), 12000);
    let result;
    try { result = await closed; } finally { clearTimeout(bounded); }
    const { code, signal } = result;
    if (!asked || code !== 0 || signal !== null) throw new Error(`the probe closed without a normal measurement finish (${signal ?? code}); see ${log}.`);
    let summary;
    try { summary = JSON.parse(out); } catch { throw new Error(`the probe produced no valid final summary; see ${log}.`); }
    if (!completeProbeSummary(summary)) throw new Error(`the probe did not report complete measurement totals; see ${log}.`);
    if (after === undefined) return summary;
    // Any clean answer after the apply counts: the request the stop itself cuts off logs an error that says nothing of the address.
    const answered = new Set(probeSamples(readFileSync(log, 'utf8'), required)
      .filter(sample => Date.parse(sample.at) >= after && cleanSample(sample, expectedResource)).map(sample => sample.url));
    return { ...summary, answered_after: urls.filter(url => answered.has(url)) };
  } };
}

/** A connected pg client on a session of its own, with the pg the SQL tool ships, through the run's proxy when there is one. */
const ownSession = (workshop, connection) => async () => {
  const sqlTool = join(workshop, 'tools/run-sql-in-my-database');
  const pg = createRequire(join(sqlTool, 'package.json'))('pg');
  const proxy = process.env.HTTPS_PROXY;
  const stream = proxy ? (await import(pathToFileURL(join(sqlTool, 'do-work/through-the-run-proxy.mjs')).href)).throughProxy(proxy) : undefined;
  const client = new pg.Client({ connectionString: connection, keepAlive: true, keepAliveInitialDelayMillis: 30000, ...(stream ? { stream } : {}) });
  await client.connect();
  return client;
};

const realDeps = ({ store, targets, workshop, repository, connection }) => ({
  store, targets,
  holdRow: name => holdComputerRow(name, { connect: ownSession(workshop, connection), holder: { by: targets.applied_by ?? userInfo().username, pid: process.pid, host: hostname() } }),
  heldValues: heldValuesBy(targets.held_value_reader),
  runFolder,
  async archive(commit, folder) {
    mkdirSync(folder, { recursive: true });
    const tarball = await archiveOfCommit(repositoryCache(), commit, WORKSHOP_REPOSITORY, targets.workshop_repository);
    await new Promise((done, fail) => {
      const tar = spawn('tar', ['-x', '-C', folder], { stdio: ['pipe', 'ignore', 'inherit'] });
      tar.on('error', fail).on('exit', code => (code === 0 ? done() : fail(new Error(`tar exited ${code}`))));
      tar.stdin.end(tarball);
    });
    if (existsSync(join(workshop, 'node_modules'))) symlinkSync(join(workshop, 'node_modules'), join(folder, 'node_modules'));
  },
  checkApplyProtocol,
  startProbe: startApplyProbe,
  async readPinnedTools(origin, pin, cli) {
    const { stdout } = await run(cli, ['run-an-engine-operation', 'tools:list', '{"limit":1}', '--origin', origin, '--pin', pin, '--timeout', '10'], { timeout: 15000 });
    return JSON.parse(stdout);
  },
  async runApply({ tree, requestFile, held, out, err, operation = 'apply' }) {
    let outFd, errFd, child;
    try {
      try {
        outFd = openSync(out, 'w');
        errFd = openSync(err, 'w');
        child = spawn(process.execPath, [computerEntry(tree), operation, requestFile], { cwd: tree, stdio: ['ignore', outFd, errFd, 'ignore', 'ignore', 'pipe'] });
      } catch (error) { throw Object.assign(error, { apply_not_started: true }); }
      return await new Promise((done, fail) => {
        let spawned = false;
        child.once('spawn', () => { spawned = true; }).on('error', error => fail(Object.assign(error, { apply_not_started: !spawned })));
        child.once('close', (exit, signal) => {
          if (exit === null) {
            fail(Object.assign(new Error(`the apply exited on ${signal} without reporting a result.`), { exit: 128 }));
            return;
          }
          let receipt;
          try { receipt = JSON.parse(readFileSync(out, 'utf8')); } catch { /* An absent or invalid receipt cannot attest to host effects. */ }
          done({ exit, receipt });
        });
        // An apply that does not need held values may close its input without reading it. The child's result still decides.
        child.stdio[5].on('error', () => {}).end(JSON.stringify(held));
      });
    } finally {
      if (outFd !== undefined) closeSync(outFd);
      if (errFd !== undefined) closeSync(errFd);
    }
  },
  addressesOf: host => resolve4(host),
  isAncestor: isAncestorIn(repository),
  commitIsIn: commitIsInRepository(repositoryCache()),
  programBytes: async blake3 => { try { return readFileSync(join(prebuiltStore(), blake3)); } catch { return null; } },
  sleep: ms => new Promise(done => setTimeout(done, ms)),
  now: () => Date.now(),
});

if (startedAsThisProgram()) {
  const args = process.argv.slice(2), dryRun = args.includes('--dry-run'), plan = args.includes('--plan'), differences = args.includes('--differences'), make = args.includes('--make'), stagePrebuilt = args.includes('--stage-prebuilt');
  const flagAt = args.indexOf('--targets'), targetsFile = flagAt < 0 ? undefined : args[flagAt + 1];
  const [file, extra] = args.filter((arg, index) => !['--dry-run', '--plan', '--differences', '--make', '--stage-prebuilt', '--targets'].includes(arg) && index !== flagAt + 1);
  try {
    if (!file || extra || !targetsFile || [dryRun, plan, differences, make].filter(Boolean).length > 1 || (stagePrebuilt && (dryRun || plan || differences || make))) throw refused('usage: apply-a-computer-row.mjs [--dry-run | --plan | --differences | --make | --stage-prebuilt] --targets FILE REQUEST_FILE (the database connection string on descriptor 3)');
    const connection = await pipe(3);
    if (!connection) throw refused('the database connection string arrives on descriptor 3; none did.');
    const defaults = JSON.parse(readFileSync(join(here, '../read-data/apply-a-computer-row.json'), 'utf8'));
    const targets = { ...defaults, ...JSON.parse(readFileSync(targetsFile, 'utf8')) };
    if (!Array.isArray(targets.held_value_reader)) throw refused(`${targetsFile} names no held_value_reader (an argv).`);
    if (typeof targets.row_connection_name !== 'string' || !targets.row_connection_name) throw refused(`${targetsFile} names no row_connection_name (the vault name of the connection on descriptor 3).`);
    const workshop = workshopRootOf(here);
    const sql = sqlBy(targets.sql_runner.map(part => placed(part, { workshop })), connection, targets.row_connection_name);
    if (make) {
      // The request the file wants, made from the row as it is now; it is printed, and nothing is written or applied.
      const wanted = JSON.parse(readFileSync(file, 'utf8'));
      const { computer } = await sqlRowStore(sql).read(wanted.computer);
      process.stdout.write(`${JSON.stringify(requestFromRow(computer, wanted), null, 1)}\n`);
      // Let stdout drain before the process ends. A whole-row request can exceed a pipe's buffer;
      // process.exit(0) discarded all but 65,536 of 4,001,585 bytes in the native CLI regression.
    } else {
      const { code, summary } = await applyARow(JSON.parse(readFileSync(file, 'utf8')), { dryRun, plan, differences, stagePrebuilt }, realDeps({ store: sqlRowStore(sql), targets, workshop, repository: await keptWorkshopRepository(repositoryCache()), connection }));
      process.stdout.write(`${JSON.stringify(summary, null, 1)}\n`);
      process.exitCode = code;
    }
  } catch (error) {
    const { apply_outcome, child_exit, child_receipt, log_folder, row_hold_loss, row_written, row_put_back, apply_not_started } = error;
    if (apply_outcome || apply_not_started) process.stdout.write(`${JSON.stringify({ apply_outcome, child_exit, child_receipt, log_folder, row_hold_loss, row_written, row_put_back, apply_not_started })}\n`);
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
