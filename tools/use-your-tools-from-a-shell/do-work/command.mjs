#!/usr/bin/env node
// tools/use-your-tools-from-a-shell/do-work/command.mjs
//
// Moved from an older repository (moved-from.json names where); the files it installs beside itself are this folder's.
//
// Purpose
//   The command: any AI that can run a shell (Claude Code, Codex, Cursor, Gemini CLI, opencode, a script) sees
//   the person's AIs and their tasks, gives, takes and hands on tasks, lists and runs Workshop tools and runs any engine
//   operation, with no MCP connection of its own. Every command is addressed calls of the engine's one MCP tool,
//   do_one_thing_in_my_account {address, method, request_key, input} (command.json `engine`), at the account's door: the Mac
//   app's local door when this computer has one (./local-door.mjs), else the address given (--origin or {CLI}_ORIGIN).
//   A task is one calendar-task record and its assignees are who may do it; the task rows (tools/plan-tasks-and-todo-lists,
//   packed under ./packs) decide every move. This command reads the records a move needs, runs the row through
//   run-a-task-move.mjs, and applies the writes the row answers, each conditioned on the value it was read at.
//
//   Every command word is one row of command.json `commands` (its word, usage, what help says and its one operation);
//   `{cli} help` prints them. Each word is a plain sentence that says everything the command does, and runs one operation:
//   the task words are each a read or one move through their Workshop task tool (command.json `tasks`), the wake words
//   read and switch the wakes the tool rows declare at the engine's wake owner, and run-an-engine-operation is any engine
//   operation (--pin: the computers to meet it at, in order).
//
// Non-negotiable invariants
//   1. One road: do_one_thing_in_my_account over MCP JSON-RPC at the door. The only other addresses are the public origin's
//      own sign-in (OAuth, at the endpoints its /.well-known documents name), used by login and to renew the sign-in it kept.
//   2. The credential is the account's existing key (the Keychain item the site's Mac app keeps, else a 0600 file, else
//      {CLI}_KEY) or the sign-in login kept. It is read into memory only, never printed, never put in a command line
//      or a log; the Keychain is written through `security -i` on standard input. logout forgets only a credential this
//      program made, never the Mac app's key.
//   3. Every call carries one request_key, reused on every retry, so a retry is answered as the first call was.
//   4. A refusal says which door refused and why. "{cli} sign-in" is said only when there is no credential at all.
//   5. A move is the task row's conditioned write: a task another AI moved first is reported, never retried blindly.
//   6. An AI's name is never stored or built here: `list-your-ais-and-what-each-is-doing` evaluates the name formula of the `ai_list` list it is given.
//   7. No row is read or written here except through the records the account answers: a command that makes a row
//      (print-this-ais-record-as-a-row-to-keep) prints it as `keep` with `expected`, for the caller to keep where the person keeps rows.
//   8. Settings, the skill text, the task table and every place written are DATA in command.json and command-skill.md;
//      a new AI app is one `skills` row and one `agents` row.
//
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, cpSync, existsSync, fstatSync, openSync, writeSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createInterface } from 'node:readline';
import { homedir, hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runOnAgUi } from './ag-ui-agent.mjs';
import { makeHashCodeHexFromBytes, requestKeyForEngine } from './packs/read-data/identity.mjs';
import { blake3 } from './packs/read-data/blake3.mjs';
import { settledWrite } from './settled-write.mjs';
import { KeepRefused, keepResult, readResult } from './keep-result.mjs';
import { localDoorAddress } from './local-door.mjs';
import { keptFetch, startKeeper } from './keep-the-connection.mjs';
import { exchangeLocalState, sqliteHere } from './local-state-transaction.mjs';
import settings from './command.json' with { type: 'json' };
import taskRules from './packs/tools/plan-tasks-and-todo-lists/task-moves.json' with { type: 'json' };
import { declaredStates, readFor, runTaskMove, statesFrom, stateOfWord, tasksIn, wordsOfStates } from './packs/tools/plan-tasks-and-todo-lists/run-a-task-move.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const fill = (template, values) => template.replace(/\{(\w+)\}/g, (whole, name) => (values[name] === undefined ? whole : String(values[name])));
/** The command's own name, from the site row of the site it came from (`speakFor`). */
export const cliName = () => settings.site?.cli ?? 'command';
const pause = ms => new Promise(done => setTimeout(done, ms));
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export class CommandError extends Error {
  constructor(message, { status = 1, answer = null, detail = null } = {}) { super(message); this.status = status; this.answer = answer; this.detail = detail; }
}

/** A path from settings with ~ as the home folder. */
const homePath = (path, home) => (path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path);

/** The folder one way of command.json `support` names, or null when its base is not on this computer: `in` home is the home
 *  folder, `in` variable the absolute path the environment variable `variable` holds (a relative or empty one is no base). */
const supportWay = (way, { home, env }) => {
  const held = way.in === 'variable' ? env[way.variable] : undefined;
  const base = way.in === 'home' ? home : typeof held === 'string' && isAbsolute(held) ? held : null;
  return base === null ? null : way.path ? join(base, way.path) : base;
};

/** The ways to this computer's support folder, in order: the variable `support.variable` names, then the platform's own ways. */
const supportWays = (rules, platform) => [{ in: 'variable', variable: rules.support.variable, path: '' }, ...(rules.support.platforms[platform] ?? rules.support.other)];

/** The one folder on this computer under which this command, and every tool, recipe and service of its site, keeps its state
 *  ({support} in any path of the settings): the first of supportWays that is there. */
export function supportFolder({ rules = settings, home = homedir(), env = process.env, platform = process.platform } = {}) {
  for (const way of supportWays(rules, platform)) {
    const folder = supportWay(way, { home, env });
    if (folder !== null) return folder;
  }
  throw new CommandError(`No support folder: no way of ${platform} in the settings has its base on this computer.`, { status: 2 });
}

/** A path from settings with {support} as this computer's support folder (supportFolder) and ~ as the home folder. */
export const expand = (path, home = homedir(), { rules = settings, env = process.env, platform = process.platform } = {}) =>
  (path === '{support}' || path.startsWith('{support}/') ? join(supportFolder({ rules, home, env, platform }), path.slice('{support}'.length)) : homePath(path, home));

// The names a folder of the settings may be named by, each a named group of one pattern: {cli} a command word, {CLI} the same in
// capitals, {site_name} words of the site (siteOf's own limits).
const NAME_PATTERNS = { cli: '[a-z][a-z0-9-]{0,31}', CLI: '[A-Z][A-Z0-9_]{0,31}', site_name: '[^\\/\\\\"`$\\p{C}]{1,64}' };
const namePattern = template => new RegExp(`^${template.split(/(\{\w+\})/).map(part => {
  const name = /^\{(\w+)\}$/.exec(part)?.[1];
  return name && NAME_PATTERNS[name] ? `(?<${name}>${NAME_PATTERNS[name]})` : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}).join('')}$`, 'u');
const named = text => /\{\w+\}/.test(text);

/** Every folder on this computer that `state_folder` names for some site and that holds a site file, as { folder, cli?, site_name? }
 *  with the names its own path gives. `names` ({ cli, site_name }) fills what is known; a way still named by an unknown name in one
 *  part is found by reading the folder above that part, and the variable way by each environment variable that fits its name. Until
 *  a site's state has moved (moveOlderState), the folders `support.moved_from` names are where it is: they are read when the
 *  support folder holds no site. */
export function installedSites({ names = {}, rules = settings, home = homedir(), env = process.env, platform = process.platform } = {}) {
  const capitals = cli => (cli ? { CLI: cli.toUpperCase().replace(/-/g, '_') } : {});
  const known = { ...names, ...capitals(names.cli) };
  const found = new Map();
  /** Keeps each folder `template` (a path under `base`) names that holds a site file; an unknown name is read from the folder above it. */
  const keepAll = (base, template, given) => {
    const values = { ...known, ...given, ...capitals(given.cli) };
    const parts = fill(template, values).split('/').filter(Boolean);
    const at = parts.findIndex(named);
    if (at === -1) {
      const folder = join(base, ...parts);
      if (existsSync(join(folder, rules.site_file))) found.set(folder, { folder, ...given });
      return;
    }
    const parent = join(base, ...parts.slice(0, at)), child = namePattern(parts[at]);
    let children;
    try { children = readdirSync(parent); } catch { return; }
    for (const name of children) {
      const match = child.exec(name);
      if (match) keepAll(join(parent, name), parts.slice(at + 1).join('/'), { ...given, ...match.groups });
    }
  };
  if (!rules.state_folder.startsWith('{support}/')) {
    const folder = fill(rules.state_folder, known);
    if (!named(folder)) keepAll(expand(folder, home, { rules, env, platform }), '', names);
    return [...found.values()];
  }
  const rest = rules.state_folder.slice('{support}/'.length);
  /** Each base a way stands on here, with the names its variable's own name gives ({CLI}_SUPPORT names its command). */
  const basesOf = way => {
    if (way.in === 'home') return [{ base: home, given: names }];
    const variable = namePattern(fill(way.variable, known));
    return Object.entries(env).flatMap(([key, value]) => {
      const match = variable.exec(key);
      if (!match || typeof value !== 'string' || !isAbsolute(value)) return [];
      return [{ base: value, given: { ...names, ...(match.groups?.CLI ? { cli: match.groups.CLI.toLowerCase().replace(/_/g, '-') } : {}) } }];
    });
  };
  const [override, ...platformWays] = supportWays(rules, platform);
  // The override is each site's own; of the platform's ways only the first that stands here is read, as supportFolder reads it.
  const platformWay = platformWays.find(way => basesOf(way).length > 0);
  for (const way of [override, ...(platformWay ? [platformWay] : [])]) {
    for (const { base, given } of basesOf(way)) keepAll(base, `${way.path}/${rest}`, given);
  }
  if (found.size === 0) for (const way of rules.support.moved_from) for (const { base, given } of basesOf(way)) keepAll(base, way.path, given);
  return [...found.values()];
}

/** The names ({ cli?, site_name? }) a state folder's own path gives: the first of this platform's support ways whose shape it has
 *  ({site_name} in Library/Application Support/{site_name}, {cli} in .local/state/{cli}); none when it has no such shape. */
export function namesOfStateFolder(folder, { rules = settings, home = homedir(), env = process.env, platform = process.platform } = {}) {
  if (!rules.state_folder.startsWith('{support}/')) return {};
  const rest = `/${rules.state_folder.slice('{support}/'.length)}`;
  if (!folder.endsWith(rest)) return {};
  const support = folder.slice(0, -rest.length);
  // The folder may be spelled as the file system answers it (a link in the home folder's own path followed).
  const spellings = base => { try { return [base, realpathSync(base)]; } catch { return [base]; } };
  for (const way of supportWays(rules, platform).slice(1)) {
    const base = way.in === 'home' ? home : typeof env[way.variable] === 'string' && isAbsolute(env[way.variable]) ? env[way.variable] : null;
    for (const spelled of base === null ? [] : spellings(base)) {
      const match = namePattern(join(spelled, way.path)).exec(support);
      if (match) return { ...match.groups };
    }
  }
  return {};
}

/** Moves each folder an older install kept its state in (command.json `support.moved_from`) into `state_folder`, once, by rename, so no
 *  key, sign-in or held task is lost: the whole folder when `state_folder` is not there yet, else each thing in it that `state_folder`
 *  does not hold (a thing both hold stays where it was and is named in the answer's `left`). A folder emptied is removed, and so is each
 *  folder above it inside the home folder that is left empty; the link `install.link`, when it pointed into the old folder, is pointed
 *  at the same file in the new one. Across disks no rename can be made, so the folder is copied (sockets, which mean nothing once
 *  moved, are left) and the old one removed. Answers one row per folder moved. */
export function moveOlderState({ rules = settings, home = homedir(), env = process.env, platform = process.platform } = {}) {
  const where = { rules, env, platform };
  const to = expand(rules.state_folder, home, where);
  const folderAt = path => { try { return lstatSync(path).isDirectory(); } catch { return false; } };
  const move = (from, into) => {
    try { renameSync(from, into); } catch (error) {
      if (error.code !== 'EXDEV') throw error;
      cpSync(from, into, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, filter: path => !lstatSync(path).isSocket() });
      rmSync(from, { recursive: true, force: true });
    }
  };
  // Many commands start at once (a mover's readbacks, a task taker, a carrier's announce): each may find the older folder and try
  // to move it. A rename is atomic, so exactly one moves each thing; for the others the thing is gone (ENOENT) or already there
  // (EEXIST, ENOTEMPTY), and that is the move done by another run, never a failure (Dec 17 2026 7:29 AM CST: a second run's
  // readdirSync of the folder the first had just renamed threw, and the Mac's place move was put back).
  const doneByAnother = error => ['ENOENT', 'EEXIST', 'ENOTEMPTY'].includes(error?.code);
  const rows = [];
  for (const way of rules.support.moved_from) {
    const from = supportWay(way, { home, env });
    if (from === null || named(from) || resolvePath(from) === resolvePath(to) || !folderAt(from)) continue;
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    const left = [], things = [];
    let whole = false;
    if (!existsSync(to)) {
      try { move(from, to); whole = true; } catch (error) { if (!doneByAnother(error)) throw error; }
    }
    if (!whole) {
      let names = [];
      try { names = readdirSync(from); } catch (error) { if (!doneByAnother(error)) throw error; continue; }
      for (const name of names) {
        if (existsSync(join(to, name))) { if (existsSync(join(from, name))) left.push(name); continue; }
        try { move(join(from, name), join(to, name)); things.push(name); } catch (error) { if (!doneByAnother(error)) throw error; }
      }
    }
    for (let folder = from; left.length === 0 && folder !== home && !relative(home, folder).startsWith('..'); folder = dirname(folder)) {
      try { if (existsSync(folder)) rmdirSync(folder); } catch { break; }
    }
    // `moved` names what this run moved: the whole folder (`*`), else each thing in it, so a caller acts only on what moved.
    const row = { from, to, outcome: left.length === 0 ? 'moved' : 'moved_except', moved: whole ? ['*'] : things, ...(left.length ? { left } : {}) };
    const link = expand(rules.install.link, home, where);
    try {
      const target = readlinkSync(link), part = relative(from, target);
      if (isAbsolute(target) && part !== '' && !part.startsWith('..') && !isAbsolute(part)) {
        rmSync(`${link}.new`, { force: true });
        symlinkSync(join(to, part), `${link}.new`);
        renameSync(`${link}.new`, link);
        row.link = link;
      }
    } catch { /* no link of this command there, or a file this program did not make */ }
    rows.push(row);
  }
  return rows;
}

/** After moveOlderState moved an installed carrier (`carry.state`, alone or with the whole folder), that carrier's unit still names the
 *  folder it moved from, so the carrier is installed again from the new place (carryThisComputer, under this computer's init row), run
 *  as the command's link. A move of anything else installs nothing: an older program that still writes the older folder must never
 *  restart the carrier on every command (Dec 17 2026 8:05 AM CST: each run that moved such a file reinstalled the carrier, and this Mac
 *  stopped being carried). A carrier that cannot be installed again is said on standard error; the move stands. */
export async function carryAgainAfterMove(moved, { rules = settings, home = homedir(), carry = carryThisComputer } = {}) {
  const carrierMoved = moved.some(row => row.moved?.includes('*') || row.moved?.includes(rules.carry.state));
  if (!carrierMoved || !existsSync(join(expand(rules.state_folder, home, { rules }), rules.carry.state))) return null;
  const program = [appNodeToRunUnder({ rules }) ?? process.execPath, expand(rules.install.link, home, { rules })];
  try { return await carry({ state: stateOf({ rules, home }) }, { rules, home, program }); } catch (error) {
    process.stderr.write(`${fill(rules.words.not_carried, { why: error.message })}\n`);
    return null;
  }
}

/** For the install line, which downloaded this program and runs it once before putting it in place: speaks for `site`, moves an older
 *  install's state into place (moveOlderState, then carryAgainAfterMove) and answers the state folder, where the line then puts the
 *  program and the site file. */
export async function stateFolderForInstall(site, { rules = settings, home = homedir(), env = process.env, platform = process.platform } = {}) {
  speakFor(site, rules);
  await carryAgainAfterMove(moveOlderState({ rules, home, env, platform }), { rules, home });
  return expand(rules.state_folder, home, { rules, env, platform });
}

/** This computer's name as it reads in an agent id: lower-case words joined by dashes ("Work-Laptop.local" -> "work-laptop"). */
export const computerOf = (name = hostname()) => name.split('.')[0].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'computer';

/** A chat session's id as it reads in an agent id: its last letters and digits (the random end of a UUID v4 or v7). */
export const sessionOf = (value, rules = settings) => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '').slice(-rules.agent_id.session_chars);

// The answers a program that only reads gave when asked ahead (`readAhead`), each kept for the one read it was asked for. Every
// start of a program costs whole seconds on a loaded Mac (Dec 2 2026, load 52: /bin/echo 0.39 s, /usr/bin/security 0.3-1.0 s),
// so a command asks its Keychain item and the computer's name at once, together and without blocking, and the read that
// needs each takes it from here. A later read of the same item asks again (a sign-in renewed under its lock reads the
// Keychain afresh), and a program that changes the Keychain forgets every answer asked ahead.
const askedAhead = new Map();
const askedKey = (command, args) => JSON.stringify([command, args]);
const run = (command, args, options = {}) => {
  const key = askedKey(command, args);
  const ahead = askedAhead.get(key);
  if (ahead !== undefined) { askedAhead.delete(key); return ahead; }
  if (command === '/usr/bin/security') askedAhead.clear();
  return spawnSync(command, args, { encoding: 'utf8', timeout: 10_000, ...options });
};

/** Asks each of `reads` ([program, args], programs that only read and print what they read) at once, without blocking, and keeps
 *  each answer for `run`'s next read of it ({ status, stdout } as spawnSync gives it). `then(answer)` of a read may name the
 *  read that comes after it (the key, asked only when no sign-in was kept). Nothing asked is ever an argument holding a value. */
export function readAhead(reads) {
  const ask = ([command, args, then]) => new Promise(done => {
    const out = [];
    let child;
    try { child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }); } catch { done(); return; }
    child.stdout.on('data', chunk => out.push(chunk));
    child.on('error', () => done());
    child.on('close', status => {
      const answer = { status, stdout: Buffer.concat(out).toString('utf8') };
      askedAhead.set(askedKey(command, args), answer);
      const next = then?.(answer);
      done(next ? ask(next) : undefined);
    });
  });
  return Promise.all(reads.filter(Boolean).map(ask));
}

/** The name the person gave this computer, as people read it: the system's own computer name (command.json
 *  `computer_name.programs`, per platform) with the copy counter the system adds to a duplicate ("MacBook Pro (3)")
 *  removed (`computer_name.strip`), else the host name before its first dot. */
export function computerNameOf({ platform = process.platform, exec = run, host = hostname(), rules = settings } = {}) {
  const asked = rules.computer_name.programs[platform];
  const answer = asked ? exec(asked[0], asked.slice(1), { stdio: ['ignore', 'pipe', 'ignore'] }) : null;
  const named = answer?.status === 0 ? String(answer.stdout).trim() : '';
  const plain = named.replace(new RegExp(rules.computer_name.strip), '').trim();
  return plain || host.split('.')[0];
}

/** The model an AI app runs, read from the app's own facts: its `model_env` variables, else the setting its
 *  `model_config` names in the app's config file (JSON key or TOML `key = "value"` line), with any suffix the app adds
 *  (`model_suffix`, such as a context-size mark) removed. Null when the app says none. */
export function modelOf(row, { env = process.env, home = homedir(), read = path => readFileSync(path, 'utf8'), rules = settings } = {}) {
  const clean = value => (typeof value === 'string' && value.trim() ? value.trim().replace(new RegExp(rules.model_suffix), '') : null);
  for (const name of row.model_env ?? []) if (clean(env[name])) return clean(env[name]);
  const config = row.model_config;
  if (!config) return null;
  const root = (config.home_variable && env[config.home_variable]) || join(home, config.folder);
  let text;
  try { text = read(join(root, config.file)); } catch { return null; }
  if (config.format === 'json') { try { return clean(JSON.parse(text)?.[config.key]); } catch { return null; } }
  const line = text.split('\n').find(entry => new RegExp(`^\\s*${config.key}\\s*=`).test(entry));
  return clean(line?.split('=').slice(1).join('=').trim().replace(/^["']|["']$/g, ''));
}

/** The provider of a model id, a fact read from command.json `model_families` by the id's first word, or null. */
export const providerOf = (id, rules = settings) => (id ? rules.model_families.find(row => row.prefix === id.split(/[-_\s]+/)[0].toLowerCase())?.provider ?? null : null);

/** Which AI runs this command: --as, else {CLI}_AGENT, else the first `agents` row whose variable is set, one id per
 *  chat session when that app names its session (`session_env`), else one per computer. `held_as` are the other ids a task
 *  this AI holds may have been taken under: the computer id, for tasks taken before sessions had their own id. `ai_id` is
 *  its `ai` record id. `app`, `model`, `provider` and `computer` are the facts its record carries; no name is made here. */
export function agentOf({ as = null, env = process.env, computer = computerOf(), computerName = null, model = undefined, rules = settings } = {}) {
  const row = rules.agents.find(item => item.env.some(name => env[name])) ?? rules.fallback_agent;
  const named = (row.session_env ?? []).map(name => env[name]).find(value => typeof value === 'string' && sessionOf(value, rules));
  const session = named === undefined ? null : sessionOf(named, rules);
  const values = { harness: row.harness, agent: row.agent, computer, session };
  const computerId = fill(rules.agent_id.computer, values);
  const chosen = as ?? (env[settings.env.agent] || null);
  const agent_id = chosen ?? (session ? fill(rules.agent_id.session, values) : computerId);
  // The engine trims an agent id and cuts it at most_chars, so a longer or padded id would name some other agent.
  if (!agent_id || agent_id !== agent_id.trim() || agent_id.length > rules.agent_id.most_chars) {
    throw new CommandError(`An agent id is 1 to ${rules.agent_id.most_chars} characters with no space at either end.`, { status: 2 });
  }
  const modelId = model === undefined ? modelOf(row, { env, rules }) : model;
  return { agent_id, ai_id: aiIdOf(agent_id, rules), held_as: chosen || !session ? [] : [computerId], session: chosen ? null : session, harness: row.harness,
    app: row.app ?? null, model: modelId, provider: providerOf(modelId, rules) ?? row.provider ?? null, computer: computerName ?? computer };
}

/** An `ai` record id for an agent id or an id that already is one (command.json `engine.ai_type`). */
// A record id names its kind (`ai:codex`, `person:someone`); a bare name is an AI's, so it gets the `ai:` kind.
export const aiIdOf = (id, rules = settings) => (/^[^:\s]+:\S+$/.test(String(id)) ? String(id) : `${rules.engine.ai_type}:${id}`);

// ── Command line ─────────────────────────────────────────────────────────────────────────────────────────────────

const VALUE_FLAGS = new Set(['address', 'description', 'title', 'source-file', 'obligations-file', 'continuation-file', 'request-key', 'as', 'timeout', 'wait', 'summary', 'because', 'reason', 'priority', 'key', 'origin', 'harness', 'outcome', 'limit', 'status', 'to', 'can', 'from', 'taken-by', 'assignee', 'ag-ui', 'since', 'list', 'check-file', 'acceptance-file', 'input', 'store', 'pin', 'upload', 'in', 'after']);
// A flag given more than once keeps every value, in order (`--to A --to B`); the others keep the last.
const MULTI_FLAGS = new Set(['to', 'can', 'pin']);

/** The method run-an-engine-operation names first. A word that starts with @ is an address, which a call never names first. */
function opMethod(word) {
  const method = need(word, `Name the method: ${cliName()} run-an-engine-operation METHOD JSON, for example ${cliName()} run-an-engine-operation tools:list '{}'.`);
  if (method.startsWith('@')) throw new CommandError(`A call names its method, not an address: ${cliName()} run-an-engine-operation METHOD JSON (for example ${cliName()} run-an-engine-operation tools:list '{}'). --address ADDRESS is only for passing a method on.`, { status: 2 });
  return method;
}

/** argv -> { words, flags, rest }: `--name value` for VALUE_FLAGS, `--name` alone is true, everything after `--` is rest. */
export function parseArgs(argv) {
  const words = [], flags = {};
  const put = (name, value) => { flags[name] = MULTI_FLAGS.has(name) ? [...(flags[name] ?? []), value] : value; };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--') return { words, flags, rest: argv.slice(index + 1) };
    if (!value.startsWith('--') || value === '-') { words.push(value); continue; }
    const [name, inline] = value.slice(2).split(/=(.*)/s, 2);
    if (inline !== undefined) put(name, inline);
    else if (VALUE_FLAGS.has(name)) {
      if (argv[index + 1] === undefined) throw new CommandError(`--${name} needs a value.`, { status: 2 });
      put(name, argv[index += 1]);
    } else flags[name] = true;
  }
  return { words, flags, rest: [] };
}

const wholeNumber = (value, name) => {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw new CommandError(`--${name} is a whole number.`, { status: 2 });
  return number;
};
const need = (value, words) => { if (value === undefined || value === '') throw new CommandError(words, { status: 2 }); return value; };
const joined = list => (list.length ? list.join(' ') : undefined);
/** The route run-an-engine-operation, run-a-tool and the wake commands are sent with for their `--pin` flags: `{ pins }`, the computer ids in the order given (a
 *  repeated flag, or a comma list), each one the engine accepts (command.json `engine.pins`); `{}` when no --pin is given,
 *  so the call's envelope is unchanged. Refused before anything is sent. */
export function pinRouteOf(flags, { rules = settings } = {}) {
  if (flags.pin === undefined) return {};
  const { most, id_pattern } = rules.engine.pins;
  const pins = [flags.pin].flat().flatMap(value => value.split(','));
  if (pins.length > most) throw new CommandError(fill(rules.words.pin_too_many, { most, count: pins.length }), { status: 2 });
  const refused = pins.find(id => !new RegExp(id_pattern).test(id));
  if (refused !== undefined) throw new CommandError(fill(rules.words.pin_refused, { id: short(refused, 40) }), { status: 2 });
  return { pins };
}
/** The JSON object in `file` (a --check-file or --acceptance-file), or a refusal saying what it should hold. */
const readJsonFile = (file, name, example) => {
  let value;
  try { value = JSON.parse(readFileSync(String(file), 'utf8')); } catch (error) { throw new CommandError(`Could not read ${name} JSON from ${file}: ${error.message}`, { status: 2 }); }
  if (!object(value) && !(name === 'obligations' && Array.isArray(value))) throw new CommandError(`${name} is one JSON object${name === 'obligations' ? ' or array' : ''}, for example ${example}.`, { status: 2 });
  return value;
};
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value);
const validateEvidence = rows => Array.isArray(rows) && rows.length > 0 && rows.every(row => object(row) && typeof row.ref === 'string' && row.ref.trim() && typeof row.observation === 'string' && row.observation.trim());
export function validateCheck(check) {
  if (!object(check) || typeof check.outcome !== 'string' || !check.outcome.trim() || !validTime(check.checked_at) || !validateEvidence(check.evidence) || !Array.isArray(check.obligations))
    throw new CommandError('A check receipt needs outcome, an ISO checked_at time, evidence rows with ref and observation, and obligations (an empty array when none were requested).', { status: 2 });
  if (check.obligations !== undefined && (!Array.isArray(check.obligations) || check.obligations.some(row => !object(row) || typeof row.id !== 'string' || !row.id.trim() || typeof row.outcome !== 'string' || !row.outcome.trim() || !validateEvidence(row.evidence))))
    throw new CommandError('Each obligation check needs its id, outcome, and evidence rows with ref and observation.', { status: 2 });
  return check;
}
export function validateContinuation(value) {
  if (!object(value) || typeof value.owner !== 'string' || !/^ai:[A-Za-z0-9._:-]+$/.test(value.owner) || typeof value.action !== 'string' || !value.action.trim() || !validTime(value.after) || typeof value.reason !== 'string' || !value.reason.trim())
    throw new CommandError('A continuation needs owner ai:NAME, action, ISO after time, and reason.', { status: 2 });
  return value;
}
const validateSource = value => {
  if (!object(value) || typeof value.kind !== 'string' || !value.kind.trim() || typeof value.ref !== 'string' || !value.ref.trim()) throw new CommandError('A source needs kind and ref.', { status: 2 });
  return value;
};
const validateObligations = value => {
  if (!Array.isArray(value) || value.some(row => !object(row) || typeof row.id !== 'string' || !row.id.trim() || typeof row.outcome !== 'string' || !row.outcome.trim()) || new Set(value.map(row => row.id)).size !== value.length)
    throw new CommandError('Obligations are unique rows with id and outcome.', { status: 2 });
  return value;
};
export function validateAcceptance(value) {
  if (!object(value) || typeof value.outcome !== 'string' || !value.outcome.trim() || !object(value.target) || typeof value.target.type !== 'string' || !value.target.type.trim() || typeof value.target.id !== 'string' || !value.target.id.trim() || !Array.isArray(value.rules))
    throw new CommandError('Acceptance needs outcome, target type and id, and a rules array.', { status: 2 });
  return value;
}
export function checkForTask(check, task) {
  try { validateCheck(check); } catch { return false; }
  if (!task.acceptance) return false;
  const expected = task.acceptance.outcome;
  if (check.outcome !== expected) return false;
  const obligations = task.obligations ?? [];
  if (check.obligations.length !== obligations.length) return false;
  const byId = new Map(check.obligations.map(row => [row.id, row]));
  if (byId.size !== obligations.length) return false;
  for (const required of obligations) {
    const got = byId.get(required.id);
    if (!got || got.outcome !== required.outcome) return false;
  }
  return true;
}

/** Which of this AI's ids holds task `id`: its own, else an id it held work under before (held.json), else its own. */
export const holderOf = (me, held, id) => [me.agent_id, ...(me.held_as ?? [])].find(agent => held[`${agent} ${id}`] !== undefined) ?? me.agent_id;

/** The tasks this AI holds, newest last: { id, said }. */
export const holdingOf = (me, held) => Object.entries(held).flatMap(([key, kept]) => {
  const agent = key.slice(0, key.lastIndexOf(' ')), id = key.slice(key.lastIndexOf(' ') + 1);
  return [me.agent_id, ...(me.held_as ?? [])].includes(agent) ? [{ id, said: typeof kept === 'object' ? kept?.said ?? '' : '' }] : [];
});

/** The task commands. Each is one read or one move through its Workshop task tool (command.json `tasks.tools`), run by
 *  run-a-task-move.mjs; keep-taking-tasks-and-run-each-one takes and moves tasks through the same tools. `tasks.actions` maps
 *  each move command to the action the task row takes. */
export const TASK_COMMANDS = new Set(['list-tasks', 'show-a-task', 'print-a-tasks-whole-result', 'give-a-task', 'say-words-to-an-ai-chat', 'take-a-task', 'list-who-can-take-a-task', ...Object.keys(settings.tasks.actions)]);

/** The wake commands, each the one wake operation it runs (`schedules`). */
export const WAKE_COMMANDS = { 'list-the-tool-wakes': 'list', 'switch-on-a-tool-wake': 'on', 'switch-off-a-tool-wake': 'off', 'cancel-a-run-a-wake-started': 'cancel' };

/** Every command word: the rows of command.json `commands`. */
export const COMMAND_WORDS = new Set(settings.commands.rows.map(row => row.word));

/** The refusal of a word that is no command: `Unknown command WORD.` and, when the word was a command that was renamed
 *  (command.json `commands.refused_words`), the words to use instead and why it was renamed, so a program that still names the
 *  old word (a carrier's kept announcement, a script) is told what to change and never left with a bare refusal. */
const unknownCommand = word => {
  const renamed = settings.commands.refused_words.find(row => row.name === word);
  return new CommandError(`Unknown command ${word}. ${renamed ? `It was renamed: use ${renamed.use_instead.map(instead => `${cliName()} ${instead}`).join(' or ')}. ${renamed.why} ` : ''}Run ${cliName()} help.`, { status: 2 });
};

/** A record id, `<kind>:<name>` (ai:codex-on-mac, person:someone, a task's record id): refused whole when it is not one. */
export function recordIdOf(value, name) {
  if (typeof value !== 'string' || !/^[^:\s]+:\S+$/.test(value)) throw new CommandError(`${name} is a record id, <kind>:<name>, for example ai:codex-on-mac or person:someone.`, { status: 2 });
  return value;
}
/** The reads of run-a-task-move.mjs for records named by id: a task is the task kind's record, and any other record is labelled by its kind. */
const taskRef = id => ({ type: taskRules.task_kind, id: recordIdOf(id, 'A task') });
/** The words a task asks for, as the rows read them: its outcome, else its description, else its title. */
const wordsOf = task => [task.outcome, task.description, task.title].find(words => typeof words === 'string' && words.trim() !== '') ?? '';
/** The states a task ends in (the rows' terminal states): `give-a-task --wait` returns once a task is in one of them. */
// A settled state counts as finished (task-moves.json: Done is settled and may be reopened; Broken and Not needed are
// settled and terminal), so --wait ends on Done. A pack made before `settled` marks its finished states terminal.
const finishedStates = taskRules.states.filter(state => state.settled || state.terminal).map(state => state.key);
/** The state a take moves a task into (the rows' `take` transition), so list-who-can-take-a-task counts the tasks each one holds. */
const takenState = taskRules.transitions.find(edge => edge.action === 'take').to;
const recordRef = id => ({ type: recordIdOf(id, 'A record').split(':')[0], id });
/** What a take reads when no task is named: the tasks a take may move (with --from, only those one giver sent or one
 *  producer made: a task a workflow gives names nobody as its giver and that workflow as its source, as each task of one
 *  list workflow:give-one-task-per-row-of-a-list gives does), and the caller's own record. */
const takeReads = (me, from) => ({ tasks: { statuses: wordsOfStates(statesFrom('take')), ...(from !== undefined ? { matching: [{ sent_by: { in: [from] } }, { 'source.ref': { in: [from] } }] } : {}) }, ids: [recordRef(me.ai_id)] });
const statusOf = word => {
  if (!declaredStates().includes(stateOfWord(word))) throw new CommandError(`--status is one of ${declaredStates().join(', ')}.`, { status: 2 });
  return word;
};
const priorityOf = word => {
  if (!taskRules.priorities.includes(word)) throw new CommandError(`--priority is one of ${taskRules.priorities.join(', ')}.`, { status: 2 });
  return word;
};

/** The addressed transport run-a-task-move.mjs expects, `resource(address, method, input, key)`: each call answered whole. */
export const resourceOf = (client, { rules = settings, store = null } = {}) => tasksIn((address, method, input, key) =>
  opWhole(client, address, method, input, { requestKey: key ?? randomUUID(), rules }), store);
/** The database whose tables keep this person's tasks (command.json `tasks.store`): the held connection name given with
 *  --store, kept for the next command, or the one kept before; null when none was ever given (the records door keeps them). */
function tasksStoreOf(context, rules = settings) {
  const given = context.flags?.[rules.tasks.store.flag];
  if (typeof given === 'string' && given) { context.state.keepTasksStore?.(given); return { credential_name: given }; }
  const kept = context.state.tasksStore?.();
  return kept ? { credential_name: kept } : null;
}
/** The record types list-who-can-take-a-task reads: the store's when the tasks are kept in tables. */
const whoTypes = (store, rules = settings) => (store ? rules.tasks.store.who_types : rules.tasks.who_types);

/** Runs one Workshop tool by its id with `input` at the door: tools:run, answered whole. Answers the tool's own answer. */
export async function toolCall(client, tool, input, { idempotent = false, rules = settings } = {}) {
  const requestKey = randomUUID(), method = rules.engine.tools_run, request = { tool, input };
  const first = await client.op(null, method, request, { idempotent, requestKey });
  const answer = bytePageOf(first) ? await wholeAnswer(client, null, method, request, first, { requestKey, rules }) : first;
  return object(answer) && Object.hasOwn(answer, 'result') ? answer.result : answer;
}

/** The route a call of one Workshop tool is sent with: the `need` of the tool's run template (tools:list with `tool`, the
 *  row's invoke block as the engine gives it), passed through untouched. A need that names no door and no computer
 *  capability is no route (the same as none), so such a call is sent exactly as it was before routes existed. */
export async function routeOf(client, tool, { rules = settings, pins = [] } = {}) {
  // A copied tool may exist only on the selected computer; read its own declared need there too.
  const row = await client.op(null, rules.engine.tools_list, { tool }, { idempotent: true, ...(pins.length ? { route: { pins } } : {}) });
  const need = row?.run?.need;
  const names = list => Array.isArray(list) && list.length > 0;
  return names(need?.local_doors) || names(need?.capabilities) ? { need } : {};
}

/** The call one task command makes: { call, input, read, wait? }. `call` names its tool in command.json `tasks.tools`
 *  (see, give, take, who, change, finish). `read` is what run-a-task-move.mjs reads for it; a move by id also reads its task
 *  (main), and its assignees and continuation owner are named here. `me` is agentOf(); `held` is what this AI last took
 *  (a move is made as the id that took the task). */
export function argumentsFor(command, { words, flags }, { me, held = {}, requestKey = randomUUID(), rules = settings } = {}) {
  const [first, ...more] = words;
  const idFor = verb => taskRef(need(first, `Name the task: ${cliName()} ${verb} ID.`)).id;
  const move = (verb, action, extra) => {
    const id = idFor(verb);
    const named = [...(extra.assignees ?? []), ...(extra.continuation ? [extra.continuation.owner] : [])].map(recordRef);
    return { call: action === 'finish' ? 'finish' : 'change', input: { as: aiIdOf(holderOf(me, held, id), rules), id, action, ...extra }, read: { ids: named } };
  };
  // A repeated --to is a list (parseArgs); one given as a single value is a list of one.
  const handsTo = () => [flags.to ?? []].flat().map(id => recordIdOf(id, '--to'));
  switch (command) {
    case 'show-a-task':
    case 'print-a-tasks-whole-result': {
      const id = idFor(command);
      return { call: 'see', input: { id }, read: { ids: [taskRef(id)] } };
    }
    case 'list-tasks': {
      if (first !== undefined) throw new CommandError(`${cliName()} list-tasks names no task; read one with ${cliName()} show-a-task ID.`, { status: 2 });
      const where = {
        ...(flags.from !== undefined ? { sent_by: recordIdOf(flags.from, '--from') } : {}),
        ...(flags['taken-by'] !== undefined ? { taken_by: recordIdOf(flags['taken-by'], '--taken-by') } : {}),
      };
      const status = flags.status === undefined ? undefined : statusOf(flags.status);
      const limit = wholeNumber(flags.limit, 'limit') ?? rules.tasks.list_limit;
      return {
        call: 'see',
        input: { ...(status !== undefined ? { status } : {}), ...where, ...(flags.assignee !== undefined ? { assignee: recordIdOf(flags.assignee, '--assignee') } : {}), limit },
        read: { tasks: { ...(Object.keys(where).length ? { where } : {}), ...(status !== undefined ? { statuses: wordsOfStates([stateOfWord(status)]) } : {}) } },
      };
    }
    case 'give-a-task':
    case 'say-words-to-an-ai-chat': {
      const chat = command === 'say-words-to-an-ai-chat';
      const description = need(joined(words), chat ? `Say the words: ${cliName()} say-words-to-an-ai-chat WORDS --in CHAT | --after ID.` : `Say the task: ${cliName()} give-a-task WORDS [--to ID]...`);
      if (chat && flags.in === undefined && flags.after === undefined) throw new CommandError(`Name the chat: ${cliName()} say-words-to-an-ai-chat WORDS --in CHAT, or --after ID to go on from a turn.`, { status: 2 });
      if (!chat && (flags.in !== undefined || flags.after !== undefined)) throw new CommandError(`Words for a chat are said with ${cliName()} say-words-to-an-ai-chat WORDS --in CHAT | --after ID.`, { status: 2 });
      const assignees = handsTo();
      const acceptance = flags['acceptance-file'] ? validateAcceptance(readJsonFile(flags['acceptance-file'], 'acceptance', '{"outcome":"...","target":{"type":"...","id":"..."},"rules":[...]}')) : null;
      if (acceptance && flags.outcome !== undefined && flags.outcome !== acceptance.outcome) throw new CommandError('--outcome must exactly match acceptance.outcome.', { status: 2 });
      return {
        call: 'give', wait: flags.wait,
        input: {
          as: me.ai_id, key: flags.key ?? requestKey, description,
          ...(flags.title !== undefined ? { title: flags.title } : {}),
          ...(assignees.length ? { assignees } : {}),
          ...(flags.priority !== undefined ? { priority: priorityOf(flags.priority) } : {}),
          ...(flags.outcome !== undefined ? { outcome: flags.outcome } : acceptance ? { outcome: acceptance.outcome } : {}),
          ...(flags.in !== undefined ? { source: validateSource({ kind: rules.tasks.turn_source_kind, ref: flags.in }) }
            : flags['source-file'] ? { source: validateSource(readJsonFile(flags['source-file'], 'source', '{"kind":"repository","ref":"..."}')) } : {}),
          ...(flags['obligations-file'] ? { obligations: validateObligations(readJsonFile(flags['obligations-file'], 'obligations', '[{"id":"...","outcome":"..."}]')) } : {}),
          // A turn says what its answer looks like, so the AI that takes it can finish it with its reply.
          ...(chat ? { asks: rules.tasks.turn_asks } : {}),
          ...(acceptance ? { acceptance } : {}),
        },
        read: { ids: assignees.map(recordRef) },
        ...(flags.after !== undefined ? { after: taskRef(flags.after).id } : {}),
      };
    }
    case 'take-a-task':
      if (first) return { call: 'take', input: { as: me.ai_id, id: taskRef(first).id, ...(flags['only-mine'] ? { only_mine: true } : {}) }, read: { ids: [taskRef(first)] } };
      return { call: 'take', input: { as: me.ai_id, ...(flags['only-mine'] ? { only_mine: true } : {}) }, read: takeReads(me, flags.from === undefined ? undefined : recordIdOf(flags.from, '--from')) };
    case 'list-who-can-take-a-task':
      return { call: 'who', input: { ...(flags.can !== undefined ? { can: [flags.can].flat() } : {}), ...(flags.live === true ? { live_only: true } : {}) }, read: { types: rules.tasks.who_types, tasks: { statuses: wordsOfStates([takenState]) } } };
    case 'finish-a-task':
    case 'mark-a-task-failed': {
      const result = need(joined(more), `Say what came of it: ${cliName()} ${command} ID "RESULT".`);
      return move(command, rules.tasks.actions[command], { result, ...(command === 'finish-a-task' ? { summary: flags.summary ?? result.split('\n')[0].slice(0, 300) } : {}),
        ...(flags['check-file'] ? { check: validateCheck(readJsonFile(flags['check-file'], 'check', '{"outcome":"...","checked_at":"...","evidence":[{"ref":"...","observation":"..."}],"obligations":[]}')) } : {}) });
    }
    case 'save-what-a-finished-task-must-show':
      return move(command, rules.tasks.actions[command], { acceptance: validateAcceptance(readJsonFile(need(flags['acceptance-file'], 'Name the saved consumer acceptance: --acceptance-file JSON.'), 'acceptance', '{"outcome":"...","target":{"type":"...","id":"..."},"rules":[...]}')) });
    case 'say-what-blocks-a-task':
      return move(command, rules.tasks.actions[command], { words: need(joined(more), `Say what is in the way: ${cliName()} say-what-blocks-a-task ID "WORDS" (when nothing is: ${cliName()} say-nothing-blocks-a-task ID).`) });
    case 'say-nothing-blocks-a-task':
      return move(command, rules.tasks.actions[command], {});
    case 'give-a-task-back':
      return move(command, rules.tasks.actions[command], { ...(flags.because ? { because: flags.because } : {}), ...(flags['continuation-file'] ? { continuation: validateContinuation(readJsonFile(flags['continuation-file'], 'continuation', '{"owner":"ai:...","action":"...","after":"...","reason":"..."}')) } : {}) });
    case 'make-a-task-wait-for-its-next-step':
      return move(command, rules.tasks.actions[command], { continuation: validateContinuation(readJsonFile(need(flags['continuation-file'], 'Say who owns the next step and when: --continuation-file JSON.'), 'continuation', '{"owner":"ai:...","action":"...","after":"...","reason":"..."}')) });
    case 'resume-a-waiting-task':
      return move(command, rules.tasks.actions[command], { because: need(flags.because, 'Say what changed after reviewing the existing effects: --because WORDS.') });
    case 'hand-a-task-to-someone-else': {
      const assignees = handsTo();
      if (!assignees.length) throw new CommandError(`Say who takes it next: ${cliName()} hand-a-task-to-someone-else ID --to ID (repeat --to for more).`, { status: 2 });
      return move(command, rules.tasks.actions[command], { assignees, ...(flags.because ? { because: flags.because } : {}) });
    }
    case 'edit-a-task-you-gave': {
      const input = {
        ...(flags.description !== undefined ? { description: flags.description } : {}),
        ...(flags.title !== undefined ? { title: flags.title } : {}),
        ...(flags.outcome !== undefined ? { outcome: flags.outcome } : {}),
        ...(flags['source-file'] ? { source: validateSource(readJsonFile(flags['source-file'], 'source', '{"kind":"repository","ref":"..."}')) } : {}),
        ...(flags['obligations-file'] ? { obligations: validateObligations(readJsonFile(flags['obligations-file'], 'obligations', '[{"id":"...","outcome":"..."}]')) } : {}),
        ...(flags.to !== undefined ? { assignees: handsTo() } : {}),
        ...(flags.priority !== undefined ? { priority: priorityOf(flags.priority) } : {}),
      };
      if (!Object.keys(input).length) throw new CommandError('Name at least one field to change with --description, --title, --outcome, --source-file, --obligations-file, --to, or --priority.', { status: 2 });
      return move(command, rules.tasks.actions[command], input);
    }
    case 'take-back-a-task-you-gave': return move(command, rules.tasks.actions[command], { because: need(flags.reason, 'Say why: --reason "WHY".') });
    case 'delete-a-finished-task': return move(command, rules.tasks.actions[command], {});
    default: throw unknownCommand(command);
  }
}

/** This AI's `ai` record as print-this-ais-record-as-a-row-to-keep answers it: the record it already has (its other cells kept as they are; a new
 *  record starts from `ai_record.new`) with its fact cells set: `owner` (the account the door answered for, never typed
 *  by the AI), `agent_id`, `app`, `model`, `provider`, `computer`, `harness`, `where` (repository and branch, never a
 *  path), `working_on` (the task it holds, or null) and `live.seen_at` now. No name is written. `facts` is
 *  { repository, branch, holding } (placeOf, holdingOf). */
export function aiRecordOf(me, { account, held = null, now = new Date(), repository = null, branch = null, holding = [] } = {}, rules = settings) {
  const card = rules.agent_card;
  const where = repository ? fill(card.where_in_repository, { repository, branch: branch ?? card.no_branch }) : card.where;
  const latest = holding.at(-1);
  const working_on = latest ? fill(holding.length > 1 ? card.working_on_more : card.working_on, { doing: short(latest.said || latest.id, card.doing_chars), more: holding.length - 1 }) : null;
  const before = object(held) ? held : rules.ai_record.new;
  return { ...before, owner: account, agent_id: me.agent_id, app: me.app, model: me.model, provider: me.provider, computer: me.computer, harness: me.harness,
    where, working_on, live: { ...rules.ai_record.new.live, ...(object(before.live) ? before.live : {}), seen_at: now.toISOString() } };
}


/** Where this AI works, as its card says it: the repository's name and branch from git in the current folder, or {}
 *  outside a repository. Only names: the remote's last part (never its address, which may carry a sign-in) or the top
 *  folder's own name, each cut to place_chars printable characters. */
export function placeOf({ cwd = resolvePath(process.env.WF_WORK_PLACE ?? '.'), exec = run, rules = settings } = {}) {
  const git = args => exec('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 });
  const clean = value => String(value ?? '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, rules.agent_card.place_chars) || null;
  const top = git(['rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD']);
  if (top.status !== 0) return {};
  const [folder = '', head = ''] = String(top.stdout).trim().split('\n');
  const remote = git(['config', '--get', 'remote.origin.url']);
  const fromRemote = remote.status === 0 ? String(remote.stdout).trim().replace(/\/+$/, '').split(/[/:]/).pop().replace(/\.git$/, '') : '';
  return { repository: clean(fromRemote) ?? clean(basename(folder)), branch: head === 'HEAD' ? null : clean(head) };
}

// ── The account key ──────────────────────────────────────────────────────────────────────────────────────────────


/**
 * Where this computer keeps the key: the macOS Keychain item, else the 0600 file. `exec` is spawnSync's shape.
 * With `account` (an account id) the key is that account's own Keychain entry (`<keychain_account>:<id>`) or file (`<key_file>.<id>`),
 * so several accounts on one computer never overwrite each other; with none it is the single entry it has always been.
 */
/** `value` when it is a credential of a kind the door takes (command.json `bearers.shapes`), else null. Nothing here names a
 *  prefix: a new kind of key or token is a new row. */
export const bearerOf = (value, rules = settings) => (typeof value === 'string' && rules.bearers.shapes.some(row => new RegExp(row.pattern).test(value)) ? value : null);

export function keyStore({ rules = settings, home = homedir(), platform = process.platform, exec = run, account = null } = {}) {
  if (account !== null && !/^[A-Za-z0-9_-]{1,80}$/.test(String(account))) throw new CommandError('An account id is letters, digits, dashes and underscores.');
  const file = account === null ? expand(rules.key_file, home, { rules, platform }) : `${expand(rules.key_file, home, { rules, platform })}.${account}`;
  const holder = account === null ? rules.keychain_account : `${rules.keychain_account}:${account}`;
  const keychain = platform === 'darwin';
  const asks = ['/usr/bin/security', ['find-generic-password', ...(account === null ? [] : ['-a', holder]), '-s', rules.keychain_item, '-w']];
  return {
    where: keychain ? `the Keychain item ${rules.keychain_item}${account === null ? '' : ` for ${account}`}` : file,
    // The program `read` asks (`readAhead`), or null when the key is a file.
    reads: keychain ? asks : null,
    read() {
      if (keychain) {
        const answer = exec(...asks, { stdio: ['ignore', 'pipe', 'ignore'] });
        const key = answer.status === 0 ? String(answer.stdout).trim() : '';
        return bearerOf(key, rules);
      }
      try { return bearerOf(readFileSync(file, 'utf8').trim(), rules); } catch { return null; }
    },
    // The value goes to `security -i` on standard input, never into an argument another process can list.
    write(key) {
      if (bearerOf(key, rules) === null) throw new CommandError('The account answered something that is not a key this command takes.');
      if (keychain) {
        const answer = exec('/usr/bin/security', ['-i'], { input: `add-generic-password -U -a ${holder} -s ${rules.keychain_item} -w ${key}\n`, stdio: ['pipe', 'ignore', 'pipe'] });
        if (answer.status !== 0) throw new CommandError(`The key could not be kept in the Keychain (${String(answer.stderr ?? '').trim() || answer.status}).`);
        return;
      }
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(`${file}.new`, `${key}\n`, { mode: 0o600 });
      renameSync(`${file}.new`, file);
      chmodSync(file, 0o600);
    },
    forget() {
      if (keychain) exec('/usr/bin/security', ['delete-generic-password', ...(account === null ? [] : ['-a', holder]), '-s', rules.keychain_item], { stdio: 'ignore' });
      else rmSync(file, { force: true });
    },
  };
}

/**
 * Where this computer keeps the sign-in `sign-in` made (command.json `grant`): the Keychain item `grant.keychain_item`,
 * holding the sign-in as one base64url word written through `security -i` on standard input, else the 0600 file
 * `grant.file` in the state folder. `read()` answers { access_token, refresh_token, expires_at_ms, client_id, origin }
 * or null.
 */
export function grantStore({ rules = settings, home = homedir(), platform = process.platform, exec = run } = {}) {
  const file = join(expand(rules.state_folder, home, { rules, platform }), rules.grant.file);
  const keychain = platform === 'darwin';
  const decode = text => {
    try { const grant = JSON.parse(Buffer.from(String(text).trim(), 'base64url').toString('utf8')); return object(grant) && typeof grant.access_token === 'string' ? grant : null; } catch { return null; }
  };
  const asks = ['/usr/bin/security', ['find-generic-password', '-a', rules.keychain_account, '-s', rules.grant.keychain_item, '-w']];
  return {
    where: keychain ? `the Keychain item ${rules.grant.keychain_item}` : file,
    // The program `read` asks (`readAhead`), or null when the sign-in is a file.
    reads: keychain ? asks : null,
    read() {
      if (keychain) {
        const answer = exec(...asks, { stdio: ['ignore', 'pipe', 'ignore'] });
        return answer.status === 0 ? decode(answer.stdout) : null;
      }
      try { return decode(readFileSync(file, 'utf8')); } catch { return null; }
    },
    write(grant) {
      const word = Buffer.from(JSON.stringify(grant)).toString('base64url');
      if (keychain) {
        const answer = exec('/usr/bin/security', ['-i'], { input: `add-generic-password -U -a ${rules.keychain_account} -s ${rules.grant.keychain_item} -w ${word}\n`, stdio: ['pipe', 'ignore', 'pipe'] });
        if (answer.status !== 0) throw new CommandError(rules.words.sign_in_not_kept, { detail: fill(rules.words.details.sign_in_not_kept, { why: String(answer.stderr ?? '').trim() || answer.status }) });
        return;
      }
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(`${file}.new`, `${word}\n`, { mode: 0o600 });
      renameSync(`${file}.new`, file);
      chmodSync(file, 0o600);
    },
    forget() {
      if (keychain) exec('/usr/bin/security', ['delete-generic-password', '-a', rules.keychain_account, '-s', rules.grant.keychain_item], { stdio: 'ignore' });
      else rmSync(file, { force: true });
    },
  };
}

const form = values => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(values).toString() });
async function asJson(response, what, rules = settings) {
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new CommandError(rules.words.sign_in_step_failed, { detail: fill(rules.words.details.sign_in_step_failed, { what, why: value.error_description ?? value.error ?? response.status }) });
  return value;
}
// A renewal answer that brings no new refresh token leaves the kept one in place (RFC 6749 section 6: the server MAY issue a new
// one); dropping it signed this computer out an hour later (Nov 17 2026, 8:49 PM CST).
// `asked` is the scope the sign-in asked for when the person approved it, kept so a command that now asks for more signs in again
// (asksNothingNew); a renewal keeps what the first sign-in asked.
const grantOf = (tokens, { client_id, origin, now = Date.now, found, rules = settings, asked = null }) => ({ access_token: tokens.access_token, refresh_token: tokens.refresh_token ?? found?.refresh_token ?? null,
  expires_at_ms: Number.isFinite(tokens.expires_in) ? now() + tokens.expires_in * 1000 : null, client_id, origin,
  token_endpoint: found.token_endpoint, revocation_endpoint: found.revocation_endpoint ?? null, resource: found.resource, asked });

/** Whether a kept sign-in was asked for every scope this command asks for now (command.json `scope`). One kept before the
 *  asked scope was recorded, or asked for less, is not: `sign-in` signs in again, so a scope added to the command reaches the
 *  person's next sign-in without a flag (Nov 19 2026: grants:offer was added, and the sign-in command kept the old sign-in). What the
 *  person approved is the server's to say; this compares what was asked, so choosing Read only does not make every login
 *  ask again. */
export const asksNothingNew = (grant, scope = settings.scope) => {
  const asked = new Set(typeof grant?.asked === 'string' ? grant.asked.split(' ').filter(Boolean) : []);
  return String(scope).split(' ').filter(Boolean).every(word => asked.has(word));
};

/** What the sign-in server says about itself and the resource it signs in to. The resource's RFC 9728 document is read from the
 *  door the program will call (`resourceDoor`, an MCP address; the issuer's own /mcp when none is given), never from the issuer's
 *  root; its `authorization_servers[0]` names the server whose RFC 8414 document gives the endpoints. */
export async function discover(origin, { fetchImpl = fetch, resourceDoor = `${origin}/mcp`, rules = settings } = {}) {
  const resource = await asJson(await fetchImpl(new URL(rules.protected_resource_path, resourceDoor)), 'Reading the sign-in resource', rules);
  if (typeof resource.resource !== 'string') throw new CommandError(rules.words.sign_in_step_failed, { detail: fill(rules.words.details.sign_in_step_failed, { what: 'Reading the sign-in resource', why: 'it names no resource' }) });
  const named = resource.authorization_servers?.[0];
  const issuer = typeof named === 'string' && URL.canParse(named) ? new URL(named).origin : origin;
  const server = await asJson(await fetchImpl(`${issuer}/.well-known/oauth-authorization-server`), 'Reading the sign-in server', rules);
  for (const name of ['authorization_endpoint', 'token_endpoint']) if (typeof server[name] !== 'string') throw new CommandError(rules.words.sign_in_step_failed, { detail: fill(rules.words.details.sign_in_step_failed, { what: 'Reading the sign-in server', why: `it names no ${name}` }) });
  return { authorization_endpoint: server.authorization_endpoint, token_endpoint: server.token_endpoint, revocation_endpoint: server.revocation_endpoint ?? null, resource: resource.resource };
}

/** A kept sign-in renewed at its origin's /oauth/token with its refresh token. A refused renewal means the sign-in ended. */
export async function refreshGrant(grant, { fetchImpl = fetch, rules = settings, now = Date.now } = {}) {
  const response = await fetchImpl(grant.token_endpoint, form({ grant_type: 'refresh_token', refresh_token: grant.refresh_token, client_id: grant.client_id }));
  if (response.status === 400 || response.status === 401) throw new CommandError(rules.words.sign_in_ended, { status: 3 });
  // A server that is busy or down has not ended the sign-in: say to wait, never to sign in again.
  if (response.status === 429 || response.status >= 500) throw new CommandError(rules.words.sign_in_busy, { status: 4, detail: fill(rules.words.details.sign_in_step_failed, { what: 'Renewing this computer\'s sign-in', why: response.status }) });
  return grantOf(await asJson(response, 'Renewing this computer\'s sign-in', rules), { client_id: grant.client_id, origin: grant.origin, now, rules, found: grant, asked: grant.asked ?? null });
}

const endsSoon = (grant, rules, now) => Boolean(grant.refresh_token) && Number.isFinite(grant.expires_at_ms) && grant.expires_at_ms - now() < rules.grant.refresh_before_seconds * 1000;

/** Runs `work` holding this computer's one sign-in lock (a folder made atomically in the state folder), so one renewal is in flight
 *  at a time across every process. A lock older than `lock_stale_seconds` is a dead process's and is taken over. */
async function withSignInLock(work, { rules = settings, home = homedir() } = {}) {
  const folder = expand(rules.state_folder, home, { rules });
  const lock = join(folder, rules.grant.lock);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const until = Date.now() + rules.grant.lock_wait_seconds * 1000;
  for (;;) {
    try { mkdirSync(lock); break; } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let age = 0;
      try { age = Date.now() - statSync(lock).mtimeMs; } catch { continue; }
      if (age > rules.grant.lock_stale_seconds * 1000 || Date.now() > until) { rmSync(lock, { recursive: true, force: true }); continue; }
      await pause(25 + Math.random() * 50);
    }
  }
  try { return await work(); } finally { rmSync(lock, { recursive: true, force: true }); }
}

/** The sign-in renewed once for every process that found it ending: under the lock the stored sign-in is read again and used if another
 *  process has renewed it; a refused renewal is read against the store again before it is called ended, since the process that won may
 *  have written the new one between. */
async function renewedGrant(grant, { grants, fetchImpl, rules, now, home }) {
  return withSignInLock(async () => {
    const stored = grants.read() ?? grant;
    if (!endsSoon(stored, rules, now)) return stored;
    try {
      const next = await refreshGrant(stored, { fetchImpl, rules, now });
      grants.write(next);
      return next;
    } catch (error) {
      const again = grants.read();
      if (again && again.refresh_token !== stored.refresh_token && !endsSoon(again, rules, now)) return again;
      // The server said the sign-in is over (400 or 401, not busy): keep that in the store, so no later run asks it again; a new login replaces it.
      if (error.status === 3) grants.write({ ...stored, ended: true });
      throw error;
    }
  }, { rules, home });
}

/** The credential for this run: {CLI}_KEY (a machine with no Keychain or file), else the sign-in
 *  login kept, else the kept key, renewed first when it ends within `grant.refresh_before_seconds`. { kind: 'key'|'sign-in', bearer, where,
 *  origin? }, or null when there is none. */
export async function credentialFor({ env = process.env, store = keyStore(), grants = grantStore(), fetchImpl = fetch, rules = settings, now = Date.now, home = homedir() } = {}) {
  if (env[rules.env.key]) {
    // A key the person put in {CLI}_KEY is sent as given or not at all: one of no declared kind is refused, never swapped for the kept key.
    if (bearerOf(env[rules.env.key], rules) === null) throw new CommandError(fill(rules.bearers.refused, { kinds: rules.bearers.shapes.map(row => row.kind).join(', ') }), { status: 2 });
    return { kind: 'key', bearer: env[rules.env.key], where: rules.env.key };
  }
  // A sign-in this person made (`{cli} sign-in`) is the newer word: it comes before a key an app kept, which an engine that
  // admits only the sign-in tool's passes and API keys would refuse.
  let grant = grants.read();
  if (!grant) {
    const key = store.read();
    return key ? { kind: 'key', bearer: key, where: store.where } : null;
  }
  if (grant.ended === true) throw new CommandError(rules.words.sign_in_ended, { status: 3 });
  if (endsSoon(grant, rules, now)) grant = await renewedGrant(grant, { grants, fetchImpl, rules, now, home });
  return { kind: 'sign-in', bearer: grant.access_token, where: grants.where, origin: grant.origin, resource: grant.resource };
}

// ── The door ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** Where this computer's local door is declared (./local-door.mjs): the engine config files `computer_config_files` names (the app
 *  writes them on every launch), then the app `mac_app` names, then the node running this program when it is an app's own
 *  (Contents/MacOS/node; an app installed anywhere else than `mac_app`). */
export function localDoorSources({ rules = settings, home = homedir(), execPath = process.execPath } = {}) {
  const inApp = basename(dirname(execPath)) === 'MacOS';
  return { configs: rules.computer_config_files.map(file => expand(file, home)),
    runtimes: [join(rules.mac_app, 'Contents', 'MacOS', 'node'), ...(inApp ? [execPath] : [])] };
}

/** The Mac app's local door on this computer, or null when nothing declares one. */
export function findLocalDoor(where = {}) {
  try { return localDoorAddress(localDoorSources(where)); } catch { return null; }
}

/** The line said on stderr when a call goes to another door because this computer declares no local door. With `verbose`, the
 *  technical line follows: every file looked at and the door the call went to instead. */
export function noLocalDoorWords(door, { verbose = false, ...where } = {}) {
  let tried = [];
  try { localDoorAddress(localDoorSources(where)); } catch (error) { tried = error.tried ?? []; }
  const rules = where.rules ?? settings;
  return [fill(rules.words.no_local_door, { name: door.name }), ...(verbose ? [fill(rules.words.details.no_local_door, { tried: tried.join(', '), mcp: door.mcp })] : [])].join(' ');
}

/** The line said on stderr after a call: the door that answered it, and the computers it was pinned to (`verbose` adds its address). */
export function answeredByWords(door, pins, { rules = settings, verbose = false } = {}) {
  return [fill(rules.words.answered_by, { name: door.name }) + (pins?.length ? fill(rules.words.answered_pinned, { pins: pins.join(', ') }) : ''),
    ...(verbose ? [fill(rules.words.details.answered_by, { mcp: door.mcp })] : [])].join(' ');
}

/** The computer an unpinned call is sent to once more, or null: the call was refused with `engine.needs_computer.code` (the
 *  credential the person's secret row keeps only on another computer) and the refusal's detail names that computer in
 *  `engine.needs_computer.field`, an id the engine's pin rule accepts. A pinned call is never sent on (the person chose its
 *  computer), and a refusal with no such field is said as it is: the field is read, never the words. */
export function needsComputerOf(error, pins, { rules = settings } = {}) {
  const { code, field } = rules.engine.needs_computer;
  if ((pins?.length ?? 0) > 0 || error?.code !== code) return null;
  const computer = error.answer?.detail?.[field];
  return typeof computer === 'string' && new RegExp(rules.engine.pins.id_pattern).test(computer) ? computer : null;
}

/** One send, and at most one more: `send(client, pins)` answers the call through `client` with the route `pins` (the
 *  computers asked, [] for none). An unpinned call refused because its credential is kept only on another computer
 *  (needsComputerOf) is sent once more, pinned to that computer, through `clientFor(computer)`: the door a pinned call goes to,
 *  whose meeting point carries it only to a computer the person's own account announced. `said(words)` is told why before
 *  the second send. Answers { answer, client, pins }: the answer, and the client and pins that answered it. A pinned call, a
 *  refusal with no computer field and the second send's own refusal are thrown as they are, so there is never a third send.
 *  Every caller of a door goes through this one helper: the person's run-an-engine-operation and run-a-tool (main) and a program's (door-op.mjs). */
export async function sendFollowingTheCopy({ client, pins = [], send, clientFor, said = () => {}, rules = settings }) {
  try {
    return { answer: await send(client, pins), client, pins };
  } catch (error) {
    const computer = needsComputerOf(error, pins, { rules });
    if (computer === null) throw error;
    said(fill(rules.words.needs_computer_hop, { computer }));
    const there = await clientFor(computer);
    const hop = [computer];
    return { answer: await send(there, hop), client: there, pins: hop };
  }
}

/** The door this run talks to: `asked` (--origin or {CLI}_ORIGIN); else, for the account's key or a sign-in made for this site, the Mac app's local door
 *  when this computer has one; else the origin a sign-in was made at, else the declared address (`declared`, {CLI}_ORIGIN); with none the run is
 *  refused. { mcp, origin, name, local, public (the declared address), localMcp }: `localMcp` is this computer's local door, named when another door refuses the key. */
/** The sign-in servers (origins) a door names in its protected-resource document (RFC 9728); none when it does not answer. */
async function engineServersOf(door, { fetchImpl, rules }) {
  if (!door) return [];
  const document = await fetchImpl(new URL(rules.protected_resource_path, door)).then(answer => (answer.ok ? answer.json() : null)).catch(() => null);
  return (Array.isArray(document?.authorization_servers) ? document.authorization_servers : []).filter(name => typeof name === 'string' && URL.canParse(name)).map(name => new URL(name).origin);
}


/** Whether a sign-in's pass was made for the site this computer's app serves (the declared site's own door): such a pass goes to this
 *  computer's local door, which admits a pass of its issuer; a pass made for another site never does. */
const passIsForThisSite = (credential, declared) => {
  try { return declared !== null && new URL(credential.resource ?? `${credential.origin}/mcp`).origin === declared; } catch { return false; }
};

export function doorFor({ asked = null, credential = null, declared = null, pinned = false, rules = settings, localMcp = findLocalDoor({ rules }) } = {}) {
  // The engine a run talks to: the one asked for (--origin, {CLI}_ORIGIN); else, for a kept key or a sign-in, this computer's own
  // (the engine admits a pass of its issuer at its loopback address; a sign-in made for another site stays with that site, and so does a pinned call: only the gateway meets a pin at the computer it names, the local door answers as itself); else, for a sign-in,
  // the one its pass was made for (`resource`: the pass names it, so no host is compared and no other engine is tried); else the declared
  // address, else the sign-in site's own engine (the public origin the Mac app declares), else none: the run is refused.
  const mcp = asked ? `${asked}/mcp`
    : credential?.kind === 'key' && localMcp ? localMcp
    : credential?.kind === 'sign-in' && localMcp && !pinned && passIsForThisSite(credential, declared) ? localMcp
    : credential?.kind === 'sign-in' ? credential.resource ?? `${credential.origin}/mcp`
    : declared ? `${declared}/mcp` : null;
  if (mcp === null) throw new CommandError(rules.words.no_origin, { status: 2 });
  const origin = new URL(mcp).origin;
  if (mcp === localMcp) return { mcp, origin, localMcp, name: rules.words.local_door, local: true, public: false };
  const isPublic = origin === declared;
  return { mcp, origin, localMcp, name: isPublic ? rules.words.public_door : rules.words.named_door, local: false, public: isPublic };
}

/** The door one request of this command goes to, the same for a person's run-an-engine-operation and run-a-tool and a program's request (door-op.mjs):
 *  doorFor with the declared site taken from {CLI}_ORIGIN when given, else from the site this computer signed in at (its site
 *  file), so an unpinned request made with a sign-in for this site reaches this computer's local door, and only a pinned one goes
 *  to the gateway. Why (Nov 29 2026, 5:1x PM CST): door-op passed no declared site, so every unpinned program request went to the
 *  gateway while the same request typed as an engine operation went to the local door; the two answered from different computers. */
export function doorOfThisCommand({ asked = null, declared = null, credential = null, pinned = false, env = process.env, state = stateOf(), localMcp = findLocalDoor(), rules = settings } = {}) {
  const given = declared ?? (env[rules.env.origin]?.replace(/\/$/, '') || null);
  return doorFor({ asked, declared: given ?? state.site(), credential, pinned, localMcp, rules });
}

/** The unix socket this computer's engine answers `POST /persons/add` on, read from its computer config (command.json
 *  `computer_config_files`, `agent_socket`); null when this computer has no engine config. */
export function findAgentSocket({ rules = settings, home = homedir() } = {}) {
  for (const file of rules.computer_config_files) {
    try {
      const socket = JSON.parse(readFileSync(expand(file, home), 'utf8')).agent_socket;
      if (typeof socket === 'string' && socket) return socket;
    } catch { /* not this one */ }
  }
  return null;
}

/** This computer's engine config: the first of `computer_config_files` that reads as JSON, else null. */
export function engineConfigHere({ rules = settings, home = homedir() } = {}) {
  for (const file of rules.computer_config_files) {
    try { return JSON.parse(readFileSync(expand(file, home), 'utf8')); } catch { /* not this one */ }
  }
  return null;
}

/** Where a raw upload is sent on this computer: the door's own address at this computer's engine, when that engine listens on a
 *  loopback address and answers for the door's host (its config's `listen` and a door whose `accepts_hosts` names it). Only the
 *  computer that holds the person spools the bytes (a door that passes calls on to it answers `uploads_not_taken_here`), and the
 *  bytes then never leave this computer. Answers { url, host }, or null when this computer runs no such engine. */
export function uploadDoorHere(door, { config = engineConfigHere() } = {}) {
  if (!config || door.local) return null;
  const at = new URL(door.mcp);
  const listen = typeof config.listen === 'string' ? config.listen : '';
  if (!/^127\.0\.0\.1:\d{2,5}$/.test(listen)) return null;
  const answers = (config.doors ?? []).some(row => Array.isArray(row?.accepts_hosts) && row.accepts_hosts.includes(at.host));
  return answers ? { url: `http://${listen}${at.pathname}`, host: at.host } : null;
}

/** One POST to `url` naming `host` as its Host (fetch cannot), answered as a fetch Response. */
export function postNamingHost(url, host, { headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method: 'POST', headers: { ...headers, host }, signal }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: { 'content-type': response.headers['content-type'] ?? 'application/json' } })));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end(body);
  });
}

/** Where this computer keeps the carrier's key (command.json `carry`): the Keychain item `carry.keychain_item`, holding
 *  { private, public } as one base64url word written through `security -i` on standard input, else the 0600 file
 *  `carry.key_file` in the state folder. */
export function carrierKeyStore({ rules = settings, home = homedir(), platform = process.platform, exec = run } = {}) {
  const file = join(expand(rules.state_folder, home, { rules, platform }), rules.carry.key_file);
  const keychain = platform === 'darwin';
  const decode = text => {
    try { const key = JSON.parse(Buffer.from(String(text).trim(), 'base64url').toString('utf8')); return object(key) && typeof key.private === 'string' && typeof key.public === 'string' ? key : null; } catch { return null; }
  };
  return {
    read() {
      if (keychain) {
        const answer = exec('/usr/bin/security', ['find-generic-password', '-a', rules.keychain_account, '-s', rules.carry.keychain_item, '-w'], { stdio: ['ignore', 'pipe', 'ignore'] });
        return answer.status === 0 ? decode(answer.stdout) : null;
      }
      try { return decode(readFileSync(file, 'utf8')); } catch { return null; }
    },
    write(key) {
      const word = Buffer.from(JSON.stringify(key)).toString('base64url');
      if (keychain) {
        const answer = exec('/usr/bin/security', ['-i'], { input: `add-generic-password -U -a ${rules.keychain_account} -s ${rules.carry.keychain_item} -w ${word}\n`, stdio: ['pipe', 'ignore', 'pipe'] });
        if (answer.status !== 0) throw new CommandError(fill(rules.words.not_carried, { why: String(answer.stderr ?? '').trim() || answer.status }));
        return;
      }
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(`${file}.new`, `${word}\n`, { mode: 0o600 });
      renameSync(`${file}.new`, file);
      chmodSync(file, 0o600);
    },
  };
}

/** The carrier module (command.json `carry.modules`, packed or beside this tool), or null when neither is here. */
async function loadCarrier(rules = settings) {
  for (const path of rules.carry.modules) {
    const url = new URL(path, import.meta.url);
    if (existsSync(url)) return import(url.href);
  }
  return null;
}

/** The doors a computer holds, as its announcement names them: each name reported with exactly one port. A name reported with
 *  two different ports is not held (trillion-rust src/tool_runs/reach.rs `Have::held`), so it is not sent. */
export function heldDoors(entries) {
  const ports = new Map();
  for (const [name, port] of entries) ports.set(name, new Set([...(ports.get(name) ?? []), port]));
  return [...ports].filter(([, set]) => set.size === 1).map(([name, set]) => ({ name, port: [...set][0] }));
}

/** This computer's `have` for its announcement, built from what its engine config's `report` says of itself: its local ports
 *  and its label. It sends only what the engine accepts (trillion-rust src/tool_runs/reach.rs `Have::parse`): a door name of
 *  1 to 64 lowercase letters, digits and '-', a port from 1 to 65535, and a label of 1 to 128 characters with no control
 *  character. */
export function haveOf(report = {}, offers) {
  const doors = heldDoors(Object.entries(report?.local_ports ?? {}))
    .filter(({ name, port }) => /^[a-z0-9-]{1,64}$/.test(name) && Number.isInteger(port) && port >= 1 && port <= 65535);
  const label = report?.label;
  const named = typeof label === 'string' && [...label].length >= 1 && [...label].length <= 128 && !/\p{Cc}/u.test(label);
  const have = named ? { doors, label } : { doors };
  // What the engine offers tool runs (its /readyz `offers`, capability ids): a meeting point sends a row's call only to a
  // computer that offers what the row declares (trillion-rust reach.rs `Have::offers`). Not known: not said.
  if (Array.isArray(offers) && offers.length <= 64 && offers.every(id => typeof id === 'string' && /^[a-z0-9-]{1,64}$/.test(id))) have.offers = [...new Set(offers)].sort();
  return have;
}

/** The capability ids the engine listening at `listen` offers (its /readyz `offers`), or undefined when it does not say. */
export async function offersHere(listen, { fetchImpl = fetch, timeoutMs = 3000 } = {}) {
  try {
    const answer = await fetchImpl(`http://${listen}/readyz`, { signal: AbortSignal.timeout(timeoutMs) });
    const said = await answer.json();
    return Array.isArray(said?.offers) ? said.offers : undefined;
  } catch { return undefined; }
}

/** Carries this computer to the meeting point of the site this command came from (command.json `carry`) when it runs its own
 *  engine: makes the carrier's key once, and installs the carrier under this computer's init row. Answers what the install
 *  answered, or null when this computer runs no engine, came from no site, or has no carrier. */
export async function carryThisComputer(context, { rules = settings, home = homedir(), platform = process.platform, exec = run, load = loadCarrier, program = null, readOffers = offersHere } = {}) {
  const engine = engineConfigHere({ rules, home });
  const listen = engine?.listen;
  const site = context.state.site();
  if (typeof listen !== 'string' || !site) return null;
  const carrier = await load(rules);
  if (!carrier) return null;
  const way = carrier.WAYS.find(row => row.id === rules.carry.way);
  const state = join(expand(rules.state_folder, home, { rules, platform }), rules.carry.state);
  const keys = carrierKeyStore({ rules, home, platform, exec });
  let key = keys.read();
  if (!key) { key = carrier.makeKey(way, { state }); keys.write(key); }
  // The carrier runs this very program as it was invoked: the command learns its name, and so its sign-in, from the file
  // it runs as, so the program file under another name (command.mjs) would be signed in to nobody.
  // Under the app's own node when there is one, as it ran when this program always started again under it.
  const self = program ?? [appNodeToRunUnder({ rules }) ?? process.execPath, process.argv[1] ? resolvePath(process.argv[1]) : fileURLToPath(import.meta.url)];
  const { announce } = rules.carry;
  return carrier.installCarrier({
    label: rules.carry.label, way, relay_host: { id: 'site', hostname: new URL(site).hostname },
    computer_id: Buffer.from(blake3(new TextEncoder().encode(key.public))).toString('hex').slice(0, 16), local_port: Number(listen.split(':').at(-1)),
    values: { public_key: key.public, have: JSON.stringify(haveOf(engine.report, await readOffers(listen))) }, credential_command: [...self, 'print-the-carrier-key-on-descriptor-3'],
    announce: { argv: [...self, 'run-an-engine-operation', '--origin', site, '--address', announce.address, announce.method, announce.input], every_seconds: announce.every_seconds, gives: announce.gives },
  }, state);
}

/** What make-this-computer-reachable-from-anywhere says: that this computer was carried, that it runs no engine to carry, or why carrying it failed. */
async function carriedWords(context) {
  if (!context.carry) return settings.words.not_carried_here;
  try { return (await context.carry()) ? settings.words.carried : settings.words.not_carried_here; } catch (error) { throw new CommandError(fill(settings.words.not_carried, { why: error.message }), { status: 4 }); }
}

/** Asks this computer's engine to hold the person the pass or key names: `POST /persons/add` on the engine's own unix socket,
 *  which it serves only to the same user on this computer, as this login is. Answers { person, added }; null when this computer
 *  has no engine socket; a CommandError saying why when the engine refused or does not answer. */
export async function addPersonHere({ socket, bearer, rules = settings, runtime = appNodeToRunUnder({ rules }) }) {
  if (!socket) return null;
  // The engine admits on its socket only code the Mac app signed (agent_peer_requirement): this one request is made by the app's
  // own node when this program runs under another (`runtime`), so no other command starts node twice.
  const reply = await (runtime === null ? postOnSocket({ socket, path: '/persons/add', bearer }) : postUnder(runtime, { socket, path: '/persons/add', bearer })).catch(error => { throw new CommandError(rules.words.not_running, { status: 4, detail: fill(rules.words.details.not_running_engine, { url: socket, why: error.code ?? error.message }) }); });
  let answer = {};
  try { answer = JSON.parse(reply.text); } catch { /* no JSON body */ }
  if (reply.status < 200 || reply.status > 299) throw Object.assign(new CommandError(reply.status === 401 ? rules.words.refused : rules.words.not_taken_in, { status: reply.status === 401 ? 3 : 4, detail: fill(rules.words.details.not_taken_in, { url: socket, status: reply.status, why: answer.error ?? 'refused' }) }), { notTaken: true, why: typeof answer.why === 'string' ? answer.why : null });
  return answer;
}

/** One POST with a bearer on a unix socket: { status, text }. */
function postOnSocket({ socket, path, bearer }) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ socketPath: socket, path, method: 'POST', headers: { authorization: `Bearer ${bearer}`, host: 'localhost' } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
    request.end();
  });
}

/** `postOnSocket` made by the node `runtime`: the request (with its bearer) goes on that node's standard input, never in its
 *  arguments, and its answer comes back on its standard output. */
function postUnder(runtime, request) {
  const program = `const input = []; for await (const chunk of process.stdin) input.push(chunk);
const { socket, path, bearer } = JSON.parse(Buffer.concat(input).toString('utf8'));
const { request } = await import('node:http');
const ask = request({ socketPath: socket, path, method: 'POST', headers: { authorization: 'Bearer ' + bearer, host: 'localhost' } }, response => {
  const chunks = []; response.on('data', chunk => chunks.push(chunk));
  response.on('end', () => process.stdout.write(JSON.stringify({ status: response.statusCode, text: Buffer.concat(chunks).toString('utf8') })));
});
ask.on('error', error => process.stdout.write(JSON.stringify({ error: error.code ?? error.message }))); ask.end();`;
  return new Promise((resolve, reject) => {
    const child = spawn(runtime, ['--input-type=module', '-e', program], { stdio: ['pipe', 'pipe', 'ignore'], timeout: 30_000 });
    const out = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.on('error', reject);
    child.on('close', () => {
      let answer;
      try { answer = JSON.parse(Buffer.concat(out).toString('utf8')); } catch { reject(Object.assign(new Error('no answer'), { code: 'no answer from the app node' })); return; }
      if (answer.error) reject(Object.assign(new Error(answer.error), { code: answer.error }));
      else resolve(answer);
    });
    child.stdin.end(JSON.stringify(request));
  });
}

// ── The MCP road ─────────────────────────────────────────────────────────────────────────────────────────────────

/** Every JSON-RPC reply in one answer body: plain JSON or server-sent events. */
export function repliesOf(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  if (text.startsWith('{') || text.startsWith('[')) return [JSON.parse(text)].flat();
  return text.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)));
}

/** What a tools/call result says: its structured answer, else its text read as JSON, else the text. */
export function answerOf(result) {
  if (object(result?.structuredContent)) return result.structuredContent;
  const text = (result?.content ?? []).filter(item => item?.type === 'text').map(item => item.text).join('\n');
  try { return JSON.parse(text); } catch { return { text }; }
}

/** Seconds to wait before the next try after try number `attempt` (from 0): the gap doubles from retry.first_seconds up to
 *  retry.most_seconds (a door's own retry_after_seconds, when it gave one, replaces the doubled gap, under the same top),
 *  then is cut down by up to retry.jitter of itself. */
export function retryGap(retry, attempt, asked = null, random = Math.random) {
  const grown = Number.isFinite(asked) && asked >= 0 ? asked : retry.first_seconds * 2 ** attempt;
  return Math.min(retry.most_seconds, grown) * (1 - retry.jitter * random());
}

/**
 * One account's door: `rpc(method, params)`, `tool(name, args)`, `op(address, method, input)` (one do_one_thing_in_my_account
 * with one request_key, reused on every retry) and `whoami()` (MCP initialize: the account in result._meta). A refusal
 * names the door: 401 is the door refusing this credential, 404 is a route the door does not serve.
 */
/** The words of a refusal for size, from the hop that refused (trillion-rust src/calls.rs `too_large_refusal`; a Caddy front door's
 * handle_errors 413): its own words (`said`, or an older door's `error` words) and, when it named them, which hop refused, its limit
 * and the size sent. None when the answer carries no words (a hop that answers a bare status): the caller shows the status text.
 * Dec 2 2026, 4:07 PM CST: a 5 MB step got only "Request Entity Too Large", and nobody could tell the hop, the limit or the size. */
export function tooLargeWords(body, rules = settings) {
  if (body === null || typeof body !== 'object') return null;
  const said = typeof body.said === 'string' ? body.said : typeof body.error === 'string' ? body.error : null;
  if (said === null || typeof body.refused_by !== 'string') return said;
  const size = value => (typeof value === 'number' || /^\d+$/.test(String(value ?? '')) ? fill(rules.words.too_large_bytes, { bytes: value }) : value || rules.words.too_large_size_not_given);
  return fill(rules.words.too_large_named, { said, by: body.refused_by, limit: size(body.limit_bytes ?? body.limit), sent: size(body.sent_bytes) });
}

export function engineClient({ door, credential, fetchImpl = fetch, rules = settings, wait = pause, random = Math.random, timeoutSeconds = rules.retry.attempt_seconds, renew = null, uploadAt = null, postAt = postNamingHost, say = text => process.stderr.write(`${text}\n`) } = {}) {
  if (!credential?.bearer) throw new CommandError(rules.words.no_credential, { status: 3 });
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${credential.bearer}`, 'user-agent': `${cliName()}-cli` };
  let next = 0, renewed = false;
  // One try waits this many seconds (--timeout); the call itself ends only when retry.count tries are spent.
  const signal = () => AbortSignal.timeout(timeoutSeconds * 1000);
  const gap = (attempt, asked = null) => retryGap(rules.retry, attempt, asked, random);
  const refused = () => credential.kind === 'sign-in' && !door.local && !audiencesOf(credential.bearer).includes(door.mcp)
    ? new CommandError(rules.words.not_covered, { status: 3, detail: fill(rules.words.details.not_covered, { mcp: door.mcp }) })
    : new CommandError(credential.kind === 'key' && !door.local && door.localMcp !== door.mcp && (door.public || door.localMcp)
    ? rules.words.refused_key_at_door : rules.words.refused, { status: 3, detail: fill(rules.words.details.refused, { mcp: door.mcp, kind: credential.kind, where: credential.where }) });
  // `also` (a raw upload's own headers) is laid over a copy; every other request sends the one `headers` a renewed sign-in updates.
  async function send(body, { idempotent, once = false, also = null }) {
    for (let attempt = 0; ; attempt += 1) {
      let response = null, failure = null;
      // A raw upload goes to the computer that holds the person when this is it (`uploadAt`, uploadDoorHere), else to the door.
      const post = also && uploadAt ? () => postAt(uploadAt.url, uploadAt.host, { headers: { ...headers, ...also }, body, signal: signal() })
        : () => fetchImpl(door.mcp, { method: 'POST', headers: also ? { ...headers, ...also } : headers, body, signal: signal() });
      try { response = await post(); } catch (error) { failure = error; }
      const passing = failure || response.status === 429 || response.status >= 500;
      // Every try carries the same request_key, so a try after a lost or slow answer is answered as the first was: a run that
      // may still be going is followed under its key, never started again (Nov 25 2026: a resync the gateway cut at 120 s was
      // asked again under its key and, on an engine that started a cut run again, deployed twice). The person is told so.
      if (passing && !once && attempt < rules.retry.count) {
        if (failure?.name === 'TimeoutError') say(fill(rules.words.asking_again, { which: door.name, seconds: timeoutSeconds, tries: attempt + 2, most: rules.retry.count + 1 }));
        await wait(gap(attempt) * 1000);
        continue;
      }
      // A call sent `once` is still sent again, one time after the first retry gap, when its connection ended before any
      // answer (not a timeout): a front door that reloads closes its idle kept-alive connections, and a call already on one is
      // lost unread (RFC 9110 9.2.2 lets a client resend an idempotent request then). The gap lets the other kept connections
      // the reload closed be seen closed, so the resend is not lost on one of them too. The gateway's reload at 9:05:50 AM CST
      // Nov 20 2026 ended 3 such requests; `whoami` was one call that never tried again.
      if (failure && failure.name !== 'TimeoutError' && once && idempotent && attempt === 0) { await wait(gap(attempt) * 1000); continue; }
      const maybe = idempotent ? '' : ' It may have happened; read it back before trying again.';
      if (failure?.name === 'TimeoutError') throw new CommandError(fill(rules.words.no_answer, { which: door.name, tries: attempt + 1 }) + maybe, { status: 4, detail: fill(rules.words.details.no_answer, { mcp: door.mcp, seconds: timeoutSeconds, tries: attempt + 1 }) });
      if (failure) {
        const why = failure.cause?.code ?? failure.message;
        throw door.local ? new CommandError(rules.words.not_running, { status: 4, detail: fill(rules.words.details.not_running, { mcp: door.mcp, why }) })
          : new CommandError(fill(rules.words.unreachable, { which: door.name }) + maybe, { status: 4, detail: fill(rules.words.details.unreachable, { mcp: door.mcp, why }) });
      }
      // A sign-in read when the command started may end while it runs (a sign-in it waits on for minutes): the door's 401 is
      // answered by renewing it once (`renew`, the kept sign-in read again and renewed when it ends) and sending again.
      if (response.status === 401 && renew && !renewed) {
        renewed = true;
        const fresh = await renew().catch(() => null);
        if (fresh?.bearer && fresh.bearer !== credential.bearer) { credential = fresh; headers.authorization = `Bearer ${fresh.bearer}`; continue; }
      }
      if (response.status === 401) throw refused();
      if (response.status === 404) throw new CommandError(fill(rules.words.missing_route, { which: door.name }), { status: 4, detail: fill(rules.words.details.missing_route, { mcp: door.mcp, route: new URL(door.mcp).pathname }) });
      // A call larger than the door takes is refused before it runs (trillion-rust src/mcp.rs: 413, its body's `error` the
      // door's words naming the limit). The same call sent again is refused again, so it is a wrong request (status 2), never
      // "could not be reached; it may have happened". Dec 1 2026: a workflow's 1.7 MB tool:ask-a-model call was said to be
      // unreachable, so its step waited for good and its on_failure edge was never taken.
      if (response.status === 413) {
        const why = tooLargeWords(await response.json().catch(() => null), rules) ?? response.statusText;
        throw new CommandError(fill(rules.words.refused_before_running, { which: door.name, why }),
          { status: 2, detail: fill(rules.words.details.refused_before_running, { mcp: door.mcp, status: response.status }) });
      }
      if (passing || !response.ok) throw new CommandError(fill(rules.words.unreachable, { which: door.name }) + maybe, { status: 4, detail: fill(rules.words.details.answered, { mcp: door.mcp, status: response.status }) });
      return response;
    }
  }
  // A call that carries a file (`upload`, its bytes) is one raw upload: the file is the body, sent as an octet stream, and the
  // JSON-RPC message rides in the `X-Call` header as base64url (the engine's src/mcp/upload.rs); the door spools the body and
  // hands it to the session call as its row's `byte_argument`. Every other call is the message as a JSON body.
  async function rpc(method, params, { idempotent = true, once = false, upload = null } = {}) {
    const id = (next += 1);
    const message = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const response = upload
      ? await send(upload, { idempotent, once, also: { 'content-type': 'application/octet-stream', 'x-call': Buffer.from(message).toString('base64url') } })
      : await send(message, { idempotent, once });
    const text = await response.text();
    let reply;
    try { reply = repliesOf(text).find(item => item?.id === id); } catch { reply = null; }
    if (!reply) throw new CommandError(fill(rules.words.unreachable, { which: door.name }), { status: 4, detail: fill(rules.words.details.no_reply, { mcp: door.mcp, status: response.status, method }) });
    if (reply.error) throw new CommandError(reply.error.message ?? fill(rules.words.refused_code, { which: door.name }), { answer: reply.error, detail: fill(rules.words.details.answered, { mcp: door.mcp, status: `an error to ${method}` }) });
    return reply.result;
  }
  // An engine older than trillion-rust 9133c735e refuses a call that carries `need` (engine.need_refusal) before any effect.
  // That one refusal sends the same call once more without `need`; from then on the call is sent without it. Any other
  // refusal is thrown as it was.
  const refusesNeed = (error, sent) => Object.hasOwn(sent, 'need') && error?.answer?.code === rules.engine.need_refusal.code
    && error.answer.message === rules.engine.need_refusal.message;
  async function tool(name, args, { idempotent = false, upload = null } = {}) {
    let sent = args;
    const send = () => rpc('tools/call', { name, arguments: sent }, { idempotent, upload });
    for (let attempt = 0; ; attempt += 1) {
      const result = await send().catch(error => {
        if (!refusesNeed(error, sent)) throw error;
        sent = Object.fromEntries(Object.entries(sent).filter(([key]) => key !== 'need'));
        return send();
      });
      const answer = answerOf(result);
      if (!result?.isError) return answer;
      const error = answer?.error ?? {};
      // The engine names why in a code (structuredContent.code); its words say which door refused what.
      const code = answer?.code ?? error.code ?? null;
      // The same request_key rides on every attempt, so a retried call is answered as the first one was; a run still going is
      // followed to its end under that key, never started again.
      if ((error.retryable === true || rules.retry.codes.includes(code)) && attempt < rules.retry.count) {
        if (code === rules.engine.still_going_code) say(fill(rules.words.following, { which: door.name, tries: attempt + 2, most: rules.retry.count + 1 }));
        await wait(gap(attempt, error.retry_after_seconds) * 1000);
        continue;
      }
      const words = code ? rules.words.codes[code] ?? rules.words.refused_code_named : null;
      // The engine names the step that refused in `cause` (file, line, and the error); the message names the door and the code.
      const cause = typeof answer?.cause === 'string' ? ` Cause: ${answer.cause}` : '';
      // A code with no plain words of its own is said with the engine's cause too, so the line names the step that refused.
      const said = words ? `${fill(words, { which: door.name, code, tool: args?.input?.tool ?? name })}${rules.words.codes[code] ? '' : cause}` : null;
      // The engine's own words for its code (`detail`, its words.json) come first; this command's table is for an engine that sends none.
      // A detail that is an object says its words in `words` (the engine's pin_not_this_computer, wake_not_declared).
      const detailWords = typeof answer?.detail === 'string' ? answer.detail : answer?.detail?.words;
      const told = typeof detailWords === 'string' && detailWords ? detailWords : null;
      throw Object.assign(new CommandError(error.message ?? told ?? said ?? answer?.text ?? fill(rules.words.refused_code, { which: door.name }), { answer, detail: `${fill(rules.words.details.refused_code, { mcp: door.mcp, tool: name, code: code ?? 'no code' })}${cause}` }), { code });
    }
  }
  // A call names its method; the engine finds the owner by it. An address is sent only when one is given: to pass a method
  // on to a computer whose own owner answers it (a meeting point's announce). A route (`need`, `pins`: see routeOf) is sent
  // only when given, so every other call's envelope is unchanged.
  const op = (address, method, input = {}, { idempotent = false, requestKey = randomUUID(), route = {}, upload = null } = {}) =>
    tool(rules.engine.tool, { ...(address ? { address } : {}), method, request_key: requestKeyForEngine(requestKey), input, ...route }, { idempotent, upload });
  async function whoami() {
    const result = await rpc('initialize', { protocolVersion: rules.engine.protocol_version, capabilities: {}, clientInfo: { name: rules.client_name, version: rules.client_version } }, { once: true });
    // Whose account answered: the engine names it under `<its site, reversed>/account`, or `account` when it names no
    // product; no product's name is kept here (engine.account_meta is the key's last part).
    const named = Object.entries(result?._meta ?? {}).find(([key, value]) => (key === rules.engine.account_meta || key.endsWith(`/${rules.engine.account_meta}`)) && typeof value?.account_id === 'string');
    const account = named?.[1].account_id;
    if (typeof account !== 'string' || !account) throw new CommandError(rules.words.no_account, { status: 4, detail: fill(rules.words.details.no_account, { mcp: door.mcp }) });
    return { account, server: result.serverInfo ?? null, capabilities: result.capabilities ?? {} };
  }
  return { rpc, tool, op, whoami, door, credential, wait };
}

/** Every row of a paged engine list: the operation again with `after` set to each page's `next` until it is null. A pager that
 *  answers a `next` it already gave never ends, so it is refused, and so is one past `engine.most_pages` pages. */
export async function allPages(client, address, method, input, field, rules = settings) {
  const rows = [], seen = new Set();
  let after = null;
  for (let page = 0; page < rules.engine.most_pages; page += 1) {
    const answer = await client.op(address, method, after === null ? input : { ...input, after }, { idempotent: true });
    rows.push(...(Array.isArray(answer?.[field]) ? answer[field] : []));
    const next = answer?.next ?? null;
    if (next === null) return rows;
    if (seen.has(next) || next === after) throw new CommandError(rules.words.pager_stuck, { status: 4, detail: fill(rules.words.details.pager_stuck, { method, next: short(next, 80) }) });
    seen.add(next);
    after = next;
  }
  throw new CommandError(rules.words.too_many_pages, { status: 4, detail: fill(rules.words.details.too_many_pages, { method, pages: rules.engine.most_pages }) });
}

/** The BLAKE3 of bytes as the door names it: 64 hex digits, the content identity's `1f:` prefix taken off. */
const blake3Hex = bytes => makeHashCodeHexFromBytes(bytes).slice('1f:'.length);

/** The byte page an answer is, or null: an answer too large for one reply comes as
 *  `{byte_page: {offset, length, total, next_after_byte, blake3, base64}}`, whatever operation gave it. */
const bytePageOf = answer => (object(answer) && object(answer.byte_page) ? answer.byte_page : null);

/**
 * The whole of a byte-paged answer. `first` is the answer to `op(address, method, input)` under `requestKey`; every
 * further page is the same operation under the SAME request key with `after_byte` beside the input's own fields, set to
 * the page's `next_after_byte`, until offset + length is the total. The engine answers those from the first call's
 * receipt, never by running it again. Each page must continue where the last ended and name the first page's total and
 * BLAKE3; the joined bytes must be that many and hash to that BLAKE3, or nothing is answered. The bytes are read as
 * JSON, else answered as text.
 */
async function wholeAnswer(client, address, method, input, first, { requestKey, rules = settings, route = {} } = {}) {
  const broken = why => new CommandError(rules.words.byte_page_broken, { status: 4, detail: fill(rules.words.details.byte_page_broken, { method, why }) });
  const head = bytePageOf(first);
  const { total, blake3 } = head;
  if (!Number.isInteger(total) || total < 0) throw broken('no whole size');
  if (typeof blake3 !== 'string' || !/^[0-9a-f]{64}$/i.test(blake3)) throw broken('no BLAKE3');
  const parts = [];
  let page = head, at = 0;
  for (let count = 1; ; count += 1) {
    if (page.offset !== at) throw broken(`a page starts at byte ${page.offset}, not ${at}`);
    if (page.total !== total || String(page.blake3).toLowerCase() !== blake3.toLowerCase()) throw broken('a page belongs to another answer');
    const bytes = Buffer.from(typeof page.base64 === 'string' ? page.base64 : '', 'base64');
    if (bytes.length !== page.length) throw broken(`a page says ${page.length} bytes and holds ${bytes.length}`);
    if (!bytes.length && at < total) throw broken(`an empty page at byte ${at} of ${total}`);
    parts.push(bytes);
    at += bytes.length;
    if (at > total) throw broken(`the pages hold more than ${total} bytes`);
    if (at === total) break;
    if (page.next_after_byte !== at) throw broken(`next_after_byte is ${page.next_after_byte ?? 'null'} at byte ${at} of ${total}`);
    if (count >= rules.engine.most_pages) throw new CommandError(rules.words.too_many_pages, { status: 4, detail: fill(rules.words.details.too_many_pages, { method, pages: rules.engine.most_pages }) });
    const next = await client.op(address, method, { ...input, after_byte: at }, { idempotent: true, requestKey, route });
    page = bytePageOf(next);
    if (!page) throw broken(`the page after byte ${at} is not a byte_page`);
  }
  const joined = Buffer.concat(parts);
  const got = blake3Hex(joined);
  if (got !== blake3.toLowerCase()) throw new CommandError(rules.words.byte_page_mismatch, { status: 4, detail: fill(rules.words.details.byte_page_mismatch, { method, bytes: joined.length, got, want: blake3 }) });
  const text = joined.toString('utf8');
  try { return JSON.parse(text); } catch { return text; }
}

/** The bytes of the file `--upload` names, sent as the call's raw body (one piece: the engine takes at most
 *  `direct_calls.upload_most_bytes` in one body, so a larger file is sent as pieces, each its own call); null without the flag. */
export function uploadOf(path, rules = settings) {
  if (path === undefined) return null;
  if (typeof path !== 'string' || !path) throw new CommandError(rules.words.upload_needs_a_file, { status: 2 });
  let bytes;
  try { bytes = readFileSync(path); } catch (error) { throw new CommandError(fill(rules.words.upload_unreadable, { path, why: error.code ?? error.message }), { status: 2 }); }
  if (bytes.length > rules.direct_calls.upload_most_bytes) throw new CommandError(fill(rules.words.upload_too_large, { path, bytes: bytes.length, most: rules.direct_calls.upload_most_bytes }), { status: 2 });
  return bytes;
}

/** One operation answered whole: sent under one request key for the call and every page of its answer, and when the
 *  answer is a byte page, every page after it (wholeAnswer). */
export async function opWhole(client, address, method, input, { requestKey = randomUUID(), rules = settings, route = {}, upload = null } = {}) {
  try {
    return await opWholeOnce(client, address, method, input, { requestKey, rules, route, upload });
  } catch (error) {
    // Every refusal names the key it was sent under, so a caller can quote it. A call that times out, or that the engine
    // answers with an unknown outcome (`outcome: "unknown"`: its run may still be going, or was cut), may still have landed
    // under this key: the same key answers it, so the way to ask again is the key, said with its exact flag.
    const line = fill(rules.words.request_key_line, { key: requestKey });
    const unknown = error instanceof CommandError && (error.status === 4 || error.answer?.outcome === 'unknown');
    const hint = unknown ? ` ${fill(rules.words.retry_with_key, { key: requestKey, flag: '--request-key' })}` : '';
    if (error instanceof CommandError) {
      throw Object.assign(new CommandError(`${error.message} ${line}${hint}`, { status: error.status, detail: error.detail }), { answer: error.answer, code: error.code });
    }
    throw error;
  }
}

/** Task-result bytes use the person's Files session tool, like every other Files consumer. The byte keeper's logical
 *  files address is not an account-door operation: task commands hold tools rights, not direct Namespace rights. Only
 *  the keeper/readback receives this adapter; an explicitly addressed operation is never silently rerouted or retried on a
 *  different owner. The native reader continues to use its own scoped host.files transport. */
export function resultFilesClient(client, rules = settings) {
  return { async op(address, method, input, options = {}) {
    if (address !== rules.engine.files) return client.op(address, method, input, options);
    const tool = rules.engine.files_tool;
    if (typeof tool !== 'string' || !tool) throw new KeepRefused('The task-result Files tool is not declared.');
    const requestKey = options.requestKey ?? randomUUID();
    const answer = await opWhole(client, rules.engine.tools, rules.engine.tools_run,
      { tool, call: { name: method, arguments: input } }, { ...options, requestKey, rules });
    const reply = answer?.result;
    const body = reply?.structuredContent;
    const failedBody = object(body) && (Object.hasOwn(body, 'code') || Object.hasOwn(body, 'outcome'));
    if (answer?.error !== undefined || !object(reply) || reply.isError === true || !object(body) || failedBody) {
      const detail = answer?.error !== undefined ? answer.error : reply?.structuredContent;
      const code = detail?.code ?? 'files_reply_invalid';
      throw Object.assign(new CommandError(`Files ${method} did not yield a usable result (${code}, outcome ${detail?.outcome ?? 'unobserved'}). ${fill(rules.words.request_key_line, { key: requestKey })}`,
        { status: 4, answer }), { code, outcome: detail?.outcome });
    }
    return reply.structuredContent;
  } };
}

async function opWholeOnce(client, address, method, input, { requestKey, rules, route, upload }) {
  // A write the engine keeps answers accepted and pending until its writer settles it: the same key then answers the outcome, or the
  // writer's refusal, which the call throws. The wait is settled-write.mjs, so no write is reported as kept while pending.
  const first = await settledWrite(answerKey => client.op(address, method, input, { requestKey: answerKey, route, upload }), requestKey, {
    sleep: client.wait,
    pending: answer => answer?.accepted === true && answer?.pending === true,
    expired: () => new CommandError(rules.words.write_pending, { status: 4 }),
  });
  return bytePageOf(first) ? wholeAnswer(client, address, method, input, first, { requestKey, rules, route }) : first;
}

// ── Signing in once ──────────────────────────────────────────────────────────────────────────────────────────────

/** The page the browser is sent to when the sign-in ends: the sign-in tool's own (`client.done_path`), the one owner of its look and words. */
const donePage = (origin, result, rules = settings) => `${origin}${rules.client.done_path}?result=${result}`;

const base64url = bytes => Buffer.from(bytes).toString('base64url');

/** A PKCE pair (RFC 7636, S256 as OAuth requires) and the state that ties the browser's answer to this login. */
export function pkce(random = randomBytes) {
  const verifier = base64url(random(32));
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url'), state: base64url(random(16)) };
}

/** The account's own browser sign-in: this program is a client of the sign-in server by its Client ID Metadata Document (the
 *  https address `origin` + `client.id_path`, which lists the one loopback redirect `client.redirect_port` listens on), so nothing is
 *  registered. It reads the server's endpoints (`discover`), opens its authorize address with PKCE and the resource the
 *  server names, takes the code on that loopback address and exchanges it. Answers the sign-in (grantOf: access and refresh
 *  tokens, when the access token ends, the client id, the origin, the endpoints and the account the pass names), kept by the
 *  caller. `open(url)` shows the page; the person signs in there. */
/** One line typed into this terminal, when it is one (a pasted address); never answers when it is not. */
function typedLine() {
  if (!process.stdin.isTTY) return { line: new Promise(() => {}), stop: () => {} };
  const reader = createInterface({ input: process.stdin });
  return { line: new Promise(resolve => reader.once('line', resolve)), stop: () => reader.close() };
}

export async function signInWithBrowser({ origin, resourceDoor, rules = settings, fetchImpl = fetch, open = openInBrowser, now = Date.now, say = text => process.stderr.write(`${text}\n`), typed = typedLine } = {}) {
  if (!origin) throw new CommandError(rules.words.no_origin, { status: 2 });
  const found = await discover(origin, { fetchImpl, resourceDoor, rules });
  const { verifier, challenge, state } = pkce();
  let resolveCode, rejectCode;
  const arrived = new Promise((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname !== '/callback') { response.writeHead(404).end(); return; }
    // An answer that carries another sign-in's state is an old tab's: it is told so and ignored, and this run keeps waiting for its own.
    if (url.searchParams.get('state') !== state) { response.writeHead(302, { location: donePage(origin, 'old', rules) }).end(); return; }
    const done = url.searchParams.get('code');
    response.writeHead(302, { location: donePage(origin, done ? 'done' : 'failed', rules) }).end();
    if (done) resolveCode(url.searchParams.get('code'));
    else rejectCode(new CommandError(rules.words.sign_in_step_failed, { detail: fill(rules.words.sign_in_failed, { why: url.searchParams.get('error_description') ?? url.searchParams.get('error') ?? rules.words.sign_in_failed_unknown }) }));
  });
  // One sign-in waits at a time: the client document names one answer address, so a second run says so instead of failing raw.
  await new Promise((resolve, reject) => {
    server.once('error', error => reject(error.code === 'EADDRINUSE' ? new CommandError(rules.words.sign_in_waiting, { status: 4, detail: error.message }) : error));
    server.listen(rules.client.redirect_port ?? 0, '127.0.0.1', resolve);
  });
  const redirect = `http://127.0.0.1:${server.address().port}/callback`;
  try {
    const authorize = new URL(found.authorization_endpoint);
    for (const [name, value] of Object.entries({ response_type: 'code', client_id: `${origin}${rules.client.id_path}`, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state, scope: rules.scope })) authorize.searchParams.set(name, value);
    authorize.searchParams.set('resource', found.resource);
    Promise.resolve().then(() => open(authorize.href)).catch(error => rejectCode(new CommandError(fill(rules.words.browser_not_opened, { link: authorize.href }), { detail: error.message.split('\n')[0] })));
    // A computer with no browser (a remote shell) opens nothing and says nothing: the link is always said, so the person can open it anywhere.
    say(fill(rules.words.open_this_link, { link: authorize.href }));
    // Signed in on another device (a phone, for a computer with no screen): its browser ends on this computer's answer address, which it
    // cannot reach; the person pastes that address here, and its code is taken as if it had arrived.
    const pasted = typed();
    pasted.line.then(line => {
      const url = URL.canParse(String(line).trim()) ? new URL(String(line).trim()) : null;
      if (!url || url.searchParams.get('state') !== state) return;
      if (url.searchParams.get('code')) resolveCode(url.searchParams.get('code'));
    });
    let timer;
    const late = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new CommandError(fill(rules.words.sign_in_late, { seconds: rules.sign_in_wait_seconds }))), rules.sign_in_wait_seconds * 1000); });
    const code = await Promise.race([arrived, late]).finally(() => { clearTimeout(timer); pasted.stop(); });
    const tokens = await asJson(await fetchImpl(found.token_endpoint, form({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: `${origin}${rules.client.id_path}`, code_verifier: verifier, resource: found.resource })), 'The sign-in exchange', rules);
    if (typeof tokens.access_token !== 'string' || !tokens.access_token) throw new CommandError(rules.words.sign_in_step_failed, { detail: fill(rules.words.details.sign_in_step_failed, { what: 'The sign-in exchange', why: 'no access token' }) });
    return grantOf(tokens, { client_id: `${origin}${rules.client.id_path}`, origin, now, found, rules, asked: rules.scope });
  } finally { server.close(); }
}

/** The tool-server sign-in module (command.json `connect.modules`, beside this tool in the Workshop copy), or null when it is
 *  not here. */
async function loadToolServerSignIn(rules = settings) {
  for (const path of rules.connect.modules) {
    const url = new URL(path, import.meta.url);
    if (existsSync(url)) return import(url.href);
  }
  return null;
}

/** `sign-in-to-a-remote-tool-server ADDRESS`: signs the person in to the remote tool server at ADDRESS (an MCP server's https address) so any AI can call
 *  its tools by that address. The sign-in module finds where the server's sign-in lives and registers this caller with this
 *  computer's loopback answer address (RFC 8252); the person signs in at the link said here; the code that comes back is traded
 *  by the person's engine (the trade tool keeps the tokens in their vault, so no token reaches this program); then the server's
 *  tools are listed by its address. Answers {connected, address, tools, unavailable?}. */
export async function connectToolServer(client, address, { rules = settings, origin = null, load = loadToolServerSignIn, open = openInBrowser, say = text => process.stderr.write(`${text}\n`), typed = typedLine } = {}) {
  if (typeof address !== 'string' || !URL.canParse(address) || new URL(address).protocol !== 'https:') throw new CommandError(rules.words.connect_needs_address, { status: 2 });
  const signIn = await load(rules);
  if (!signIn) throw new CommandError(fill(rules.words.connect_unavailable, { cli: cliName() }), { status: 3 });
  const found = await signIn.discover(address).catch(error => { throw new CommandError(error.message, { status: 4 }); });
  const fresh = signIn.freshSignIn();
  let resolveCallback;
  const arrived = new Promise(resolve => { resolveCallback = resolve; });
  const done = result => (origin ? { location: donePage(origin, result, rules) } : {});
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname !== '/callback') { response.writeHead(404).end(); return; }
    if (url.searchParams.get('state') !== fresh.state) { response.writeHead(origin ? 302 : 409, done('old')).end(); return; }
    response.writeHead(origin ? 302 : 200, done(url.searchParams.get('code') ? 'done' : 'failed')).end();
    resolveCallback(Object.fromEntries(url.searchParams));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const redirect = `http://127.0.0.1:${server.address().port}/callback`;
  try {
    const clientId = await signIn.register(found, redirect, { name: rules.site?.name ?? cliName() }).catch(error => { throw new CommandError(error.message, { status: 4 }); });
    const link = signIn.authorizeAddress(found, clientId, redirect, fresh);
    Promise.resolve().then(() => open(link)).catch(() => {});
    say(fill(rules.words.open_this_link, { link }));
    // Signed in on another device: the person pastes the address its browser ended on.
    const pasted = typed();
    pasted.line.then(line => {
      const url = URL.canParse(String(line).trim()) ? new URL(String(line).trim()) : null;
      if (url && url.searchParams.get('state') === fresh.state) resolveCallback(Object.fromEntries(url.searchParams));
    });
    let timer;
    const late = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new CommandError(fill(rules.words.sign_in_late, { seconds: rules.sign_in_wait_seconds }))), rules.sign_in_wait_seconds * 1000); });
    const callback = await Promise.race([arrived, late]).finally(() => { clearTimeout(timer); pasted.stop(); });
    const input = (() => { try { return signIn.tradeInput(found, clientId, redirect, fresh, callback); } catch (error) { throw new CommandError(error.message, { status: 4 }); } })();
    await client.op(null, rules.engine.tools_run, { tool: signIn.TRADE_TOOL, input });
    const listed = await client.op(null, rules.engine.tools_list, { address });
    return { connected: found.host, address, tools: (listed?.tools ?? []).map(tool => tool.id), ...(listed?.unavailable?.length ? { unavailable: listed.unavailable } : {}) };
  } finally { server.close(); }
}

/** Ends a sign-in this program made: its refresh token is revoked at the server's revocation endpoint, which ends the grant and
 *  every token it gave. */
export async function endSignIn(grant, { fetchImpl = fetch } = {}) {
  if (!grant?.refresh_token || !grant.revocation_endpoint) return;
  await fetchImpl(grant.revocation_endpoint, form({ token: grant.refresh_token, token_type_hint: 'refresh_token', client_id: grant.client_id })).catch(() => null);
}

function openInBrowser(url) {
  const opener = process.platform === 'darwin' ? ['/usr/bin/open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  spawn(opener[0], opener[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

// ── Local state: the key this program made, and each task this AI took ────────────────────────────────────────────

/** Local state remains JSON. Every mutation is a pure proposal plus expected-current full-byte CAS in a short same-Node
 * child. Its public --experimental-sqlite flag works at the declared Node22.6 floor; SQLite supplies only process-lifetime
 * exclusion, with no application rows or second state truth. No state/credentials travel in argv or error messages. */
export function stateOf({ rules = settings, home = homedir() } = {}) {
  const folder = expand(rules.state_folder, home, { rules });
  const path = name => join(folder, name);
  const fail = (name, why) => new CommandError(`Local command state ${name} ${why}; read it again before retrying.`, { status: 4 });
  const policy = rules.local_state;
  if (!policy || !['max_bytes', 'writer_wait_ms', 'helper_timeout_ms', 'cas_attempts'].every(key => Number.isSafeInteger(policy[key]) && policy[key] > 0)
      || policy.writer_wait_ms > 2_147_483_647 || policy.helper_timeout_ms <= policy.writer_wait_ms
      || (policy.in_process !== undefined && typeof policy.in_process !== 'boolean'))
    throw fail('policy', 'has invalid byte/wait/helper/retry settings');
  const prepare = () => {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!lstatSync(folder).isDirectory()) throw fail('folder', 'is not a directory');
    chmodSync(folder, 0o700);
  };
  const snapshot = name => {
    let fd;
    try {
      fd = openSync(path(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > policy.max_bytes) throw fail(name, 'is not a bounded regular file');
      const bytes = readFileSync(fd);
      return { bytes, value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) };
    } catch (error) {
      if (error.code === 'ENOENT') return { bytes: null, value: undefined };
      if (error instanceof CommandError) throw error;
      throw fail(name, 'cannot be read as JSON');
    } finally { if (fd !== undefined) closeSync(fd); }
  };
  const read = name => snapshot(name).value;
  const update = (name, propose) => {
    prepare();
    for (let attempt = 0; attempt < policy.cas_attempts; attempt++) {
      const found = snapshot(name), proposal = propose(found.value);
      if (proposal.unchanged) return proposal.answer;
      const after = proposal.remove ? null : Buffer.from(`${JSON.stringify(proposal.value, null, 2)}\n`);
      if (after !== null && after.length > policy.max_bytes) throw fail(name, 'exceeds its byte bound');
      const request = { file: path(name), expected: found.bytes?.toString('base64') ?? null,
        replacement: after?.toString('base64') ?? null, max_bytes: policy.max_bytes, writer_wait_ms: policy.writer_wait_ms };
      // In this process when its node has SQLite without a flag (Node 22.13 and later): starting a helper node cost whole
      // seconds a change on a loaded Mac (Dec 2 2026). An older node starts the helper with --experimental-sqlite.
      let answer, failed = false;
      if (policy.in_process !== false && sqliteHere()) {
        try { answer = { ok: true, ...exchangeLocalState(request) }; } catch (error) {
          answer = { ok: false, code: error.stateCode ?? (error.errcode === 5 || error.code === 'SQLITE_BUSY' ? 'busy' : 'transaction-failed') };
        }
      } else {
        const result = spawnSync(process.execPath, ['--experimental-sqlite', join(HERE, 'local-state-transaction.mjs')], {
          input: JSON.stringify(request), encoding: 'utf8', timeout: policy.helper_timeout_ms, maxBuffer: 4096,
        });
        // The helper may have published before its reply was lost/killed. Refuse without reminting/replaying here;
        // the next command rereads the canonical JSON. Never include helper stderr or state in the refusal.
        try { answer = JSON.parse(result.stdout); } catch { throw fail(name, 'has an unknown helper outcome'); }
        failed = Boolean(result.error) || result.status !== 0;
      }
      if (failed || answer.ok !== true)
        throw fail(name, answer.code === 'busy' ? 'is busy; its active writer was not replaced' : 'could not complete its state transaction');
      if (answer.exchanged === true) return proposal.answer;
      if (answer.exchanged !== false) throw fail(name, 'has an unknown helper outcome');
    }
    throw fail(name, 'changed too often to publish this proposal');
  };
  const write = (name, value) => update(name, () => ({ value }));
  const remove = name => update(name, () => ({ remove: true }));
  const map = (name, value) => {
    if (!object(value)) throw fail(name, 'does not contain an object');
    return value;
  };
  const deadlines = value => {
    const kept = map(rules.direct_calls.until_file, value === undefined ? {} : value);
    if (!Object.values(kept).every(Number.isSafeInteger)) throw fail(rules.direct_calls.until_file, 'has an invalid deadline');
    return kept;
  };
  const holds = value => value === undefined ? {} : map(rules.held_file, map(rules.held_file, value).held);
  return {
    // make is a PURE candidate factory (withUntil supplies clock arithmetic). Concurrent misses may compute discarded
    // candidates; CAS chooses one committed value. Cached reads never call it. No side-effect exactly-once is promised.
    untilOf(key, make) {
      if (!key) return make();
      const found = deadlines(read(rules.direct_calls.until_file));
      if (Object.hasOwn(found, key)) return found[key];
      const until = make();
      if (!Number.isSafeInteger(until)) throw fail(rules.direct_calls.until_file, 'was given an invalid deadline');
      return update(rules.direct_calls.until_file, value => {
        const kept = deadlines(value);
        if (Object.hasOwn(kept, key)) return { unchanged: true, answer: kept[key] };
        return { value: Object.fromEntries([...Object.entries(kept), [key, until]].slice(-rules.direct_calls.until_most)), answer: until };
      });
    },
    held: () => holds(read(rules.held_file)),
    hold(agentId, task) {
      update(rules.held_file, value => {
        const held = holds(value);
        held[`${agentId} ${task.id}`] = { said: short(task.title ?? task.description ?? '', rules.agent_card.doing_chars) };
        return { value: { ...value, held: Object.fromEntries(Object.entries(held).slice(-200)) } };
      });
    },
    letGo(agentId, taskId) {
      update(rules.held_file, value => {
        const held = holds(value); delete held[`${agentId} ${taskId}`];
        return { value: { ...value, held } };
      });
    },
    site: () => { const origin = read(rules.site_file)?.origin; return typeof origin === 'string' && URL.canParse(origin) ? new URL(origin).origin : null; },
    keepSite: origin => write(rules.site_file, { origin }),
    connection: () => read(rules.connection.file) ?? null,
    keepConnection: value => write(rules.connection.file, value),
    forgetConnection: () => remove(rules.connection.file),
    tasksStore: () => { const name = read(rules.tasks.store.file)?.credential_name; return typeof name === 'string' && name ? name : null; },
    keepTasksStore: name => write(rules.tasks.store.file, { credential_name: name }),
    madeKey: () => read(rules.made_key_file) ?? null,
    keepMade: value => write(rules.made_key_file, value),
    forgetMade: () => remove(rules.made_key_file),
  };
}

// ── install-the-command-and-each-ai-apps-skill: the program on PATH and one skill file per AI app ─────────────────────────────────────────────────────

const sameBytes = (path, bytes) => { try { return readFileSync(path).equals(Buffer.from(bytes)); } catch { return false; } };
const writeIfChanged = (path, bytes, mode) => {
  if (sameBytes(path, bytes)) return 'unchanged';
  const existed = existsSync(path);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.new`, bytes, mode ? { mode } : undefined);
  renameSync(`${path}.new`, path);
  return existed ? 'updated' : 'written';
};

/** Copies this program to the stable folder and links it on PATH. Answers one row per place, with what happened. The Workshop
 *  installer owns the copy: each `{cli} install-the-command-and-each-ai-apps-skill` from a newer program writes the files that changed. */
export function installProgram({ rules = settings, home = homedir(), from = HERE } = {}) {
  const folder = expand(rules.install.folder, home, { rules });
  const rows = rules.install.files.map(name => ({ path: join(folder, name), outcome: writeIfChanged(join(folder, name), readFileSync(join(from, name)), name.endsWith('.mjs') ? 0o755 : 0o644) }));
  const link = expand(rules.install.link, home, { rules }), target = join(folder, 'command.mjs');
  let outcome = 'written';
  try {
    if (lstatSync(link).isSymbolicLink() && readlinkSync(link) === target) outcome = 'unchanged';
    else if (lstatSync(link).isSymbolicLink()) { unlinkSync(link); outcome = 'updated'; }
    else outcome = 'refused';
  } catch { /* nothing there yet */ }
  if (outcome === 'refused') rows.push({ path: link, outcome, note: `${link} is a file this program did not make; it was left as it is.` });
  else {
    if (outcome !== 'unchanged') { mkdirSync(dirname(link), { recursive: true }); symlinkSync(target, link); }
    rows.push({ path: link, outcome, ...((process.env.PATH ?? '').split(':').includes(dirname(link)) ? {} : { note: `${dirname(link)} is not on PATH; add it, or run ${link}.` }) });
  }
  return rows;
}

/** The skill text for every app: command-skill.md with this program's command filled in. */
export const skillText = ({ from = HERE, command = cliName() } = {}) => fill(readFileSync(join(from, 'command-skill.md'), 'utf8'), { command });

/** Writes the skill for each app found here (or each one named). Idempotent: an unchanged file is not written again, and a
 *  file at that place that is not this skill (another skill of the same name) is left as it is. */
export function installSkills({ rules = settings, home = homedir(), env = process.env, only = null, text = skillText() } = {}) {
  const ours = `name: ${rules.skill_name}\n`;
  return rules.skills.filter(row => (only ? only.includes(row.id) : row.detect.some(path => existsSync(join(home, path))))).map(row => {
    const root = (row.home_variable && env[row.home_variable]) || join(home, row.folder);
    const path = join(root, row.file);
    let present = null;
    try { present = readFileSync(path, 'utf8'); } catch { /* not there yet */ }
    if (present !== null && !present.includes(ours)) return { app: row.label, path, outcome: 'refused', note: 'another skill is kept there; it was left as it is' };
    return { app: row.label, path, outcome: writeIfChanged(path, text) };
  });
}

// ── What a person or an AI reads ─────────────────────────────────────────────────────────────────────────────────

const QUIET = new Set(['ai_instructions']);
const quiet = value => (object(value) ? Object.fromEntries(Object.entries(value).filter(([name]) => !QUIET.has(name))) : value);
const short = (value, size = 100) => { const text = typeof value === 'string' ? value : JSON.stringify(value); return text && text.length > size ? `${text.slice(0, size - 1)}…` : text ?? ''; };

/** The AIs' names: the name field of the person's `ai_list` list (its formula, a formula-engine binding), evaluated by
 *  tool:evaluate-a-formula over every row's stored value in one call. The list is handed in (`list`: its value as the
 *  person's store holds it); a list with no formula name field is said by name; there is no other way to name an AI. */
export async function namesOf(client, values, list, rules = settings) {
  const fields = Array.isArray(list?.fields) ? list.fields : null;
  const field = fields?.find(row => row.id === list.title_field);
  const binding = field?.kind === rules.who.formula_kind ? field.derive?.request?.binding : null;
  if (!binding) throw new CommandError(fill(rules.who.no_list, { list: rules.who.ai_list }), { status: 2 });
  if (!values.length) return [];
  const answer = await client.op(null, rules.engine.tools_run, { tool: rules.who.formula_tool, input: { binding, rows: values } }, { idempotent: true });
  const named = answer?.result?.values ?? answer?.values;
  if (!Array.isArray(named) || named.length !== values.length) throw new CommandError(fill(rules.who.no_names, { tool: rules.who.formula_tool }), { status: 4 });
  return named.map(name => (typeof name === 'string' && name.trim() ? name : null));
}

/** One AI as list-your-ais-and-what-each-is-doing reads it, from tool:see-who-can-take-work ({ id, type, value, live, seen_at, busy }) and a `name` when one is given. Its
 *  owner is the row's `owner` cell, else the account the door answered for; the AI never types it. Liveness is the
 *  tool's, computed when read; `recent` is within `who.seen_within_days`. */
export function aiOf(row, { name = null, now = Date.now(), owner = null, rules = settings } = {}) {
  const value = object(row?.value) ? row.value : {};
  const seen = Date.parse(row?.seen_at ?? '');
  return { id: row.id, agent_id: value.agent_id ?? row.id, owner: value.owner ?? owner,
    group: name ?? fill(rules.who.no_name, { kind: value.kind ?? rules.who.unknown_kind }),
    seen_at: Number.isFinite(seen) ? new Date(seen).toISOString() : null, ready: row?.live === true, busy: row?.busy ?? 0,
    recent: Number.isFinite(seen) && now - seen <= rules.who.seen_within_days * 86_400_000, working_on: value.working_on ?? null };
}

const latest = rows => rows.reduce((at, row) => (row.seen_at && (!at || row.seen_at > at) ? row.seen_at : at), null);

/** The person's AIs as one line per AI, not per chat: rows grouped by owner (yours first), then by name, each AI with
 *  its chats beneath, ready ones first, then the newest seen. */
export function groupsOf(ais, { you = null } = {}) {
  const byOwner = new Map();
  for (const ai of ais) {
    const owner = byOwner.get(ai.owner) ?? new Map();
    owner.set(ai.group, [...(owner.get(ai.group) ?? []), ai]);
    byOwner.set(ai.owner, owner);
  }
  const chatOrder = (a, b) => Number(b.ready) - Number(a.ready) || String(b.seen_at ?? '').localeCompare(String(a.seen_at ?? '')) || String(a.agent_id).localeCompare(String(b.agent_id));
  return [...byOwner].map(([owner, groups]) => ({ owner, mine: owner === you,
    ais: [...groups].map(([name, chats]) => ({ name, chats: chats.sort(chatOrder), ready: chats.filter(chat => chat.ready).length, last_seen: latest(chats) }))
      .sort((a, b) => b.ready - a.ready || String(b.last_seen ?? '').localeCompare(String(a.last_seen ?? '')) || a.name.localeCompare(b.name)) }))
    .sort((a, b) => Number(b.mine) - Number(a.mine) || String(a.owner).localeCompare(String(b.owner)));
}

/** A time as the person reads it: in this computer's own time zone, with the zone named. */
export const localTime = at => new Date(at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });

/** One owner's AIs: the owner line, each AI's line, and beneath it its ready chats (every chat with `all`). */
function ownerLines(group, { all = false, rules = settings } = {}) {
  const account = group.owner ? `${String(group.owner).slice(0, rules.who.account_chars)}…` : rules.who.unknown_owner;
  return [fill(group.mine ? rules.who.you : rules.who.owner, { account }), ...group.ais.flatMap(ai => [
    `  ${fill(rules.who.ai_line, { name: ai.name, ready: ai.ready, chats: ai.chats.length, seen: ai.last_seen ? fill(rules.who.seen, { at: localTime(ai.last_seen) }) : '' })}`,
    ...ai.chats.filter(chat => all || chat.ready).map(chat => `    ${chat.ready ? 'ready' : 'away'}  ${chat.id}${chat.busy ? `  ${chat.busy} taken` : ''}${chat.working_on ? `  working on: ${short(chat.working_on, 160)}` : ''}${!chat.ready && chat.seen_at ? `  ${fill(rules.who.seen, { at: localTime(chat.seen_at) }).trim()}` : ''}`),
  ])];
}

/** The lines for one task: its id, status, who it is for or who took it and who gave it, its words, and what came of it. */
export function taskLines(task) {
  const assignees = Array.isArray(task.assignees) ? task.assignees : [];
  const whom = task.taken_by ? `  taken by ${task.taken_by}` : assignees.length ? `  for ${assignees.join(', ')}` : '  for anyone';
  return [`${task.id}  ${task.status ?? 'unknown'}${whom}${task.sent_by ? `  from ${task.sent_by}` : ''}`,
    ...(typeof task.description === 'string' && task.description ? [`  description: ${short(task.description, 300)}`] : []),
    ...(typeof task.title === 'string' && task.title ? [`  title: ${short(task.title, 120)}`] : []),
    ...(task.stuck?.words ? [`  in the way: ${short(task.stuck.words, 300)}`] : []),
    ...(task.result !== undefined && task.result !== null ? [`  result: ${short(task.result, 1000)}`] : [])];
}

/** One answer of a wake command: the computer that answered it on the first line, then its refusal or its wakes. */
function scheduleBlock(block, rules) {
  const { answered_by: computer, refused, more_after: next, ...rest } = block;
  const heading = !computer ? rules.words.schedule_unnamed
    : fill(refused ? rules.words.schedule_refused_by : rules.words.schedule_answered_by, { computer });
  return [heading, refused ?? JSON.stringify(rest, null, 2), ...(next == null ? [] : [fill(rules.words.schedule_more_after, { next })])].join('\n');
}

/** Plain lines for a command's answer; --json prints the answer itself instead. */
export function render(command, answer, rules = settings) {
  const value = quiet(answer);
  if (Object.hasOwn(WAKE_COMMANDS, command) && Array.isArray(value.computers)) return value.computers.map(block => scheduleBlock(block, rules)).join('\n');
  if (Object.hasOwn(WAKE_COMMANDS, command) && 'answered_by' in value) return scheduleBlock(value, rules);
  if (command === 'list-your-ais-and-what-each-is-doing' && Array.isArray(value.groups)) {
    const hidden = value.hidden ? [fill(rules.who.hidden, { count: value.hidden, days: rules.who.seen_within_days })] : [];
    if (!value.groups.length) return [rules.who.none, ...hidden].join('\n');
    return [...value.groups.flatMap(group => ownerLines(group, { all: value.all, rules })), ...hidden].join('\n');
  }
  if (['list-tasks', 'show-a-task'].includes(command) && Array.isArray(value.tasks)) return value.tasks.length ? [...value.tasks.flatMap(taskLines), ...(value.more ? [rules.words.more_tasks] : [])].join('\n') : rules.words.no_tasks;
  if (command === 'list-who-can-take-a-task' && Array.isArray(value.who)) return value.who.length ? value.who.map(row => `${row.id}  ${row.live ? 'live' : 'away'}  ${row.busy} taken`).join('\n') : rules.words.no_takers;
  if (command === 'list-your-tools' && Array.isArray(value.tools)) return value.tools.map(row => `${row.id}  ${short(row.job ?? row.label ?? '', 110)}`).join('\n');
  if (['give-a-task', 'say-words-to-an-ai-chat'].includes(command) && object(value.task)) return [fill(value.status === 'already-there' ? rules.words.gave_before : rules.words.gave, { id: value.task_id }), ...taskLines(value.task), ...(value.note ? [value.note] : [])].join('\n');
  if (command === 'take-a-task') return object(value.taken) ? [fill(rules.words.took, { id: value.taken.id }), ...taskLines(value.taken)].join('\n')
    : [value.reason === 'changed' ? fill(rules.words.take_lost, { id: value.task_id, taker: value.task?.taken_by ?? rules.words.another_ai }) : value.reason === 'gone' ? fill(rules.words.take_gone, { id: value.task_id }) : rules.words.nothing_to_take, ...(object(value.task) ? taskLines(value.task) : [])].join('\n');
  if (Object.hasOwn(rules.tasks.actions, command) && typeof value.moved === 'boolean') return [value.moved ? fill(rules.words.moved, { id: value.task_id, from: value.from, to: value.to })
    : fill(rules.words.not_moved, { id: value.task_id, reason: value.reason ?? 'refused' }), ...(object(value.task) ? taskLines(value.task) : [])].join('\n');
  if (typeof value.text === 'string' && Object.keys(value).length === 1) return value.text;
  return JSON.stringify(value, null, 2);
}

// ── Waiting: a read every poll_seconds ───────────────────────────────────────────────────────────────────────────

/** Calls `check()` every `pollSeconds` until it answers a value or `seconds` pass (then null). */
export async function waitFor(check, { seconds, pollSeconds = settings.wait.poll_seconds, sleep = pause } = {}) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const found = await check();
    if (found !== null && found !== undefined) return found;
    const left = deadline - Date.now();
    if (left <= 0) return null;
    await sleep(Math.min(left, pollSeconds * 1000));
  }
}

// ── serve: stay ready and run a command for each task ────────────────────────────────────────────────────────────

/** Runs `command` with the task's words on standard input; answers { ok, output }. */
export function runTask(command, task, { rules = settings, me, spawnImpl = spawn } = {}) {
  return new Promise(resolve => {
    // The task's saved terms travel with it, so a command can check its work against them.
    const terms = JSON.stringify({ taken_at: task.taken_at, outcome: task.outcome, obligations: task.obligations, acceptance: task.acceptance,
      source: task.source ?? null, source_task: task.source_task ?? null, continuation: task.continuation ?? null });
    const child = spawnImpl(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, [settings.env.task_id]: task.id, [settings.env.agent]: me.agent_id, [settings.env.task_context]: terms } });
    let output = '', errors = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), rules.serve.run_timeout_minutes * 60_000);
    child.stdout.on('data', chunk => { output = (output + chunk).slice(-rules.serve.result_chars); });
    child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-2000); });
    child.on('error', error => { clearTimeout(timer); resolve({ ok: false, output: `${command[0]} could not start: ${error.message}` }); });
    child.on('close', code => {
      clearTimeout(timer);
      const words = output.trim() || '(the command printed nothing)';
      if (code !== 0) return resolve({ ok: false, output: (errors || output).trim().slice(-500) || `${command[0]} stopped with ${code}.` });
      try {
        const envelope = JSON.parse(words);
        if (object(envelope) && typeof envelope.result === 'string' && object(envelope.check)) return resolve({ ok: true, output: envelope.result, check: envelope.check });
      } catch { /* plain output carries no check receipt */ }
      resolve({ ok: true, output: words });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(`${wordsOf(task)}\n`);
  });
}

/** One pass: take a task with tasks.tools.take; when there is one, run it, then finish it, say what is in the way, or give
 *  it back when the command failed, each with the task row that makes that move. A move another AI made first is logged,
 *  never retried. */
export async function serveOnce({ client, me, command, state, rules = settings, log, runImpl = runTask, refresh = async () => {} }) {
  const tasksStore = state.tasksStore?.();
  const resource = resourceOf(client, { rules, store: tasksStore ? { credential_name: tasksStore } : null });
  const took = await runTaskMove(resource, { tool: rules.tasks.tools.take, input: { as: me.ai_id }, read: takeReads(me) });
  const task = took.result?.taken;
  if (!object(task)) return false;
  if (!took.kept) { log({ event: 'not_take', task_id: task.id, reason: 'changed' }); return false; }
  state.hold(me.agent_id, task);
  log({ event: 'took', task_id: task.id });
  await refresh();
  const { ok, output = '', stuck = null, check } = await runImpl(command, task, { rules, me, client });
  // A finish needs the saved acceptance and a consumer check receipt for it. A run with neither, or one that failed, is blocked
  // on an owned next step, not given back: its effects may have happened, and the next taker reads them before running again.
  const next = (reason, action = 'Inspect the existing consumer result and requested outcome before deciding whether to execute anything again') =>
    ({ continuation: { owner: me.ai_id, action, after: new Date(Date.now() + rules.serve.continue_after_minutes * 60_000).toISOString(), reason } });
  let action, extra;
  if (stuck) [action, extra] = ['stuck', { words: stuck }];
  else if (ok && checkForTask(check, task)) [action, extra] = ['finish', { result: await kept(keepResult(resultFilesClient(client, rules), task.id, Buffer.from(output, 'utf8'), rules)), summary: output.split('\n')[0].slice(0, 300), check: { ...check, target: task.acceptance.target } }];
  else if (!task.acceptance) [action, extra] = ['wait', next('This task has no saved consumer acceptance, so its requested outcome cannot be checked yet.', 'Ask the sender to add a saved consumer acceptance, then inspect existing consumer state before deciding whether to continue')];
  else [action, extra] = ['wait', next(ok ? 'The command returned successfully but supplied no complete consumer check receipt.' : output || 'The command did not complete; partial effects are unknown.')];
  // The records the move names: the task, its acceptance target for a finish, and the continuation owner (this AI) for a wait.
  const ids = [taskRef(task.id), ...(action === 'finish' ? [{ type: task.acceptance.target.type, id: task.acceptance.target.id }] : []), ...(action === 'wait' ? [recordRef(me.ai_id)] : [])];
  const moved = await runTaskMove(resource, { tool: action === 'finish' ? rules.tasks.tools.finish : rules.tasks.tools.change,
    input: { as: me.ai_id, id: task.id, taken_at: task.taken_at, action, ...extra }, read: { ids } });
  // A task that says what is in the way stays taken (an AG-UI agent's interrupt); any other move ends this AI's hold.
  if (!stuck) state.letGo(me.agent_id, task.id);
  await refresh();
  const movedOk = moved.kept && moved.result?.moved !== false;
  log({ event: movedOk ? action : `not_${action}`, task_id: task.id, ...(movedOk ? {} : { reason: moved.kept ? moved.result?.reason : 'changed' }) });
  return true;
}

// ── The site ────────────────────────────────────────────────────────────────────────────────────────────────────

/** The site this command speaks for: the site file's `site` and `cli` (written by the install line of the site it came from),
 *  else the command's own name as it was run (`invoked`, the link's name). No product is named in this tool: every {site_name} and
 *  {cli} in a sentence a person reads, and in the folders it keeps, is filled from this. */
export function siteOf({ invoked = process.argv[1] ?? '', home = homedir(), rules = settings, env = process.env, platform = process.platform } = {}) {
  const cli = basename(invoked).replace(/\.m?js$/, '');
  const read = folder => { try { return JSON.parse(readFileSync(join(folder, rules.site_file), 'utf8')); } catch { return null; } };
  // The installed program's own state folder first (one read): the program runs from `install.folder`, inside `state_folder`.
  const inside = rules.install.folder.startsWith(`${rules.state_folder}/`) ? rules.install.folder.slice(rules.state_folder.length) : null;
  let site = null, given = {};
  try {
    const ran = dirname(realpathSync(invoked));
    if (inside !== null && ran.endsWith(inside)) {
      const folder = ran.slice(0, -inside.length);
      site = read(folder);
      given = namesOfStateFolder(folder, { rules, home, env, platform });
    }
  } catch { /* not run from a file */ }
  // Else the site this command word was installed for, wherever this computer's support folder keeps it.
  for (const { folder } of site === null ? installedSites({ names: { cli }, rules, home, env, platform }) : []) {
    const found = read(folder);
    if (found?.cli === cli) { site = found; break; }
  }
  // The command name is a shell word; the site is words in any script (only quotes, backslashes, dollars and control
  // characters are refused). With no site file, the names the program's own state folder is named by are the site's.
  const command = value => (typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value) ? value : null);
  const words = value => (typeof value === 'string' && /^[^\p{C}"\\`$]{1,64}$/u.test(value) ? value : null);
  const word = command(site?.cli) ?? command(given.cli) ?? cli;
  return { cli: word, site_name: words(site?.site_name) ?? words(given.site_name) ?? command(site?.cli) ?? word };
}

/** The command name of the one site installed on this computer: the command word the site file names in the one state folder that
 *  holds one (installedSites). A tool another program runs as its own file (not through the link install-the-command-and-each-ai-apps-skill
 *  puts on PATH) learns its site here. Null when no site, or more than one, is installed: it never guesses between sites. */
export function installedCli({ home = homedir(), rules = settings, env = process.env, platform = process.platform } = {}) {
  const found = installedSites({ rules, home, env, platform });
  if (found.length !== 1) return null;
  let site = null;
  try { site = JSON.parse(readFileSync(join(found[0].folder, rules.site_file), 'utf8')); } catch { return null; }
  const cli = typeof site?.cli === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(site.cli) ? site.cli : null;
  return cli !== null && (found[0].cli ?? cli) === cli ? cli : null;
}

/** Makes this program speak for the site installed on this computer, once, for a tool that imports this file and runs under its own
 *  name: its sentences, its state folder (the kept sign-in) and its environment names are the site's, as when the command itself runs. */
export function speakAsInstalledSite({ home = homedir(), rules = settings, env = process.env, platform = process.platform } = {}) {
  if (rules.site) return;
  const cli = installedCli({ home, rules, env, platform });
  speakFor(siteOf({ invoked: cli ?? process.argv[1] ?? '', home, rules, env, platform }), rules);
}

/** Fills {site_name} and {cli} in this program's settings, once: the sentences a person reads and the places it keeps. */
export function speakFor(site, rules = settings) {
  if (rules.site) return;
  const values = { ...site, CLI: site.cli.toUpperCase().replace(/-/g, '_') };
  const filled = value => (typeof value === 'string' ? fill(value, values)
    : Array.isArray(value) ? value.map(filled)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([name, child]) => [name, filled(child)])) : value);
  // Every part, never a list of parts: a part left off a list keeps a raw {cli} in what a person or an AI reads.
  for (const part of Object.keys(rules)) rules[part] = filled(rules[part]);
  rules.site = site;
}

// ── The commands ─────────────────────────────────────────────────────────────────────────────────────────────────

/** What `{cli} help` prints: every row of command.json `commands`, its word, usage and what it says, the general ones first
 *  and then the task ones, with the flags several commands share. */
export function helpText({ rules = settings } = {}) {
  const line = row => {
    const said = `  {cli} ${row.word}${row.usage ? ` ${row.usage}` : ''}`;
    return `${said.padEnd(52)} ${row.says}`;
  };
  const group = name => rules.commands.rows.filter(row => row.group === name).map(line);
  return [
    `{cli}: see your AIs and their tasks, and run your {site_name}'s tools, from any shell.`,
    '',
    ...group('general'),
    `  --pin ID           (run-an-engine-operation, run-a-tool and the wake commands) meet the call at this computer first, then the next --pin in order (repeat it, or give IDs separated by commas; at most ${rules.engine.pins.most})`,
    `  --upload FILE      (run-an-engine-operation, run-a-tool) send FILE's bytes as the call's raw body (at most ${rules.direct_calls.upload_most_bytes} bytes): a session tool takes it as the file argument its row names (byte_argument)`,
    `  --timeout SECONDS  wait this long for one try of a call (default ${rules.retry.attempt_seconds}); a try with no answer may still be running: it is asked again under the same request key, up to ${rules.retry.count} more times, which follows that run to its end and never starts it again`,
    '',
    '  Tasks (a task is one calendar-task record; its assignees are the record ids that may do it: a person, an AI, anything with a record; none means anyone):',
    '  {cli} TASK-COMMAND ... --store NAME                 the tasks are rows of your own database\'s tables: NAME is the connection you saved for it (kept for the next command)',
    ...group('tasks'),
    '',
    '  Record ids are <kind>:<name> (ai:codex-on-mac, person:someone). --as ID acts as another id (default: from',
    '  {CLI}_AGENT or the AI running this). --json prints the answer. --verbose adds the technical details of a refusal.',
  ].join('\n');
}

/** The wake commands (WAKE_COMMANDS): the wakes the person's tool rows declare (each row's `wakes` list), read and switched at the engine's wake
 *  owner (`engine.wake`: list, switch), and one admitted run cancelled (`engine.cancel`). A call names its method only; the
 *  engine finds the owner. A wake is made, changed or removed in its row's `wakes` list, never here.
 *  Every answer names the computer that answered it (`answered_by`). A list is one block per computer: with --pin, each
 *  pin's own; without, each computer the engine names as carried (carriedNow), so no one computer's wakes stand for all. */
export async function schedules(client, [command, ...args], { requestKey, rules = settings, inputFile, route = {}, firstPage = false, readInput = file => readFileSync(file === '-' ? 0 : file, 'utf8') } = {}) {
  const action = WAKE_COMMANDS[command];
  const { wake } = rules.engine;
  const pins = route.pins ?? [];
  if (action === 'list') {
    if (args.length) throw new CommandError(`Use ${cliName()} list-the-tool-wakes.`, { status: 2 });
    return { computers: await listedByComputer(client, rules, pins, firstPage) };
  }
  if (action === 'on' || action === 'off') {
    const [tool, id, ...extra] = args;
    need(tool, `Name the tool: ${cliName()} ${command} TOOL WAKE_ID.`);
    need(id, `Name the wake id: ${cliName()} ${command} TOOL WAKE_ID.`);
    if (extra.length) throw new CommandError(`Use ${cliName()} ${command} TOOL WAKE_ID.`, { status: 2 });
    if (inputFile === undefined) return answeredBySwitch(client, rules, await opWhole(client, null, wake.switch, { tool, id, on: action === 'on' }, { requestKey, route }), pins);
    if (action === 'off') throw new CommandError(rules.words.schedule_input_off, { status: 2 });
    const input = switchInput(inputFile, readInput, rules);
    // An engine older than the input refuses the unknown field; that refusal is passed through with one line of help and
    // the call is never sent again without the input, which would switch the wake on without it.
    const answer = await opWhole(client, null, wake.switch, { tool, id, on: true, input }, { requestKey, route }).catch(error => {
      if (error?.answer?.code === rules.engine.need_refusal.code) error.message = `${error.message}\n${rules.words.schedule_input_old_engine}`;
      throw error;
    });
    return answeredBySwitch(client, rules, answer, pins);
  }
  if (action === 'cancel') {
    const [run, ...extra] = args;
    need(run, `Name the exact admitted run key: ${cliName()} cancel-a-run-a-wake-started RUN_KEY.`);
    if (extra.length) throw new CommandError(`Use ${cliName()} cancel-a-run-a-wake-started RUN_KEY.`, { status: 2 });
    return opWhole(client, null, rules.engine.cancel, { run }, { requestKey, route });
  }
  throw new CommandError(`Unknown wake command ${command}. Run ${cliName()} help.`, { status: 2 });
}

/** The computers the engine names as carried now. A read is asked with a pin no computer of the person's has; the meeting
 *  point refuses it and its words name the carried computers (engine.carried.carried_words). `answer` is set when the engine
 *  answered without a meeting (no computer is announced), `names` are the carried computers, `message` the refusal's words. */
async function carriedNow(client, rules) {
  const carried = rules.engine.carried;
  const probe = `${carried.probe}${randomUUID().slice(0, 8)}`;
  try {
    return { answer: await client.op(null, rules.engine.wake.list, {}, { idempotent: true, route: { pins: [probe] } }), names: [], message: null };
  } catch (error) {
    if (error?.answer?.code !== carried.not_carried) throw error;
    const named = new RegExp(carried.carried_words).exec(error.message ?? '');
    return { answer: null, names: named ? named[1].split(', ') : [], message: error.message ?? null };
  }
}

/** A wake list the engine answers a page at a time (wake:list `next`, trillion-rust e2583bd6e): every page, one door message
 *  each, their wakes joined under the first page's notes. With --first-page only the first, and `more_after` names the
 *  next page's cursor. Nov 22 2026, from 6:15 AM CST: the Mac's whole list was 1,137,328 bytes, past one door message. */
async function everyWakePage(client, rules, first, route, firstPage) {
  const { next, ...page } = first ?? {};
  if (next == null) return page;
  if (firstPage) return { ...page, more_after: next };
  const wakes = [...(page.wakes ?? [])];
  const seen = new Set();
  let after = next;
  for (let asked = 1; after != null; asked += 1) {
    const method = rules.engine.wake.list;
    if (asked >= rules.engine.most_pages) throw new CommandError(rules.words.too_many_pages, { status: 4, detail: fill(rules.words.details.too_many_pages, { method, pages: rules.engine.most_pages }) });
    if (seen.has(after)) throw new CommandError(rules.words.pager_stuck, { status: 4, detail: fill(rules.words.details.pager_stuck, { method, next: short(after, 80) }) });
    seen.add(after);
    const more = await client.op(null, rules.engine.wake.list, { after }, { idempotent: true, route });
    wakes.push(...(more?.wakes ?? []));
    after = more?.next ?? null;
  }
  return { ...page, wakes };
}

/** The wakes one pinned computer answers, every page, under its name; a computer the pin does not name is a refusal under
 *  its name. */
async function listedFrom(client, rules, name, firstPage = false) {
  try {
    const route = { pins: [name] };
    const answer = await everyWakePage(client, rules, await client.op(null, rules.engine.wake.list, {}, { idempotent: true, route }), route, firstPage);
    return { ...answer, answered_by: name };
  } catch (error) {
    if (error?.answer?.code !== rules.engine.carried.not_carried) throw error;
    return { answered_by: name, refused: error.message };
  }
}

/** One block per computer for a list: each pin given (in order), else each computer the engine names as carried now. */
async function listedByComputer(client, rules, pins, firstPage = false) {
  const blocks = [];
  if (pins.length) {
    for (const name of pins) blocks.push(await listedFrom(client, rules, name, firstPage));
    return blocks;
  }
  const now = await carriedNow(client, rules);
  if (now.answer) return [{ ...(await everyWakePage(client, rules, now.answer, {}, firstPage)), answered_by: null }];
  if (!now.names.length) return [{ answered_by: null, refused: now.message }];
  for (const name of now.names) blocks.push(await listedFrom(client, rules, name, firstPage));
  return blocks;
}

/** The computer that switched a wake: the one pin it was sent to, else the one carried computer the switch did not pass
 *  to (the engine names every other computer under `elsewhere`, each with its outcome). Null when that is not one computer. */
async function answeredBySwitch(client, rules, answer, pins) {
  if (pins.length === 1) return { ...answer, answered_by: pins[0] };
  const carried = (await carriedNow(client, rules)).names;
  const elsewhere = Array.isArray(answer.elsewhere) ? answer.elsewhere.map(said => said.computer) : [];
  const candidates = Array.isArray(answer.elsewhere) ? carried : carried.filter(name => pins.length === 0 || pins.includes(name));
  const left = candidates.filter(name => !elsewhere.includes(name));
  return { ...answer, answered_by: left.length === 1 ? left[0] : null };
}

/** The person's own input for a wake switch: one JSON object read from a file (- is standard input), within the engine's size
 *  limit. Refused in words before any call; its values are never printed (an unreadable one names the file, not the text). */
function switchInput(file, readInput, rules) {
  if (file === true || file === '') throw new CommandError(fill(rules.words.schedule_input_object, { cli: cliName() }), { status: 2 });
  let text, value;
  try { text = readInput(file); } catch (error) { throw new CommandError(`Could not read --input ${file === '-' ? 'from standard input' : file}: ${error.code ?? 'unreadable'}.`, { status: 2 }); }
  try { value = JSON.parse(text); } catch { throw new CommandError(fill(rules.words.schedule_input_object, { cli: cliName() }), { status: 2 }); }
  if (!object(value)) throw new CommandError(fill(rules.words.schedule_input_object, { cli: cliName() }), { status: 2 });
  const size = Buffer.byteLength(JSON.stringify(value));
  if (size > rules.engine.wake.max_switch_input_bytes) throw new CommandError(fill(rules.words.schedule_input_size, { limit: rules.engine.wake.max_switch_input_bytes, size }), { status: 2 });
  return value;
}

/** The door and client for this run; a run with no credential says to log in, and only then. */
/** --timeout SECONDS: how long one try of this call waits, a whole number of at least 1 (command.json retry.attempt_seconds
 *  when none is given). The call ends only when its retries are spent. */
const timeoutOf = value => {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new CommandError(settings.words.timeout_range, { status: 2 });
  return number;
};

/**
 * The run request a command sends: `input` with `until` (UTC milliseconds) added when it asks a tool run (`engine.tools_run`)
 * with --timeout and names no `until` of its own: now plus that wait. A door that carries the call to another computer (the
 * gateway's meeting point, trillion-rust src/native_entry/meeting.rs `answer_wait`) waits for its computer's answer until
 * then, at most its own longest call, and without it only its default (120 s): at 12:07-12:12 PM CST Nov 21 2026 two
 * hearings of a 1.18 GB recording were cut there after 2 minutes although --timeout said 1300. The `until` is kept per
 * request key (`stateOf().untilOf`), so the same command asked again under its key sends the same request and the run's
 * journal sees one run. The engine ends the run at `until` too, so the wait asked for is also the run's limit.
 * A session call (`call` beside `tool`) is sent as given: the engine takes `until` only on a run, and a call that names it is
 * refused as tools_run_input_refused (trillion-rust src/tool_runs/tools.rs, a call names tool, input, call and byte_upload
 * alone). From 3:59 PM CST Nov 21 2026 every `op tools:run {tool: tool:your-files, call}` (the engine-operation command's name then) with --timeout was refused so.
 */
export function withUntil(method, input, { requestKey = null, timeoutSeconds, state = null, rules = settings, now = Date.now } = {}) {
  if (method !== rules.engine.tools_run || timeoutSeconds === undefined || !input || typeof input !== 'object' || Array.isArray(input) || input.until !== undefined || input.call !== undefined) return input;
  const make = () => now() + timeoutSeconds * 1000;
  return { ...input, until: typeof state?.untilOf === 'function' ? state.untilOf(requestKey, make) : make() };
}

async function signedInClient(context) {
  const credential = await credentialFor({ env: context.env, store: context.store, grants: context.grants, fetchImpl: context.fetchImpl });
  if (!credential) throw new CommandError(settings.words.no_credential, { status: 3 });
  const pinned = (pinRouteOf(context.flags).pins ?? []).length > 0;
  const door = doorOfThisCommand({ asked: context.asked, declared: context.declared, credential, pinned, env: context.env, state: context.state, localMcp: context.localMcp() });
  // The key this computer keeps goes only to this computer's local door or the address declared in {CLI}_ORIGIN; any other door gets a key the person gives for it ({CLI}_KEY).
  if (credential.kind === 'key' && credential.where !== settings.env.key && !door.local && !door.public) throw new CommandError(settings.words.kept_key_elsewhere, { status: 3 });
  const timeoutSeconds = context.flags.timeout === undefined ? undefined : timeoutOf(context.flags.timeout);
  const renew = credential.kind === 'sign-in' ? () => credentialFor({ env: context.env, store: context.store, grants: context.grants, fetchImpl: context.fetchImpl }) : null;
  const uploadAt = context.flags.upload === undefined ? null : context.uploadDoor(door);
  return engineClient({ door, credential, renew, fetchImpl: context.fetchImpl, wait: context.wait, uploadAt, ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }) });
}

/** This AI's own `ai` record (aiRecordOf) as one `keep` row for the person's own store, conditioned on `held`: the value
 *  that store holds for it now (null when it has none), read there by the caller and handed in. A person's edit made
 *  meanwhile (a nickname, an order) is carried, and the store refuses the keep when its value is no longer `held`. Nothing
 *  is written here. */
export async function publishRecord(client, context, { held = null, rules = settings } = {}) {
  const { engine } = rules;
  const account = context.account ??= (await client.whoami()).account;
  const place = context.place ??= context.placeImpl();
  const holding = holdingOf(context.me, context.state.held());
  const value = aiRecordOf(context.me, { account, held, ...place, holding }, rules);
  return { keep: [{ id: context.me.ai_id, type: engine.ai_type, value, expected: held === null ? null : { type: engine.ai_type, value: held } }] };
}

/** This AI's record kept in the person's tasks store: the store's value read, publishRecord over it, and that one row
 *  written under the store's type for AIs (tasks.store.ai_type), conditioned on what was read. → { kept: id, live }. */
export async function keepPublished(resource, client, context, { rules = settings } = {}) {
  const id = context.me.ai_id;
  const held = await resource(rules.tasks.store.records, 'records:read', { id });
  const [row] = (await publishRecord(client, context, { held: held ?? null, rules })).keep;
  const type = rules.tasks.store.ai_type;
  await resource(rules.tasks.store.records, 'records:write', { records: [{ id, type, value: row.value, expected: held ? { type, value: held } : null }] });
  return { kept: id, live: row.value.live };
}

/** What give-a-task says about when the receiver sees the task: each assignee reads it when it next reads its tasks; anyone's
 *  when someone next takes it. */
export function giveNote(task, rules = settings) {
  const assignees = Array.isArray(task?.assignees) ? task.assignees : [];
  return assignees.length ? fill(rules.give_note.to, { to: assignees.join(', ') }) : rules.give_note.any;
}

/** Where a local bridge finds this computer's engine: the address and where the credential this command holds lives (never
 *  the credential), rewritten whenever it changes, so a rotated key never breaks a bridge that reads this file. A sign-in
 *  the sign-in `sign-in` made is held only by this command (its pass is renewed here and handed to nobody), so a recipe that sends a key
 *  (`{key_env}` in its template) is offered only while a key is what this command holds. */
export function connectionOf({ origin, store, credential = null, rules = settings, account = null, at = new Date().toISOString() }) {
  const signedIn = credential?.kind === 'sign-in';
  const keySource = signedIn ? { kind: credential.kind, where: credential.where }
    : { kind: 'key', env: rules.env.key, where: store.where, keychain_item: rules.keychain_item, key_file: rules.key_file };
  const base = { schema: rules.connection.schema, origin, mcp_url: `${origin}/mcp`, account, key_source: keySource, written_at: at };
  const fill = text => text.replaceAll('{mcp_url}', base.mcp_url).replaceAll('{origin}', origin).replaceAll('{key_env}', rules.env.key);
  const offered = rules.connection.recipes.filter(row => !(signedIn && row.template?.includes('{key_env}')));
  // The connection guide owns app commands; standalone CLI installs point to that current guide rather than ship a copied manual.
  return { ...base, recipes: offered.map(row => ({ id: row.id, label: row.label,
    command: row.guide ? `Follow ${row.label}'s current connection steps: ${new URL(row.guide.path, origin).href}` : fill(row.template),
    ...(row.guide ? { guide: { ...row.guide, url: new URL(row.guide.path, origin).href } } : {}),
  })) };
}
const keepConnection = (context, client, account) => {
  context.state.keepConnection(connectionOf({ origin: client.door.origin, store: context.store, credential: client.credential, account }));
};

/** The audiences a pass names (its `aud` claim, one or a list), read without checking it: which doors it was made for. */
export function audiencesOf(bearer) {
  try {
    const aud = JSON.parse(Buffer.from(String(bearer).split('.')[1] ?? '', 'base64url').toString('utf8')).aud;
    return (Array.isArray(aud) ? aud : [aud]).filter(item => typeof item === 'string');
  } catch { return []; }
}

/** The email a pass names (its `email` claim), or null: a key, or a pass that names none. Read to say who is signed in; the pass is
 *  never checked here (the door checks it on every call). */
export function emailOf(credential) {
  const parts = String(credential?.bearer ?? '').split('.');
  if (parts.length !== 3) return null;
  try {
    const email = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')).email;
    return typeof email === 'string' && email ? email : null;
  } catch { return null; }
}
const signedInWords = (credential, rules = settings) => { const email = emailOf(credential); return email ? fill(rules.words.signed_in, { email }) : rules.words.signed_in_no_email; };

/** Holds the person at this computer's engine (`addPersonHere`) when that engine is the door in use, then asks who they are: a main-built
 *  engine serves no one it has not been told to hold, so asking first is refused. Another engine is not reached by this socket (it admits
 *  people by its own rule). Answers { account }; a refusal is thrown (status 3, or `notTaken` from the add, with the engine's `why` when
 *  it gave one). */
async function knownAs(context, client) {
  if (client.door.local) await addPersonHere({ socket: context.agentSocket(), bearer: client.credential.bearer });
  return client.whoami();
}

const refusedBy = error => error instanceof CommandError && (error.status === 3 || error.notTaken === true);

/** `{cli} sign-in`: the person is known as the credential this computer keeps names them, else one browser sign-in is made (never more
 *  than one per run: a kept credential the engine refuses, for any reason, never blocks it), and then they are known. A new sign-in
 *  that is refused too is said with the engine's reason; nothing is tried again. */
async function login(context, { again = false } = {}) {
  // A kept sign-in the engine refused is not where the new one is made: the new one goes to the site this command came from.
  let refused = false;
  if (!again) {
    let client = null;
    try { client = await signedInClient(context); } catch (error) { if (!refusedBy(error)) throw error; refused = true; }
    // A sign-in made for another engine than the one named is not this one's: the named engine gets its own walk.
    if (client?.credential.kind === 'sign-in' && context.asked && client.door.mcp !== client.credential.resource) client = null;
    // A sign-in this program made that was not asked for every scope the command asks for now is made again.
    if (client?.credential.kind === 'sign-in' && !asksNothingNew(context.grants.read())) client = null;
    if (client) {
      try {
        const known = await knownAs(context, client);
        keepConnection(context, client, known.account);
        return signedInWords(client.credential);
      } catch (error) {
        // A kept credential the engine refuses is no sign-in: the person signs in again. Anything else (an engine that did not answer) is said.
        if (!refusedBy(error)) throw error;
        refused = true;
      }
    }
  }
  if (context.flags['key-stdin']) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const key = Buffer.concat(chunks).toString('utf8').trim();
    if (bearerOf(key, settings) === null) throw new CommandError(fill(settings.bearers.refused, { kinds: settings.bearers.shapes.map(row => row.kind).join(', ') }), { status: 2 });
    context.store.write(key);
  } else {
    // The engine signed in to is the one named (--origin, {CLI}_ORIGIN); else the one a kept sign-in was made for; else the site this
    // command was installed from (`site_file`; no address is kept in this shared tool), where every website sign-up lives. Its
    // protected-resource document names the sign-in server and the resource; one that does not answer is said, and no other is tried.
    const site = context.state.site();
    const keptResource = refused ? null : context.grants.read()?.resource ?? null;
    if (!context.asked && !keptResource && !site) throw new CommandError(settings.words.no_origin, { status: 2 });
    const door = context.asked ? `${context.asked}/mcp` : keptResource ?? `${site}/mcp`;
    const issuer = (await engineServersOf(door, { fetchImpl: context.fetchImpl, rules: settings }))[0];
    if (!issuer) throw door === context.localMcp()
      ? new CommandError(settings.words.not_running, { status: 4, detail: fill(settings.words.details.not_running, { mcp: door, why: 'no protected-resource document' }) })
      : new CommandError(settings.words.not_answering, { status: 4, detail: fill(settings.words.details.not_running, { mcp: door, why: 'no protected-resource document' }) });
    const grant = await signInWithBrowser({ origin: issuer, resourceDoor: door, fetchImpl: context.fetchImpl, ...(context.open ? { open: context.open } : {}) });
    // A sign-in this program made before is ended when a new one replaces it; the Mac app's key is never touched.
    if (context.state.madeKey()?.where === context.grants.where) await endSignIn(context.grants.read(), { fetchImpl: context.fetchImpl });
    context.grants.write(grant);
    context.state.keepMade({ kind: 'sign-in', where: context.grants.where, at: new Date().toISOString() });
  }
  const client = await signedInClient(context);
  const known = await knownAs(context, client).catch(error => { throw refusedBy(error) ? new CommandError(fill(settings.words.refused_new, { why: error.why ?? error.message }), { status: 3, detail: error.detail }) : error; });
  keepConnection(context, client, known.account);
  return signedInWords(client.credential);
}

async function logout(context) {
  const made = context.state.madeKey();
  if (made?.kind === 'sign-in' && made.where === context.grants.where) {
    await endSignIn(context.grants.read(), { fetchImpl: context.fetchImpl });
    context.grants.forget();
    context.state.forgetMade();
    context.state.forgetConnection();
    return settings.words.signed_out;
  }
  const kept = await credentialFor({ env: context.env, store: context.store, grants: context.grants, fetchImpl: context.fetchImpl }).catch(() => null);
  return kept ? settings.words.signed_out_elsewhere_kept : settings.words.not_signed_in;
}

async function serve(context) {
  const agUi = context.flags['ag-ui'] ?? null;
  if (!context.rest.length && !agUi) throw new CommandError(`Say what runs each task: ${cliName()} keep-taking-tasks-and-run-each-one -- COMMAND ARGS (the task's words arrive on its standard input), or ${cliName()} keep-taking-tasks-and-run-each-one --ag-ui URL (an AG-UI agent).`, { status: 2 });
  if (agUi && !/^https?:\/\//.test(agUi)) throw new CommandError('--ag-ui is the address of an AG-UI agent, starting http:// or https://.', { status: 2 });
  // An AG-UI agent keeps one thread per task: the task's id is its thread.
  const runImpl = agUi ? (_command, task, options) => runOnAgUi(agUi, { handoff_id: task.id, words: wordsOf(task) }, { ...options, fetchImpl: context.fetchImpl }) : runTask;
  const client = await signedInClient(context);
  const { me, state } = context;
  const log = entry => process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), agent_id: me.agent_id, ...entry })}\n`);
  const stop = () => { log({ event: 'stopped' }); process.exit(0); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  log({ event: 'ready', ...(agUi ? { ag_ui: agUi } : { command: context.rest[0] }) });
  for (;;) {
    let worked = false;
    try { worked = await serveOnce({ client, me, command: context.rest, state, log, runImpl }); } catch (error) { log({ event: 'failed', error: error.message }); }
    if (!worked) await pause(settings.serve.contact_seconds * 1000);
  }
}


/** `{cli} say-who-updates-this-command`: this program does not fetch code. The installed copy follows the Workshop copy the
 *  engine keeps current (workshopProgram), and `{cli} install-the-command-and-each-ai-apps-skill` run from a newer Workshop
 *  program refreshes the installed files. */
export function updateWords({ rules = settings } = {}) {
  return rules.update.workshop;
}

/** `write-an-inventory-of-the-rows-this-computers-ais-wrote`: the rows this computer's AIs wrote, read from their transcripts
 *  (replay-recorded-writes.mjs, which reads shell lines with this program's own parser and names). It writes only the
 *  inventory folder and needs no credential; its rows are kept in the person's own store by whoever restores them. */
async function records(context) {
  const { flags } = context;
  const replay = await import('./replay-recorded-writes.mjs');
  const host = { parseArgs, expand, settings, programs: new Set([basename(expand(settings.install.link)), basename(fileURLToPath(import.meta.url))]) };
  if (flags.write !== undefined) throw new CommandError('Nothing is written from here: keep the inventory\'s rows in your own store, in its own language.', { status: 2 });
  if (!Number.isFinite(Date.parse(flags.since ?? ''))) throw new CommandError('Name the earliest call to read: --since TIME, for example 2026-01-31T00:00:00Z.', { status: 2 });
  return JSON.stringify(await replay.dryRun({ host, since: flags.since, env: context.env, home: context.transcriptHome }), null, 2);
}

// The input of run-an-engine-operation and run-a-tool: the JSON on the command line, `-` for standard input, or `@FILE` for a file, so a person's data
// (a booker's name and email for a backfilled fact, Nov 21 2026) need never sit in the process list. A file over
// direct_calls.input_file_most_bytes is refused before it is read.
const readJson = async (raw, example, { stdin = process.stdin, rules = settings } = {}) => {
  let text = raw ?? '{}';
  if (text === '-') { const chunks = []; for await (const chunk of stdin) chunks.push(chunk); text = Buffer.concat(chunks).toString('utf8'); }
  else if (text.startsWith('@')) {
    const path = text.slice(1);
    let size;
    try { size = statSync(path).size; } catch (error) { throw new CommandError(`Could not read the input file ${path}: ${error.code ?? 'unreadable'}.`, { status: 2 }); }
    const most = rules.direct_calls.input_file_most_bytes;
    if (size > most) throw new CommandError(`The input file ${path} is ${size} bytes; an input is at most ${most}.`, { status: 2 });
    text = readFileSync(path, 'utf8');
  }
  try { const value = JSON.parse(text); if (object(value)) return value; } catch { /* refused below */ }
  throw new CommandError(`The input is one JSON object, for example ${example}.`, { status: 2 });
};

/** A keep or read the door could not complete exactly is a refusal like any other (status 4: the caller may try again under the same task). */
const kept = async work => { try { return await work; } catch (error) { throw error instanceof KeepRefused ? new CommandError(error.message, { status: 4 }) : error; } };

const readStdin = async stream => { const chunks = []; for await (const chunk of stream) chunks.push(chunk); return Buffer.concat(chunks); };

/** The result of task `id` in a `show-a-task ID` answer, as text; a refusal when the task is not there or has none. */
function taskResultOf(answer, id) {
  const result = answer?.tasks?.[0]?.result;
  if (typeof result !== 'string') throw new CommandError(fill(settings.words.no_result, { id }), { status: 1 });
  return result;
}

/** A whole result: its text, or for bytes that are not text, the raw bytes straight to standard output. */
function printResult(bytes, stdout) {
  const text = bytes.toString('utf8');
  if (Buffer.from(text, 'utf8').equals(bytes)) return text;
  stdout.write(bytes);
  return '';
}

/** Runs one command line; answers the text to print. `seams` carries what tests replace: store, grants, state, open, env,
 *  fetchImpl, wait, place, localDoor (the local door's MCP address, or null), computerName and model. */
/** The fetch every command sends with: through this computer's kept connection (./keep-the-connection.mjs, command.json
 *  `kept_connection`), so a command reuses the connection the last one opened instead of opening its own. */
export function keptConnection({ rules = settings, home = homedir() } = {}) {
  const socket = join(expand(rules.state_folder, home, { rules }), rules.kept_connection.socket);
  return keptFetch({ socket, start: () => { mkdirSync(dirname(socket), { recursive: true, mode: 0o700 }); startKeeper({ socket, idleSeconds: rules.kept_connection.idle_seconds }); } });
}

/** The read or move one task command makes, run through run-a-task-move.mjs: the row reads what it needs, the writes it answers
 *  are applied where they were read, and a write refused because the task changed is answered as "changed". */
async function taskCommand(client, context, { command, call, flags, requestKey, stdinBytes, stdout, print }) {
  const { tools, holder_commands: holders } = settings.tasks;
  const { me, state } = context;
  const store = tasksStoreOf(context);
  const resource = resourceOf(client, { store });
  if (call.call === 'who') call.read.types = whoTypes(store);
  // Who-can-take reads the tasks held now only to count them: in tables, only the fields that count.
  if (store && call.call === 'who') call.read.tasks = { ...call.read.tasks, fields: settings.tasks.store.busy_fields };
  // In tables, a listing asks the store for only the newest it shows (one more, to know there are more), never every task.
  if (store && call.call === 'see' && call.input.id === undefined && call.input.assignee === undefined) {
    call.read.tasks = { ...call.read.tasks, newest: { ...settings.tasks.store.newest, count: (call.input.limit ?? settings.tasks.list_limit) + 1 } };
  }
  const shownOf = found => (found ? { id: found.id, ...found.value } : null);
  const withoutKeep = answer => { const { keep: _keep, ...rest } = answer; return rest; };
  const readOne = async id => shownOf((await readFor(resource, { ids: [taskRef(id)] }))[0] ?? null);
  if (call.call === 'see') {
    const answer = await runTaskMove(resource, { tool: tools.see, input: call.input, key: requestKey, read: call.read });
    if (command === 'print-a-tasks-whole-result') return printResult(await kept(readResult(resultFilesClient(client), taskResultOf(answer.result, call.input.id), settings)), stdout);
    return print(command, withoutKeep(answer.result));
  }
  if (call.call === 'give') {
    // The next turn of a conversation: the chat and the taker come from the turn it follows (its result's in and to),
    // unless --in or --to name others.
    if (call.after) {
      const before = await readOne(call.after);
      if (!before) throw new CommandError(fill(settings.words.no_task, { id: call.after }), { status: 1 });
      let said = null;
      if (typeof before.result === 'string') {
        try { said = JSON.parse(printResult(await kept(readResult(resultFilesClient(client), before.result, settings)), stdout)); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      }
      if (!object(said) || typeof said.in !== 'string') throw new CommandError(fill(settings.words.not_a_turn, { id: call.after }), { status: 1 });
      call.input.source ??= { kind: settings.tasks.turn_source_kind, ref: said.in };
      if (!call.input.assignees && typeof said.to === 'string') { call.input.assignees = [said.to]; call.read.ids.push(recordRef(said.to)); }
    }
    const seconds = call.wait === undefined ? null : Number(call.wait);
    if (seconds !== null && (!Number.isFinite(seconds) || seconds <= 0)) throw new CommandError('--wait is a number of seconds.', { status: 2 });
    // A giver that waits says so on the task (giver_waits_seconds), so a taker takes it at once, apart from work nobody waits on.
    if (seconds !== null) call.input.giver_waits_seconds = Math.min(Math.ceil(seconds), settings.tasks.giver_waits_most_seconds);
    const answer = await runTaskMove(resource, { tool: tools.give, input: call.input, key: requestKey, read: call.read });
    if (!answer.kept) throw new CommandError(settings.words.not_written, { status: 4 });
    const given = withoutKeep(answer.result);
    if (seconds === null) return print(command, { ...given, note: giveNote(given.task) });
    const done = await waitFor(async () => {
      const seen = await readOne(given.task_id);
      return seen && finishedStates.includes(seen.status) ? seen : null;
    }, { seconds, sleep: context.wait });
    if (done) {
      // A finished turn says its reply, as the AI said it, then where the conversation goes on.
      const turnSaid = done.source?.kind === settings.tasks.turn_source_kind && typeof done.result === 'string' && !flags.json
        ? (() => { try { const said = JSON.parse(done.result); return object(said) && typeof said.reply === 'string' ? said : null; } catch { return null; } })() : null;
      if (turnSaid) return `${turnSaid.reply}\n\n${fill(settings.words.turn_next, { id: done.id, ai: turnSaid.ai ?? '', on: turnSaid.on ?? '', cli: cliName() })}\n`;
      return print('show-a-task', { tasks: [done], more: false });
    }
    return print(command, { ...given, note: [giveNote(given.task), fill(settings.words.not_finished, { seconds, id: given.task_id })].join(' ') });
  }
  if (call.call === 'take') {
    const answer = await runTaskMove(resource, { tool: tools.take, input: call.input, key: requestKey, read: call.read });
    if (!answer.kept) {
      const id = answer.result.taken?.id ?? call.input.id;
      return print(command, { taken: null, tried: answer.result.tried ?? 0, task_id: id, reason: 'changed', task: await readOne(id) });
    }
    const taken = answer.result.taken;
    if (object(taken)) state.hold(me.agent_id, taken);
    return print(command, withoutKeep(answer.result));
  }
  if (call.call === 'who') {
    const answer = await runTaskMove(resource, { tool: tools.who, input: call.input, key: requestKey, read: call.read });
    return print(command, withoutKeep(answer.result));
  }
  // A move by id: the task is read first, so a move is made on the task as it is, with the claim it holds.
  const id = call.input.id;
  const [found] = await readFor(resource, { ids: [taskRef(id)] });
  if (!found) throw new CommandError(fill(settings.words.no_task, { id }), { status: 1 });
  if (call.input.result !== undefined) call.input.result = await kept(keepResult(resultFilesClient(client), id, stdinBytes ?? Buffer.from(call.input.result, 'utf8'), settings));
  const task = found.value;
  // The claim a move names is read from the task's own row, when this AI holds it: never from a file the AIs share. A task held
  // by another AI is sent without a claim, and the row refuses it, saying who holds it.
  if (holders.includes(command) && task.taken_by === call.input.as) call.input.taken_at = task.taken_at;
  if (call.input.check && call.input.check.target === undefined && task.acceptance) call.input.check.target = task.acceptance.target;
  // A finish or plan names the consumer its acceptance points at: the saved one for a finish, the one handed in for a plan.
  const acceptanceTarget = call.input.action === 'finish' ? task.acceptance?.target : call.input.acceptance?.target;
  const target = acceptanceTarget ? [{ type: acceptanceTarget.type, id: acceptanceTarget.id }] : [];
  const answer = await runTaskMove(resource, { tool: tools[call.call], input: call.input, key: requestKey, read: { ids: [taskRef(id), ...call.read.ids, ...target] } });
  if (!answer.kept) return print(command, { task_id: id, moved: false, from: task.status, to: null, reason: 'changed', task: await readOne(id) });
  const moved = withoutKeep(answer.result);
  // A move that clears the claim ends this AI's hold on the task (hand-on and resume clear the taker too).
  if (moved.moved && ['finish', 'fail', 'release', 'hand-on', 'resume', 'withdraw', 'remove'].includes(call.input.action)) state.letGo(holderOf(me, state.held(), id), id);
  return print(command, moved);
}

/** A refusal as --json says it: {code, message}, the technical line as `detail` with --verbose, and `engine`, the engine's own
 *  refusal whole when the engine refused (its code, its condition, its detail and cause), so a program keeps why. Dec 3 2026,
 *  7:12 PM CST: wf kept only "tools_tool_not_runnable_here" for refused steps, and the condition that refused them was lost. */
export function refusalLine(error, message, technical = null) {
  return { code: error.code ?? null, message, ...(technical ? { detail: technical } : {}), ...(error.answer && typeof error.answer === 'object' ? { engine: error.answer } : {}) };
}

/** The commands a line of answer-engine-operations-one-per-line may run. */
const LINE_CALLS = ['run-an-engine-operation', 'run-a-tool'];

/** answer-engine-operations-one-per-line: one node answers many calls. Each line of standard input is one call
 *  {id, argv, stdin}: argv as the command would be given it (run-an-engine-operation or run-a-tool, with their own flags,
 *  --request-key and same-key retry among them), and stdin the JSON its `-` reads. Each call runs at once, beside the others,
 *  and its answer is one line on standard output as it ends: {id, status, stdout, stderr}, the exit status and the two
 *  outputs the same call run alone would have made. The calls share one kept connection and one read of the sign-in.
 *  Why: Dec 3 2026, a wf process started one node per engine call (2.4-7.0 s of start and sign-in reads each at load 52-66);
 *  wf now starts this once per process (tools/workflow-host). */
export async function answerLines(seams = {}) {
  const input = seams.stdin ?? process.stdin, output = seams.stdout ?? process.stdout;
  const shared = { ...seams, fetchImpl: seams.fetchImpl ?? keptConnection(), store: seams.store ?? keyStore(), grants: seams.grants ?? grantStore() };
  const write = answer => output.write(`${JSON.stringify(answer)}\n`);
  const running = new Set();
  const answer = async line => {
    let asked = null;
    try { asked = JSON.parse(line); } catch { /* refused below */ }
    const { id = null, argv, stdin = null } = asked !== null && typeof asked === 'object' ? asked : {};
    if (!Array.isArray(argv) || !LINE_CALLS.includes(argv[0])) {
      return write({ id, status: 2, stdout: '', stderr: `A line is one JSON object {id, argv, stdin} whose argv runs ${LINE_CALLS.join(' or ')}.\n` });
    }
    // The JSON the call reads from standard input (`-`) is the line's own stdin, given in its place.
    const words = argv.map(word => (word === '-' && typeof stdin === 'string' ? stdin : String(word)));
    const said = [];
    try {
      const text = await main(words, { ...shared, say: text => said.push(text) });
      write({ id, status: 0, stdout: text ? `${text}\n` : '', stderr: said.map(text => `${text}\n`).join('') });
    } catch (error) {
      // Said as the program's own entry says a refusal: its words, or {code, message} with --json.
      const known = error instanceof CommandError;
      const message = known ? error.message : `${cliName()}: ${error.stack ?? error}`;
      const technical = known && error.detail && words.includes('--verbose') ? error.detail : null;
      const last = words.includes('--json') ? JSON.stringify(refusalLine(error, message, technical)) : [message, technical].filter(Boolean).join('\n');
      write({ id, status: known ? error.status : 1, stdout: '', stderr: [...said, last].map(text => `${text}\n`).join('') });
    }
  };
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const call = answer(line);
    running.add(call);
    call.finally(() => running.delete(call));
  }
  await Promise.all(running);
  return '';
}

export async function main(argv, seams = {}) {
  if (seams.site) speakFor(seams.site);
  // An older install's state moves into this computer's support folder once (moveOlderState). The installed copy, moved with it,
  // is then written again from this program, so it follows the Workshop from its new place. A run given its state or its environment
  // (a test) moves nothing of this computer.
  if (seams.state === undefined && seams.env === undefined) {
    const moved = moveOlderState();
    const real = path => { try { return realpathSync(path); } catch { return path; } };
    const runsFrom = path => !relative(path, real(HERE)).startsWith('..');
    if (moved.length > 0 && !moved.some(row => runsFrom(row.from)) && existsSync(expand(settings.install.folder))) installProgram();
    await carryAgainAfterMove(moved);
  }
  const parsed = parseArgs(argv);
  const [command = 'help', ...spoken] = parsed.words;
  // finish-a-task and mark-a-task-failed with no result words (or `-`) take the result from standard input, as bytes of any size.
  const fromStdin = (command === 'finish-a-task' || command === 'mark-a-task-failed') && spoken.length > 0 && (spoken.length === 1 || (spoken.length === 2 && spoken[1] === '-'));
  const stdinBytes = fromStdin ? await readStdin(seams.stdin ?? process.stdin) : null;
  const words = fromStdin ? [spoken[0], stdinBytes.toString('utf8')] : spoken;
  const flags = parsed.flags;
  const env = seams.env ?? process.env;
  const asked = (flags.origin ?? env[settings.env.origin])?.replace(/\/$/, '') || null;
  // Help reads nothing of this computer, so it is answered before anything is asked of it.
  if (command === 'help' || flags.help) return fill(helpText(), settings.site ? { ...settings.site, CLI: settings.site.cli.toUpperCase().replace(/-/g, '_') } : {});
  if (!COMMAND_WORDS.has(command)) throw unknownCommand(command);
  if (command === 'answer-engine-operations-one-per-line') return answerLines(seams);
  const store = seams.store ?? keyStore(), grants = seams.grants ?? grantStore();
  // What a command reads of this computer is asked at once, together and without blocking (`readAhead`): the computer's name, the
  // sign-in kept, and the key only when no sign-in is (credentialFor's order).
  {
    const named = seams.computerName === undefined ? settings.computer_name.programs[process.platform] : undefined;
    const key = env[settings.env.key] ? null : store.reads;
    await readAhead([
      named && [named[0], named.slice(1)],
      !env[settings.env.key] && grants.reads && [...grants.reads, found => (found.status === 0 ? null : key)],
      !env[settings.env.key] && !grants.reads && key,
    ]);
  }
  const context = { asked, declared: env[settings.env.origin]?.replace(/\/$/, '') || null, flags, env, rest: parsed.rest, transcriptHome: seams.transcriptHome, fetchImpl: seams.fetchImpl ?? (seams.state ? fetch : keptConnection()), wait: seams.wait ?? pause,
    store, grants, state: seams.state ?? stateOf(), open: seams.open ?? null,
    localMcp: seams.localDoor ?? (() => findLocalDoor()), agentSocket: seams.agentSocket ?? (() => findAgentSocket()),
    uploadDoor: seams.uploadDoor ?? (seams.state ? () => null : door => uploadDoorHere(door)),
    me: agentOf({ as: flags.as ?? null, env, computerName: seams.computerName ?? computerNameOf(), ...(seams.model !== undefined ? { model: seams.model } : {}) }),
    placeImpl: seams.place ?? (() => placeOf()) };
  // A run given its state (a test) carries this computer only through the carry it is given.
  context.carry = seams.carry ?? (seams.state ? null : () => carryThisComputer(context));
  const print = (name, answer) => (flags.json ? JSON.stringify(answer, null, 2) : render(name, answer));
  const engine = settings.engine;
  if (command === 'sign-in') return login(context, { again: flags.again === true });
  if (command === 'sign-out') return logout(context);
  if (command === 'make-this-computer-reachable-from-anywhere') return carriedWords(context);
  if (command === 'show-the-address-and-key-source-ai-apps-connect-with' || command === 'save-the-address-and-key-source-ai-apps-connect-with') {
    const credential = await credentialFor({ env, store: context.store, grants: context.grants, fetchImpl: context.fetchImpl }).catch(() => null);
    // Said from the credential held now; the kept file is only what a bridge reads, and is rewritten from this with --write.
    const kept = credential === null && context.state.connection() ? context.state.connection()
      : connectionOf({ origin: (doorFor({ asked: context.asked, declared: context.declared, credential, localMcp: context.localMcp() })).origin, store: context.store, credential });
    if (command === 'save-the-address-and-key-source-ai-apps-connect-with') context.state.keepConnection(kept);
    return flags.json ? JSON.stringify(kept, null, 2) : [`${kept.mcp_url}  (${kept.key_source.kind === 'sign-in' ? 'signed in' : 'key'}: ${kept.key_source.where})`, ...kept.recipes.map(row => `${row.label}: ${row.command}`)].join('\n');
  }
  if (command === 'install-the-command-and-each-ai-apps-skill') {
    const only = flags.harness ? String(flags.harness).split(',') : null;
    const lines = [];
    for (const row of installProgram()) lines.push(`${row.outcome}: ${row.path}${row.note ? ` (${row.note})` : ''}`);
    const skills = installSkills({ only });
    for (const row of skills) lines.push(`${row.outcome}: ${row.app} skill ${row.path}${row.note ? ` (${row.note})` : ''}`);
    if (!skills.length) lines.push('No AI app folders were found here; name one with --harness claude-code,codex,cursor.');
    return lines.join('\n');
  }
  if (command === 'write-an-inventory-of-the-rows-this-computers-ais-wrote') return records(context);
  if (command === 'say-who-updates-this-command') return updateWords();
  // The carrier's key, on descriptor 3 only (the carrier's credential command), never on the output.
  if (command === 'print-the-carrier-key-on-descriptor-3') {
    const key = carrierKeyStore().read();
    if (!key) throw new CommandError(fill(settings.words.not_carried, { why: 'no key is kept here' }), { status: 3 });
    writeSync(3, key.private);
    return '';
  }
  if (command === 'keep-taking-tasks-and-run-each-one') return serve(context);
  // run-a-tool takes the same --pin as run-an-engine-operation and the wake commands: one reader of the flag, so the documented
  // `run-a-tool TOOL JSON` reaches a pinned computer (Nov 28 2026: a call on a pinned computer said "Nothing was sent").
  const direct = Object.hasOwn(settings.direct_calls.flags, command);
  const pinned = direct || Object.hasOwn(WAKE_COMMANDS, command) ? pinRouteOf(flags) : {};
  if (direct) {
    const known = settings.direct_calls.flags[command];
    const unknown = Object.keys(flags).find(name => !known.includes(name));
    if (unknown !== undefined) throw new CommandError(fill(settings.words.unknown_flag, { command, flag: unknown, known: known.map(name => `--${name}`).join(', ') }), { status: 2 });
    if (command === 'print-an-engine-request-without-sending-it') {
      const request = { ...(flags.address ? { address: flags.address } : {}), method: opMethod(words[0]), ...pinned,
        request_key: flags['request-key'] ?? randomUUID(), input: await readJson(words[1], '{"id": "..."}') };
      return JSON.stringify(request, null, 2);
    }
  }
  // A task command's words are checked before anything is sent; then its one read or move runs (taskCommand).
  const requestKey = randomUUID();
  const call = TASK_COMMANDS.has(command) ? argumentsFor(command, { words, flags }, { me: context.me, held: context.state.held(), requestKey }) : null;
  const client = await signedInClient(context);
  // A call that went to another door because this computer declares no local door says so (with --verbose, every place looked at): it never falls through unsaid.
  const say = direct ? (seams.say ?? (text => process.stderr.write(`${text}\n`))) : null;
  if (direct && !context.asked && !client.door.local && context.localMcp() === null) say(noLocalDoorWords(client.door, { verbose: flags.verbose === true }));
  // A move the task rows do not allow is said in the rows' own words, as a refusal (status 1), never as a program failure.
  if (call) return taskCommand(client, context, { command, call, flags, requestKey, stdinBytes, stdout: seams.stdout ?? process.stdout, print })
    .catch(error => { throw error?.code === 'tool_refused' ? new CommandError(error.message, { status: 1 }) : error; });
  if (command === 'keep-this-ais-record-in-the-tasks-store') {
    // This AI's record is kept in the tasks store, where give-a-task and list-your-ais-and-what-each-is-doing read it (users
    // rows, tasks.store.ai_type); a printed keep row nobody applied left every chat unready and refused as an assignee (Nov 21 2026).
    const store = tasksStoreOf(context);
    if (!store) throw new CommandError(settings.words.no_tasks_store, { status: 2 });
    return JSON.stringify(await keepPublished(resourceOf(client, { store }), client, context), null, 2);
  }
  if (command === 'print-this-ais-record-as-a-row-to-keep') {
    const held = words[0] === undefined ? null : await readJson(words[0], '{"kind": "cli"}');
    return JSON.stringify(await publishRecord(client, context, { held }), null, 2);
  }
  if (command === 'whoami') {
    // An engine started again holds no one until told: a pass it has not held is added again here, as login adds it.
    const kept = client.credential.kind === 'key' && client.credential.where !== settings.env.key;
    // A key the Mac app kept long ago that the engine will not read is no sign-in: say so at once, never after retries.
    const known = await knownAs(context, client).catch(error => { throw kept && refusedBy(error) ? new CommandError(settings.words.no_credential, { status: 3, detail: error.detail }) : error; });
    const { account } = known;
    const { agent_id, ai_id, held_as, app, model, provider, computer, harness } = context.me;
    return flags.json ? JSON.stringify({ account_id: account, agent_id, ai_id, held_as, app, model, provider, computer, harness, door: client.door.mcp, local: client.door.local }, null, 2)
      : [signedInWords(client.credential), fill(settings.words.whoami_where, { where: client.door.local ? settings.words.this_mac : new URL(client.door.mcp).host }), fill(settings.words.whoami_ai, { ai: ai_id }), fill(settings.words.whoami_facts, { facts: [app, model, provider, computer].filter(Boolean).join(', ') }),
        ...(flags.verbose === true ? [`account ${account}`, ...(held_as.length ? [`tasks taken before this session had its own id are finished as ${held_as.join(', ')}`] : []), `door ${client.door.mcp}`] : [])].join('\n');
  }
  if (Object.hasOwn(WAKE_COMMANDS, command)) {
    const requestKey = flags['request-key'] ?? randomUUID();
    if (requestKey.length > 160) throw new CommandError('A wake command\'s --request-key may be at most 160 characters so its per-step keys remain unique.', { status: 2 });
    return print(command, await schedules(client, [command, ...words], { requestKey, rules: settings, inputFile: flags.input, route: pinned, firstPage: flags['first-page'] === true }));
  }
  if (command === 'list-your-tools') return print(command, { tools: await allPages(client, null, engine.tools_list, {}, 'tools') });
  if (command === 'sign-in-to-a-remote-tool-server') return JSON.stringify(await connectToolServer(client, words[0], { origin: context.state.site() }), null, 2);
  if (direct) {
    // An answer too large for one reply is read page by page, joined and checked (opWhole) before it is printed.
    const whole = answer => (typeof answer === 'string' ? answer : JSON.stringify(answer, null, 2));
    // One send, and at most one more: an unpinned call refused because its credential is kept only on another computer
    // (needsComputerOf) is sent once to that computer, pinned there, through the door a pinned call goes to; the meeting
    // point carries it only to a computer the person's own account announced. Each answer says which computer answered.
    const sendOnce = async (sending, routeFor) => {
      const sent = await sendFollowingTheCopy({
        client, pins: pinned.pins ?? [], said: say,
        send: async (at, pins) => whole(await sending(at, await routeFor(at, pins.length ? { pins } : {}))),
        clientFor: computer => signedInClient({ ...context, flags: { ...flags, pin: [computer] } }),
      });
      say(answeredByWords(sent.client.door, sent.pins.length ? sent.pins : pinned.pins, { verbose: flags.verbose === true }));
      return sent.answer;
    };
    // One request key for the command, made here when --request-key gives none, so the `until` it sends is kept under the
    // key a refusal names (`retry_with_key`): the command asked again with that key sends the same request, whatever its
    // --timeout says now. Dec 2 2026: run 6e409002 of tool:check-live-screens-signed-in was asked first with a key this
    // command made and kept no `until` for, then again with --request-key 6e409002 and --timeout 600, then 900: each ask
    // sent another `until`.
    const requestKey = flags['request-key'] ?? randomUUID();
    if (command === 'run-a-tool') {
      const tool = need(words[0], `Name the tool: ${cliName()} run-a-tool TOOL JSON, with an id from ${cliName()} list-your-tools.`);
      const input = await readJson(words[1], '{"text": "..."}');
      const timeoutSeconds = flags.timeout === undefined ? undefined : timeoutOf(flags.timeout);
      const request = withUntil(engine.tools_run, { tool, input }, { requestKey, timeoutSeconds, state: context.state });
      return sendOnce((at, route) => opWhole(at, null, engine.tools_run, request, { requestKey, route, upload: uploadOf(flags.upload) }),
        async (at, pins) => ({ ...await routeOf(at, tool, { pins: pins.pins ?? [] }), ...pins }));
    }
    const method = opMethod(words[0]);
    const timeoutSeconds = flags.timeout === undefined ? undefined : timeoutOf(flags.timeout);
    const request = withUntil(method, await readJson(words[1], '{"id": "..."}'), { requestKey, timeoutSeconds, state: context.state });
    return sendOnce((at, route) => opWhole(at, flags.address ?? null, method, request, { requestKey, route, upload: uploadOf(flags.upload) }),
      async (_at, pins) => pins);
  }
  if (command === 'list-your-ais-and-what-each-is-doing') {
    const now = Date.now();
    const { account } = await client.whoami();
    // Who may take work: the records of who_types, handed in with the tasks held now, so each one's busy count is read too.
    const store = tasksStoreOf(context);
    const { result } = await runTaskMove(resourceOf(client, { store }), { tool: settings.who.tool, input: {}, read: { types: whoTypes(store), tasks: { statuses: wordsOfStates([takenState]), ...(store ? { fields: settings.tasks.store.busy_fields } : {}) } } });
    const rows = result?.who ?? [];
    const recent = row => flags.all === true || aiOf(row, { now }).recent;
    const shown = rows.filter(recent);
    const list = flags.list === undefined ? null : readJsonFile(flags.list, 'the list', '{"title_field": "name", "fields": [...]}');
    const names = list === null ? [] : await namesOf(client, shown.map(row => row.value ?? {}), list);
    const ais = shown.map((row, at) => aiOf(row, { name: names[at] ?? null, now, owner: account }));
    return print(command, { you: account, all: flags.all === true, groups: groupsOf(ais, { you: account }), hidden: rows.length - shown.length });
  }
}


/** The Workshop copy of this command that the installed copy runs, or null (rules.install.follow). Only the installed copy follows:
 *  a copy run from anywhere else (the Workshop's own, a checkout) runs itself, so the two never hand off to each other. The
 *  Workshop is found where the engine reads it (trillion-rust src/tool_runs/tools/location.rs, own_places.rs), nothing installed
 *  and no Workshop in the shipped seed: this computer's engine config names its product settings file, whose `tool_sources` are the
 *  launcher's sources, and each person's own places follow them, one file `<person folder>/tool-places/<label>.json` in label order
 *  (a file whose name starts with `.` is being written and never read). The Workshop is the first source, per person, whose folder of
 *  tool folders (`<place>/<packages>`, default `tools`, links followed, inside the place) holds the tool `follow.marker`. */
export function workshopProgram({ rules = settings, home = homedir(), here = HERE, self = fileURLToPath(import.meta.url), env = process.env } = {}) {
  const follow = rules.install.follow;
  const real = path => { try { return realpathSync(path); } catch { return null; } };
  if (real(here) !== real(expand(rules.install.folder, home, { rules }))) return null;
  const ordinary = text => typeof text === 'string' && text !== '' && text.split('/').every(part => part !== '' && part !== '.' && part !== '..' && !part.includes('\\'));
  const inside = (folder, within) => { const part = relative(within, folder); return part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part); };
  /** The place folder `place` names for the person whose folder is `person` (null when no one), or null when it names none. */
  const placeFolder = (place, person) => {
    const ways = ['setting', 'state', 'home', 'at'].filter(way => place[way] !== undefined);
    if (ways.length !== 1) return null;
    const [way] = ways, named = place[way];
    if (way === 'setting') return typeof env[named] === 'string' && isAbsolute(env[named]) ? env[named] : null;
    if (way === 'at') return typeof named === 'string' && isAbsolute(named) ? named : null;
    if (!ordinary(named)) return null;
    return way === 'home' ? join(home, named) : person === null ? null : join(person, named);
  };
  /** This place's folder when its folder of tool folders holds the Workshop's tool, else null. */
  const workshopIn = (source, person) => {
    const folder = placeFolder(source.place, person);
    const packages = source.packages ?? follow.default_packages;
    if (folder === null || !ordinary(packages)) return null;
    const root = real(folder), tools = real(join(folder, packages));
    if (root === null || tools === null || !inside(tools, root)) return null;
    return real(join(tools, follow.marker)) === null ? null : folder;
  };
  const sourceOf = entry => entry && typeof entry === 'object' && typeof entry.label === 'string' && entry.place && typeof entry.place === 'object';
  /** A person's own places in the order of their labels: each file that reads as one entry of its own label. */
  const ownSources = person => {
    let names;
    try { names = readdirSync(join(person, follow.own_places)); } catch { return []; }
    return names.filter(name => !name.startsWith('.') && name.endsWith('.json')).sort().flatMap(name => {
      try {
        const entry = JSON.parse(readFileSync(join(person, follow.own_places, name), 'utf8'));
        return sourceOf(entry) && entry.label === name.slice(0, -'.json'.length) ? [entry] : [];
      } catch { return []; }
    });
  };
  for (const file of rules.computer_config_files) {
    let config;
    try { config = JSON.parse(readFileSync(expand(file, home), 'utf8')); } catch { continue; }
    let sources;
    try { sources = JSON.parse(readFileSync(config[follow.settings_field], 'utf8'))[follow.sources_field]; } catch { return null; }
    const launcher = Array.isArray(sources) ? sources.filter(sourceOf) : [];
    let people;
    try { people = readdirSync(config[follow.persons_field]).map(name => join(config[follow.persons_field], name)); } catch { people = []; }
    // One person's Workshop, never a guess between several: each person adds the first source of theirs that holds it.
    const found = new Set();
    for (const person of people.length === 0 ? [null] : people) {
      for (const source of [...launcher, ...(person === null ? [] : ownSources(person))]) {
        const folder = workshopIn(source, person);
        const program = folder === null ? null : real(join(folder, follow.program));
        if (program !== null) { found.add(program); break; }
      }
    }
    const [program] = found;
    return found.size === 1 && program !== real(self) ? program : null;
  }
  return null;
}

/** The node inside the Mac app (command.json `mac_app`) when this program is not already running under it, else null. */
export function appNodeToRunUnder({ rules = settings, execPath = process.execPath, env = process.env } = {}) {
  // Run again at most once: a run that is already the re-run never starts another, whatever the paths say.
  if (env[rules.env.rerun]) return null;
  // The file system's own spelling of each path (a case-blind disk answers /Applications/x.app for /Applications/X.app).
  const real = path => { try { return realpathSync.native(path); } catch { return null; } };
  const appNode = real(join(rules.mac_app, 'Contents', 'MacOS', 'node'));
  return appNode !== null && appNode !== real(execPath) ? appNode : null;
}

// Run when started as a program (directly, or through the link install-the-command-and-each-ai-apps-skill puts on PATH).
const startedAsProgram = (() => { try { return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (startedAsProgram) {
  // The site this command speaks for, first: its folders, its app and what it follows are the site's.
  const site = siteOf();
  speakFor(site);
  // One node runs the command: the one it was started with. The engine admits only code the Mac app signed on its own socket, and
  // the one request made there (`addPersonHere`) is made by the app's node; every other call goes to the door with its pass.
  // Running the whole program again under the app's node doubled every command's start (Dec 2 2026, load 52: --help 4.9-6.2 s).
  // The installed copy runs the Workshop's copy when there is one; a copy that cannot be loaded leaves this one to run.
  let run = { main, CommandError };
  const followed = workshopProgram();
  if (followed !== null) run = await import(pathToFileURL(followed).href).catch(() => run);
  run.main(process.argv.slice(2), { site }).then(text => { if (text) process.stdout.write(`${text}\n`); }, error => {
    const known = error instanceof run.CommandError || error instanceof CommandError;
    const words = known ? error.message : `${run.cliName?.() ?? 'command'}: ${error.stack ?? error}`;
    // The technical line of a refusal is printed only with --verbose.
    const technical = known && error.detail && process.argv.includes('--verbose') ? error.detail : null;
    // With --json a refusal is {code, message} on the error line, so a program reads the engine's code and never the words.
    process.stderr.write(`${process.argv.includes('--json') ? JSON.stringify((run.refusalLine ?? refusalLine)(error, words, technical)) : [words, technical].filter(Boolean).join('\n')}\n`);
    process.exitCode = known ? error.status : 1;
  });
}
