// Runs a Workshop row that runs a program the way the engine's container runner does, on this computer: the files its
// invoke.files.package_files packs are laid at their `at` places under one folder that stands for `/`, its run,
// workdir and stdin are filled from the request (and a task no page started), a row that reads records gets the
// stand-in records door (tools/records-door/test/fake-door.mjs) with exactly its rights and the records the sample
// seeds, a row with may_reach reaches only the stand-in egress (stand-in-egress.mjs) answering from the sample's
// recorded replies, and each held value a row mounts is a made-up one (on a descriptor, on a pipe, as the engine hands
// it). Answers the exit code, the output, the parsed
// last line of standard output that is JSON (what a row's result_selector picks from), the records the door holds
// afterwards and its calls, and any request the stand-in egress had no reply for. Read by
// test/every-process-row-selector.test.mjs and by tool folders' own tests. Nothing here names a tool.
//
// A row the runner cannot run here answers `{ cannot: <why> }` and is not started: one with a fill this runner does
// not read (a fetch), or one whose program is not on this computer.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { root, tools } from './tool-rows.mjs';
import { settings as egress, startStandInEgress } from './stand-in-egress.mjs';
import { startFakeDoor } from '../tools/records-door/test/fake-door.mjs';
import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { pythonForTests } from './python-environment.mjs';

// A stand-in model server on loopback answering Ollama's embedding replies with one made-up `vector`: POST
// /api/embeddings answers { embedding }, POST /api/embed answers { embeddings } with one vector per input. Anything
// else is a 404. Answers { endpoint, requests, close }.
export async function startStandInModelServer({ vector }) {
  if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) throw new Error('model_server needs a vector of numbers');
  const requests = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      let asked = {};
      try { asked = JSON.parse(body || '{}'); } catch { /* not JSON: answered as an empty ask */ }
      requests.push({ method: request.method, path: request.url, body: asked });
      const reply = request.method !== 'POST' ? null
        : request.url === '/api/embeddings' ? { embedding: vector }
        : request.url === '/api/embed' ? { embeddings: [asked.input ?? []].flat().map(() => vector) } : null;
      response.writeHead(reply ? 200 : 404, { 'content-type': 'application/json' });
      response.end(JSON.stringify(reply ?? { error: `the stand-in model server answers no ${request.method} ${request.url}` }));
    });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return { endpoint: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise(done => server.close(done)) };
}

// The fact at a dotted path ("a.b", "list.0") of a value.
const at = (value, path) => (path ? String(path).split('.').reduce((node, key) => node?.[key], value) : value);

// The parsed last line of `text` that is JSON, or undefined.
export const lastJsonLine = text => {
  for (const line of String(text).trim().split('\n').reverse()) {
    try { return JSON.parse(line.trim()); } catch { /* not JSON: the line before it */ }
  }
  return undefined;
};

// "$" or "$.a.b": the value at that path of `value`, or undefined; the engine's select (workshop.rs `select`): each
// key is a field of an object, and nothing else is a selector.
export const select = (value, selector) => {
  if (typeof selector !== 'string' || !/^\$(\.|$)/.test(selector)) return undefined;
  return selector.split('.').slice(1)
    .reduce((node, key) => (node !== null && typeof node === 'object' && !Array.isArray(node) && Object.hasOwn(node, key) ? node[key] : undefined), value);
};

class Unfillable extends Error {}

// The template filled the way fill.rs reads it: {"fill":{from,field}}, and inside a zone {"const"}, {"from"} with
// optional/otherwise, {"$when"} and {"$time"}; everything else is copied as written. A left-out leaf is undefined.
function fill(template, sources) {
  if (Array.isArray(template)) return template.map(item => fill(item, sources)).filter(item => item !== undefined);
  if (template === null || typeof template !== 'object') return template;
  if (template.fill) {
    if (template.fill.fetch) throw new Unfillable('it fetches an input file, which this runner does not');
    if (!Object.hasOwn(sources,template.fill.from)) throw new Unfillable(`this runner has no fill source ${template.fill.from}`);
    const value = at(sources[template.fill.from], template.fill.field);
    // Native Filler::fill returns None for a missing fact; the enclosing object
    // omits that field. This matters for adapters projecting optional input.
    return value;
  }
  if ('const' in template && Object.keys(template).length === 1) return template.const;
  if (typeof template.from === 'string') {
    const value = at(sources.input, template.from);
    if (value !== undefined && (value !== null || template.allow_null)) return value;
    if ('otherwise' in template) return fill(template.otherwise, sources);
    if (template.optional) return undefined;
    throw new Unfillable(`the sample has no input.${template.from}`);
  }
  if (typeof template.$when === 'string') return at(sources.input, template.$when) === undefined ? undefined : fill(template.value, sources);
  if (template.$time) return new Date().toISOString();
  return Object.fromEntries(Object.entries(template).map(([key, item]) => [key, fill(item, sources)]).filter(([, item]) => item !== undefined));
}

// Lay every packed file at its path under `there` (which stands for `/`): a package's paths from tools/<package>, a
// module's from this checkout's node_modules. An entry naming `packages` (pinned libraries the engine fetches by pin, such
// as Python wheels) has nothing in this checkout to lay: a sample that needs them runs with the ones this computer has.
let packageFiles = null;
const laidByTheEngine = () => (packageFiles ??= existsSync(join(root, 'package-files.json')) ? JSON.parse(readFileSync(join(root, 'package-files.json'), 'utf8')) : {});

// The engine lays a row out with its items in package-files.json (test-helpers/write-package-files.mjs): the card's own
// items, then every file its programs reach through relative imports in other tools (the one main guard,
// tools/shared-code/src/started-as-this-program.mjs, among them) and the npm packages its bare imports need. A row that
// file does not name is laid by its card.
export const laidSpecs = row => laidByTheEngine()[row.id] ?? [row.invoke?.files?.package_files ?? []].flat();

export function lay(specs, there) {
  for (const spec of specs) {
    if (spec.packages !== undefined) {
      // A pinned library of this checkout's node_modules is laid as the module form lays it; any other pin (a wheel) is not here.
      for (const pinned of spec.packages) {
        const library = String(pinned).replace(/^node_modules\//, '');
        if (library === pinned) continue;
        lay([{ module: library, paths: spec.paths ?? ['.'], at: spec.at }], there);
      }
      continue;
    }
    const from = spec.module !== undefined ? join(root, 'node_modules', spec.module) : join(tools, spec.package);
    if (spec.module !== undefined && !existsSync(from)) throw new Error(`${spec.module} is not installed in this checkout (run npm ci); the row cannot run without it`);
    for (const path of spec.paths ?? []) {
      const source = join(from, path);
      if (!existsSync(source)) continue;
      const target = join(there, spec.at, path);
      mkdirSync(statSync(source).isDirectory() ? target : dirname(target), { recursive: true });
      cpSync(source, target, { recursive: true });
    }
  }
}

// A row whose first word is `component` runs one WebAssembly component as a WASI command, its folder as `/` (the
// engine's own host, trillion-rust src/tool_runs/tools/component.rs). Here it runs under wasmtime, the reference WASI
// host, with the same arguments and standard input and output.
const COMPONENT = 'component';
const COMPONENT_HOST = 'wasmtime';
const componentArgv = (argv, folder) => (argv[0] === COMPONENT ? [COMPONENT_HOST, 'run', '--dir', `${folder}::/`, ...argv.slice(1)] : argv);

// The word as the run sees it: an absolute path inside a packed folder, under `there`; node is this Node.
function placed(word, specs, there) {
  if (typeof word !== 'string') return typeof word === 'object' ? JSON.stringify(word) : String(word);
  if (word === 'node' || /\/node$/.test(word)) return process.execPath;
  const inside = specs.some(spec => typeof spec.at === 'string' && (word === spec.at || word.startsWith(`${spec.at.replace(/\/$/, '')}/`)));
  return inside ? join(there, word) : word;
}

// Why this row cannot run here, or null.
export function cannotRun(row) {
  const invoke = row.invoke ?? {};
  if (!Array.isArray(invoke.run) || !invoke.run.length) return 'it runs no program';
  const command = invoke.run[0];
  if (command === COMPONENT) return spawnSync('which', [COMPONENT_HOST]).status === 0 ? null : `no WebAssembly component host (${COMPONENT_HOST}) is on this computer`;
  if (typeof command === 'string' && !/(^|\/)node$/.test(command) && spawnSync('which', [command]).status !== 0) return `${command} is not on this computer`;
  return null;
}

// The made-up value of one `key` item: the sample's `held` by its secret_name or field_id, else the canary.
// A held value that is an object is held as its JSON text, and an object { made_up_private_key: 'ec-p256' } inside it is
// a private key (PKCS#8 PEM) made now for this run, so a sample never carries a key block (the public push rewrites a
// private key block in any file it carries).
const MADE_UP_KEYS = { 'ec-p256': () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' }) };
const madeUpKey = (key, value) => (value !== null && typeof value === 'object' && Object.hasOwn(MADE_UP_KEYS, value.made_up_private_key)
  ? MADE_UP_KEYS[value.made_up_private_key]().privateKey.export({ type: 'pkcs8', format: 'pem' }) : value);
// A mount may name its secret by a dotted path in the run's input (`secret_name_from_input`), as the engine resolves it: a path
// that is missing or not text makes the run invalid.
const inputAt = (path, input) => path.split('.').reduce((value, key) => (value !== null && typeof value === 'object' ? value[key] : undefined), input);
// An item with `only_when` is mounted only when the run's input path holds the text `equals` names, or, with `present: true`, any text.
const mountApplies = (item, input) => {
  if (item.only_when === undefined) return true;
  const { input: path, equals, present } = item.only_when, found = inputAt(path, input);
  return present === true ? typeof found === 'string' && found !== '' : typeof equals === 'string' && found === equals;
};
const inputName = (path, input) => {
  const name = inputAt(path, input);
  if (typeof name !== 'string' || !name) throw new Error(`the run's input has no text at ${path}, so the mount cannot name its secret`);
  return name;
};
const heldValue = (item, held, input) => {
  const name = item.secret_name_from_input ? inputName(item.secret_name_from_input, input) : item.secret_name ?? item.vault_key ?? item.field_id ?? 'held';
  const given = held[name];
  if (given === undefined) return egress.canary_value.replace('{name}', name);
  return typeof given === 'string' ? given : JSON.stringify(given, madeUpKey);
};

// The read end of a pipe holding `value` and then its end, for a held value on a descriptor: the engine hands each one
// on its own pipe(2) (trillion-rust src/runtime.rs `private_pipe`, and each held descriptor's pipe in `start`), so the
// program sees a FIFO, as it would in a run. Node makes no anonymous pipe for a child's descriptor (its 'pipe' is a
// socket), so this is a named one at `path`, in the run's private held folder. A writing end is held open first, so the
// reading end opens at once and blocking, as a pipe(2) end is; the value is written whole and the writing end closed,
// so the program reads the value and then the end. The value must fit in the pipe's buffer, which every held value a
// sample makes up does.
function heldPipe(path, value) {
  const bytes = Buffer.from(value);
  if (bytes.length > 16_384) throw new Error('a made-up held value on a descriptor must be at most 16 KiB');
  const made = spawnSync('mkfifo', ['-m', '600', path]);
  if (made.status !== 0) throw new Error(`mkfifo failed: ${String(made.stderr).trim()}`);
  const writing = openSync(path, constants.O_RDWR);
  let read;
  try {
    read = openSync(path, constants.O_RDONLY);
    writeSync(writing, bytes);
  } finally { closeSync(writing); }
  return read;
}

// Run `row` on the sample `input`, with the sample's seeded `records` and `door_files` (made-up files { name: text } the
// stand-in files door answers for a row with a files right), recorded `replies`, made-up `held` values, the
// made-up `files` it lays in a granted folder ([{ grant, path, text }], `grant` naming one of the row's capabilities)
// and `stand_in_programs` ({ name: shell script }) found first by name, so a program the row starts to act on this
// computer (a message, a print) answers from the sample instead: { code, stdout, stderr, last, kept, calls, unanswered }
// or { cannot }. `doorOptions` reach the stand-in records door. A string anywhere in the input or the sample may name
// a granted folder as {grant:<capability>}; it is that folder's path for this run. `laid_files` ([{ path, text }])
// replaces a file the row packs, at its absolute path, for this run only. `model_server` ({ vector }) starts a stand-in
// model server (startStandInModelServer) whose address any string names as {model_endpoint}. `task` gives fields of the
// made-up task (its request_key, its cause); `stdin` replaces the filled standard input, for a refusal test. A row with
// invoke.kept_folder gets a folder of its own as the task's `kept_folder`, holding the sample's `kept_files` ([{ path, text }]).
// The row's home folder is `there`, so the browsers this computer keeps for Playwright are linked into it where Playwright
// and the browser finders (tools/headless-browser/browser-places.json) look: they stand for the browser the engine's
// container has. A computer with none links nothing, and a row that needs one says so.
function seeBrowsers(there) {
  const home = process.env.HOME;
  if (!home) return;
  for (const kept of [['Library', 'Caches', 'ms-playwright'], ['.cache', 'ms-playwright']]) {
    if (!existsSync(join(home, ...kept))) continue;
    mkdirSync(join(there, ...kept.slice(0, -1)), { recursive: true });
    symlinkSync(join(home, ...kept), join(there, ...kept));
  }
}

export async function runRow(row, sampleInput, sample = {}) {
  const why = cannotRun(row);
  if (why) return { cannot: why };
  const { invoke } = row;
  const specs = laidSpecs(row);
  // The real path of the temp folder: on macOS it is reached through the /var link, and a program that runs only when
  // it is the started script (argv[1] equal to its own module path) would otherwise do nothing and print nothing.
  const there = mkdtempSync(join(realpathSync(tmpdir()), 'workshop-row-'));
  let fake = null, outside = null, heldFolder = null, modelServer = null;
  const piped = [];
  try {
    lay(specs, there);
    seeBrowsers(there);
    // A task no page started; a capability the row asks for is granted on a folder of its own.
    const grants = Object.fromEntries((invoke.capabilities ?? []).map(name => [name, { folder: mkdtempSync(join(there, 'granted-')) }]));
    // A sample names a granted folder it cannot know beforehand as {grant:<capability>}, in any string it holds.
    // A sample's `model_server: { vector }` is a stand-in model server on loopback that answers every embedding with
    // that made-up vector; any string of the sample names its address as {model_endpoint}.
    if (sample.model_server) modelServer = await startStandInModelServer(sample.model_server);
    const placedGrants = value => (typeof value === 'string' ? value.replace(/\{grant:([^}]+)\}/g, (whole, name) => grants[name]?.folder ?? whole)
        .replace(/\{model_endpoint\}/g, whole => modelServer?.endpoint ?? whole)
      : Array.isArray(value) ? value.map(placedGrants)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, placedGrants(item)])) : value);
    const { records = [], door_files: doorFiles = {}, replies = [], held = {}, files = [], laid_files: laidFiles = [], stand_in_programs: standIns = {}, doorOptions = {} } = placedGrants(sample);
    // The sample's seeded rows, files and settings are the person's own stores: the run is given them as `stored`
    // (tools/records-door/read-data/values-door.mjs), the way the person's AI gives what it read from them.
    const stored = { records, files: doorFiles, workspace: doorOptions.workspaceRecords ?? {} };
    const seeded = records.length || Object.keys(stored.files).length || Object.keys(stored.workspace).length;
    const input = seeded && sampleInput && typeof sampleInput === 'object' && !('stored' in sampleInput) ? { ...placedGrants(sampleInput), stored } : placedGrants(sampleInput);
    // A packed file the sample replaces for this run (a settings file naming a program by a path a stand-in cannot
    // take): only a file the row itself packs, at its path under the folder that stands for `/`.
    for (const file of laidFiles) {
      const target = join(there, file.path);
      if (!existsSync(target) || !target.startsWith(`${there}/`)) return { cannot: `the sample replaces ${file.path}, which the row does not pack` };
      writeFileSync(target, file.text ?? '');
    }
    // A sample may give the task fields of its own (`task`, e.g. the request_key a test reads back, or what a changes
    // run's cause names); the granted folders are always this run's.
    const task = { task_id: 'task-sample', request_key: 'sample', cause: { kind: 'sample-run' }, started_at: new Date().toISOString(), ...(sample.task ?? {}), grants };
    // A row that keeps a folder between its runs (invoke.kept_folder, trillion-rust container.rs `kept_folder`) is
    // given one of its own here, as the task's `kept_folder`; the sample lays made-up files in it (`kept_files`, each
    // { path, text }), as an earlier run would have left them.
    if (invoke.kept_folder === true) {
      task.kept_folder = mkdtempSync(join(there, 'kept-'));
      for (const file of sample.kept_files ?? []) {
        const target = join(task.kept_folder, file.path);
        if (!target.startsWith(`${task.kept_folder}/`)) return { cannot: `the sample lays a file outside the kept folder: ${file.path}` };
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, file.text ?? '');
      }
    } else if (sample.kept_files) {
      return { cannot: 'the sample lays kept files, but the row keeps no folder (invoke.kept_folder)' };
    }
    for (const file of files) {
      const folder = grants[file.grant]?.folder;
      if (!folder) return { cannot: `the sample lays a file in ${file.grant}, which the row does not ask for` };
      const target = join(folder, file.path);
      if (!target.startsWith(`${folder}/`)) return { cannot: `the sample lays a file outside its granted folder: ${file.path}` };
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.text ?? '');
    }
    const standInFolder = Object.keys(standIns).length ? mkdtempSync(join(there, 'stand-in-programs-')) : null;
    for (const [name, script] of Object.entries(standIns)) writeFileSync(join(standInFolder, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    let argv, stdin, rights;
    try {
      // A declared output (invoke.outputs, its path or folder) is written inside the run's own root, as the engine's container
      // writes it: a word naming it is placed under the folder that stands for `/`, like a laid file.
      const outputsAt = (invoke.outputs ?? []).map(output => ({ at: output.path ?? output.folder }));
      argv = fill(invoke.run, { input, task }).map(word => placed(word, [...specs, ...outputsAt], there));
      // `stdin` hands the program a standard input verbatim instead of the row's own fill: only for a test that proves
      // the program refuses what the engine's fill would never build.
      stdin = 'stdin' in sample ? placedGrants(sample.stdin) : invoke.stdin === undefined ? undefined : fill(invoke.stdin, { input, task });
      rights = fill(invoke.records?.rights ?? [], { input, task });
    } catch (error) {
      if (error instanceof Unfillable) return { cannot: error.message };
      throw error;
    }
    if (invoke.records) fake = await startFakeDoor({ ...doorOptions, runs: Array.isArray(invoke.records.runs) ? invoke.records.runs : [], toolRuns: sample.tool_runs ?? {}, fileAnswers: sample.file_answers ?? {}, rights, mostWrites: invoke.records.most_writes ?? doorOptions.mostWrites, records, files: doorFiles });
    if (Array.isArray(invoke.may_reach)) outside = await startStandInEgress(replies);
    // Each held value the row mounts, made up: on its own descriptor, in its environment, or as a private file.
    const mounts = invoke.key ?? [];
    const environment = { ...process.env, HOME: there, ...(outside?.environment ?? {}) };
    // A sample may require the declared Python dependency environment. Keep its stand-in (which creates made-up
    // inputs) and hand it the verified interpreter explicitly; never put a dependency runtime into PATH.
    if (sample.python_environment !== undefined && sample.python_environment !== false) {
      const profile = sample.python_environment === true ? 'default' : sample.python_environment;
      if (typeof profile !== 'string') throw new Error('python_environment must name a declared profile or be a boolean');
      const python = pythonForTests(profile);
      environment.WORKSHOP_TEST_PYTHON = python;
      if (argv[0] === 'python3' && !Object.hasOwn(standIns, 'python3')) argv[0] = python;
    }
    // Browser samples keep their isolated HOME. Resolve the installed test dependency through its owner, then
    // hand its real executable to tools through the existing discovery setting; never install during a sample.
    if (sample.browser_environment === true) {
      const { chromiumEnvironment } = await import('./chromium.mjs');
      Object.assign(environment, chromiumEnvironment());
    }
    if (standInFolder) environment.PATH = `${standInFolder}:${environment.PATH}`;
    for (const item of mounts) {
      if (!mountApplies(item, sampleInput)) continue;
      const value = heldValue(item, held, sampleInput);
      if (item.env) environment[item.env] = value;
      if (item.mount_path) {
        heldFolder ??= mkdtempSync(join(realpathSync(tmpdir()), 'workshop-held-'));
        const file = join(heldFolder, `value-${mounts.indexOf(item)}`);
        writeFileSync(file, value, { mode: 0o600 });
        argv = argv.map(word => (word === item.mount_path ? file : word));
      }
      if (Number.isInteger(item.fd)) {
        heldFolder ??= mkdtempSync(join(realpathSync(tmpdir()), 'workshop-held-'));
        piped.push([item.fd, heldPipe(join(heldFolder, `pipe-${mounts.indexOf(item)}`), value)]);
      }
    }
    const workdir = invoke.workdir ? join(there, invoke.workdir) : there;
    mkdirSync(workdir, { recursive: true });
    for (const output of invoke.outputs ?? []) mkdirSync(dirname(join(there, output.path ?? output.folder)), { recursive: true });
    const stdio = ['pipe', 'pipe', 'pipe'];
    if (fake) stdio[invoke.records.fd ?? 3] = openSync(fake.descriptor, 'r');
    for (const [fd, read] of piped) stdio[fd] = read;
    // A descriptor no one is given is closed in the program, as the engine leaves it.
    for (let fd = 0; fd < stdio.length; fd++) stdio[fd] ??= 'ignore';
    return await new Promise((done, fail) => {
      argv = componentArgv(argv, there);
      const child = spawn(argv[0], argv.slice(1), { cwd: workdir, stdio, env: environment });
      let stdout = '', stderr = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), invoke.max_run_ms ?? 60_000);
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', fail);
      child.on('close', code => {
        clearTimeout(timer);
        const last = lastJsonLine(stdout);
        done({ code, stdout, stderr, last, kept: keptAfter(records, last?.result?.keep, fake), calls: fake?.calls ?? [], runs: fake?.runsStarted ?? [], unanswered: outside?.unanswered ?? [] });
      });
      child.stdin.on('error', () => {});
      child.stdin.end(stdin === undefined ? '' : typeof stdin === 'string' ? stdin : JSON.stringify(stdin));
    });
  } finally {
    for (const [, read] of piped) closeSync(read);
    await fake?.close();
    await outside?.close();
    await modelServer?.close();
    rmSync(there, { recursive: true, force: true });
    if (heldFolder) rmSync(heldFolder, { recursive: true, force: true });
  }
}

// What the person's stores hold after a run: the seeded rows with the rows the run answered in `keep` applied (a null
// value removes), or what the stand-in door holds when the run wrote through it.
function keptAfter(records, keep, fake) {
  if (fake && fake.kept.size && !Array.isArray(keep)) return [...fake.kept.values()];
  const held = new Map(records.map(record => [record.id, record]));
  for (const item of Array.isArray(keep) ? keep : []) if (typeof item?.id === 'string') item.value === null ? held.delete(item.id) : held.set(item.id, { id: item.id, type: item.type, value: item.value });
  return [...held.values()];
}

/** A run's answer apart from the rows it hands back to keep (read-data/values-door.mjs `keep`): what it said. */
export const said = result => (result && typeof result === 'object' && !Array.isArray(result) && 'keep' in result
  ? Object.fromEntries(Object.entries(result).filter(([name]) => name !== 'keep')) : result);

/** The row with this id in a what-this-tool-does-and-how-to-run-it.json file. */
export const rowOf = (file, id) => file.records.find(record => record.payload.id === id).payload;

// A tool folder's own test reads one run as the answer it gives: the exit code as `status`, the fields of the parsed
// last JSON line, and the records the stand-in door holds afterwards (`kept`) and its calls. A run that cannot start
// here, or prints no JSON line, throws with why.
export async function answerOf(row, sampleInput, sample = {}) {
  const run = await runRow(row, sampleInput, sample);
  if (run.cannot) throw new Error(`${row.id} cannot run here: ${run.cannot}`);
  if (run.last === undefined || run.last === null || typeof run.last !== 'object') throw new Error(`${row.id} printed no JSON line (exit ${run.code}): ${run.stderr.trim().slice(-400)}`);
  return { status: run.code, ...run.last, kept: run.kept, calls: run.calls, runs: run.runs };
}

/** What a row declares it reads and writes of the person's own things: the rights its run asks the door for, then the
 * ones it is given as values (its `stored` list, read-data/values-door.mjs), each { kind | files | at, operations, ... }. */
export const rightsOf = row => [...(row.invoke?.records?.rights ?? []), ...(row.stored ?? [])];
