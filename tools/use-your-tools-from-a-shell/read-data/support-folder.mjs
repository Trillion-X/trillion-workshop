// tools/use-your-tools-from-a-shell/read-data/support-folder.mjs
//
// Purpose
//   The one way any tool, recipe or service on a computer names a place it keeps: a path under {support}, this computer's support
//   folder for the site installed here (support-folder.json `support`: {CLI}_SUPPORT, else macOS Library/Application Support/{site_name},
//   Linux the XDG state folder named for {cli}, Windows LOCALAPPDATA/{site_name}). Published in part.json `public`; a tool takes a
//   copy of this file and support-folder.json through tool:add-a-tool-to-a-project and never types a home dot-folder of its own.
//
// Non-negotiable invariants
//   1. One source: this file and support-folder.json beside it decide every support place. They import only node built-ins and each
//      other; do-work/command.mjs imports them and keeps no copy.
//   2. The site is the one installed on this computer (installedSites): its own folder names it, so a tool's copy needs no command.
//      None, or more than one, is refused; it never guesses between sites.
//   3. A running service is handed its place in {CLI}_SUPPORT by the row that starts it; this resolver is what a direct shell run uses.
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path';
import places from './support-folder.json' with { type: 'json' };

/** A template with each {name} that `values` holds filled in; a name it does not hold stays as written. */
export const fill = (template, values) => template.replace(/\{(\w+)\}/g, (whole, name) => (values[name] === undefined ? whole : String(values[name])));

/** A path from settings with ~ as the home folder. */
const homePath = (path, home) => (path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path);

/** The folder one way of `support` names, or null when its base is not on this computer: `in` home is the home folder, `in`
 *  variable the absolute path the environment variable `variable` holds (a relative or empty one is no base). */
export const supportWay = (way, { home, env }) => {
  const held = way.in === 'variable' ? env[way.variable] : undefined;
  const base = way.in === 'home' ? home : typeof held === 'string' && isAbsolute(held) ? held : null;
  return base === null ? null : way.path ? join(base, way.path) : base;
};

/** The ways to this computer's support folder, in order: the variable `support.variable` names, then the platform's own ways. */
export const supportWays = (rules, platform) => [{ in: 'variable', variable: rules.support.variable, path: '' }, ...(rules.support.platforms[platform] ?? rules.support.other)];

/** The one folder on this computer under which the command, and every tool, recipe and service of its site, keeps its state
 *  ({support} in any path of the settings): the first of supportWays that is there. */
export function supportFolder({ rules = places, home = homedir(), env = process.env, platform = process.platform } = {}) {
  for (const way of supportWays(rules, platform)) {
    const folder = supportWay(way, { home, env });
    if (folder !== null) return folder;
  }
  throw Object.assign(new Error(`No support folder: no way of ${platform} in the settings has its base on this computer.`), { status: 2 });
}

/** A path from settings with {support} as this computer's support folder (supportFolder) and ~ as the home folder. */
export const expand = (path, home = homedir(), { rules = places, env = process.env, platform = process.platform } = {}) =>
  (path === '{support}' || path.startsWith('{support}/') ? join(supportFolder({ rules, home, env, platform }), path.slice('{support}'.length)) : homePath(path, home));

// The names a folder of the settings may be named by, each a named group of one pattern: {cli} a command word, {CLI} the same in
// capitals, {site_name} words of the site.
export const NAME_PATTERNS = { cli: '[a-z][a-z0-9-]{0,31}', CLI: '[A-Z][A-Z0-9_]{0,31}', site_name: '[^\\/\\\\"`$\\p{C}]{1,64}' };
export const namePattern = template => new RegExp(`^${template.split(/(\{\w+\})/).map(part => {
  const name = /^\{(\w+)\}$/.exec(part)?.[1];
  return name && NAME_PATTERNS[name] ? `(?<${name}>${NAME_PATTERNS[name]})` : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}).join('')}$`, 'u');
export const named = text => /\{\w+\}/.test(text);

/** Every folder on this computer that `state_folder` names for some site and that holds a site file, as { folder, cli?, site_name? }
 *  with the names its own path gives. `names` ({ cli, site_name }) fills what is known; a way still named by an unknown name in one
 *  part is found by reading the folder above that part, and the variable way by each environment variable that fits its name. Until
 *  a site's state has moved (moveOlderState), the folders `support.moved_from` names are where it is: they are read when the
 *  support folder holds no site. */
export function installedSites({ names = {}, rules = places, home = homedir(), env = process.env, platform = process.platform } = {}) {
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
export function namesOfStateFolder(folder, { rules = places, home = homedir(), env = process.env, platform = process.platform } = {}) {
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

/** Moves `from` to `into` by rename; across disks no rename can be made, so it is copied (sockets, which mean nothing once moved,
 *  are left) and the old one removed. */
const move = (from, into) => {
  try { renameSync(from, into); } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    cpSync(from, into, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, filter: path => !lstatSync(path).isSocket() });
    rmSync(from, { recursive: true, force: true });
  }
};
// Many runs start at once (a mover's readbacks, a task taker, a carrier's announce): each may find the older folder and try to
// move it. A rename is atomic, so exactly one moves each thing; for the others the thing is gone (ENOENT) or already there
// (EEXIST, ENOTEMPTY), and that is the move done by another run, never a failure (Dec 17 2026 7:29 AM CST: a second run's
// readdirSync of the folder the first had just renamed threw, and the Mac's place move was put back).
const doneByAnother = error => ['ENOENT', 'EEXIST', 'ENOTEMPTY'].includes(error?.code);

/** A tool's place in the support folder (`path`, in the settings' shape), with what an older install kept at `older` (the home
 *  folder's own notation, `~/.<cli>/<name>`) moved into it once, by rename, before it is answered: so the first run of a tool's new
 *  code finds the state its old code kept (cursors, held tasks, keys) and none is lost or begun again. A place that already holds
 *  something keeps it and takes, by rename, each thing of the older folder it does not hold (named in `things`); a thing both hold
 *  stays in the older folder, which is then named in `left`; an older one that is not there moves nothing.
 *  Answers { place, moved, things?, left }. `older` left out (null) is the one rule for every tool: the older place of `{support}/<name>`
 *  is `~/.<cli>/<name>`, the home dot-folder the installed site's command kept everything in before the support folder. */
export function supportPlaceMovedFrom(path, older = null, { home = homedir(), env = process.env, platform = process.platform, rules = places } = {}) {
  const place = supportPlace(path, { home, env, platform, rules });
  const named = older ?? (path.startsWith('{support}/') ? `~/.${installedSite({ rules, home, env, platform }).cli}/${path.slice('{support}/'.length)}` : null);
  if (named === null) return { place, moved: false, left: null };
  const from = homePath(named, home);
  const there = at => { try { lstatSync(at); return true; } catch { return false; } };
  if (resolvePath(from) === resolvePath(place) || !there(from)) return { place, moved: false, left: null };
  mkdirSync(dirname(place), { recursive: true, mode: 0o700 });
  // A folder the new code already made and left empty is no state of its own: the older one is moved over it.
  const empty = at => { try { return lstatSync(at).isDirectory() && readdirSync(at).length === 0; } catch { return false; } };
  if (!there(place) || empty(place)) {
    try { move(from, place); return { place, moved: true, left: null }; } catch (error) { if (!doneByAnother(error)) throw error; }
    if (!there(from)) return { place, moved: false, left: null };
  }
  // A place that already holds state (a folder the new code wrote first, or one an earlier run filled) takes, one by one, each
  // thing of the older folder it does not hold, as moveOlderState does for the command's own folder; a thing both hold stays
  // where it was. Dec 17 2026 12:56 PM CST: record-every-message's place already held 7,559 cursors, the whole move was
  // refused, and 20 cursors kept only in ~/.trillion/record-every-message would have been read again from the start.
  let folder = false;
  try { folder = lstatSync(from).isDirectory() && lstatSync(place).isDirectory(); } catch { /* answered below */ }
  if (!folder) return { place, moved: false, left: there(from) ? from : null };
  let names = [];
  try { names = readdirSync(from); } catch (error) { if (!doneByAnother(error)) throw error; }
  const moved = [];
  for (const name of names) {
    if (there(join(place, name))) continue;
    try { move(join(from, name), join(place, name)); moved.push(name); } catch (error) { if (!doneByAnother(error)) throw error; }
  }
  const left = (() => { try { return readdirSync(from).length > 0; } catch { return false; } })();
  return { place, moved: moved.length > 0, ...(moved.length ? { things: moved } : {}), left: left ? from : null };
}

/** Moves each folder an older install kept its state in (`support.moved_from`) into `state_folder`, once, by rename, so no key,
 *  sign-in or held task is lost: the whole folder when `state_folder` is not there yet, else each thing in it that `state_folder` does
 *  not hold (a thing both hold stays where it was and is named in the answer's `left`). A folder emptied is removed, and so is each
 *  folder above it inside the home folder that is left empty. Across disks no rename can be made, so the folder is copied (sockets,
 *  which mean nothing once moved, are left) and the old one removed. Answers one row per folder moved: `moved` names what this run
 *  moved, the whole folder (`*`) else each thing in it, so a caller acts only on what moved. */
export function moveOlderState({ rules = places, home = homedir(), env = process.env, platform = process.platform } = {}) {
  const to = expand(rules.state_folder, home, { rules, env, platform });
  const folderAt = path => { try { return lstatSync(path).isDirectory(); } catch { return false; } };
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
    rows.push({ from, to, outcome: left.length === 0 ? 'moved' : 'moved_except', moved: whole ? ['*'] : things, ...(left.length ? { left } : {}) });
  }
  return rows;
}

/** The site installed on this computer ({ cli, site_name }), from the one state folder that holds a site file: its own folder names
 *  it, and the file's `cli` must agree with what the folder's path gives. Refused when none, or more than one, is installed. */
export function installedSite({ rules = places, home = homedir(), env = process.env, platform = process.platform } = {}) {
  const found = installedSites({ rules, home, env, platform });
  if (found.length !== 1) throw Object.assign(new Error(`${found.length === 0 ? 'No' : 'More than one'} site is installed on this computer, so no support folder is named.`), { status: 2 });
  let site = null;
  try { site = JSON.parse(readFileSync(join(found[0].folder, rules.site_file), 'utf8')); } catch { /* answered below */ }
  const cli = typeof site?.cli === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(site.cli) ? site.cli : null;
  if (cli === null || (found[0].cli ?? cli) !== cli) throw Object.assign(new Error(`The site file in ${found[0].folder} names no valid command.`), { status: 2 });
  const words = typeof site.site_name === 'string' && /^[^\p{C}"\\`$]{1,64}$/u.test(site.site_name) ? site.site_name : null;
  return { cli, site_name: found[0].site_name ?? words ?? cli };
}

/** The settings with the installed site's names filled in ({cli}, {CLI}, {site_name}); settings already filled are kept. */
const forInstalledSite = ({ rules = places, ...where }) => {
  if (!named(JSON.stringify(rules))) return rules;
  const site = installedSite({ rules, ...where });
  const values = { ...site, CLI: site.cli.toUpperCase().replace(/-/g, '_') };
  return JSON.parse(JSON.stringify(rules), (key, value) => (typeof value === 'string' ? fill(value, values) : value));
};

/** A place in the settings' shape ({support}/..., the home folder's own notation, or absolute) as an absolute path here. */
export function supportPlace(path, { home = homedir(), env = process.env, platform = process.platform, rules = places } = {}) {
  return expand(path, home, { rules: forInstalledSite({ rules, home, env, platform }), env, platform });
}

/** This computer's support folder for the installed site. */
export function supportRoot({ home = homedir(), env = process.env, platform = process.platform, rules = places } = {}) {
  return supportFolder({ rules: forInstalledSite({ rules, home, env, platform }), home, env, platform });
}

/** The command's own places, by their name in support-folder.json (state_folder, key_file): what a tool reads of the command's state. */
export const commandPlace = (name, options = {}) => supportPlace((options.rules ?? places)[name], options);
