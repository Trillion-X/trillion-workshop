// tools/add-a-tool-to-a-project/read-data/resolve-hook.mjs
//
// PURPOSE
//   Lets Node find a project's copies by the names they import each other by, wherever each copy's `at` is. The bundler
//   and TypeScript take the add tool's import_map as paths; Node cannot take them as package exports (an exports target
//   must stay inside its package's folder), so this module resolve hook applies the same map (read-data/import-names.mjs
//   importMapOf) to the project's record. register-resolve-hook.mjs registers it (`node --import <it>`, or NODE_OPTIONS).
//
//   The project is found from the copy's own place: the nearest folder above the copy that holds the record
//   (where-each-tool-comes-from.json), and the project's top is the folder above it from which this copy's own line's
//   `at` names this copy. A registration may give { record, top } (paths) instead.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Only a request the map names (an import name of a recorded copy) is changed, to the file under that copy's `at`;
//      every other request goes to the next resolver unchanged.
//   2. The map is read once, when the hook starts, from the record; a place outside the project's top is never named.
//   3. No record found means no names: every request goes on unchanged.
//   4. A file inside a copy's folder whose module type no package.json between it and the copy's folder declares is
//      answered as an ES module (.ts as module-typescript, .js and .mjs as module): copies are ES modules wherever their
//      `at` puts them, so Node never guesses (MODULE_TYPELESS_PACKAGE_JSON). A folder that declares its type keeps it.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { importMapOf } from './import-names.mjs';

const RECORD_FILE = 'where-each-tool-comes-from.json';

/** The record file and the project's top around the copy at `copy` (a folder); null when no folder above holds a record
 *  whose lines place this copy. */
export function projectAround(copy) {
  for (let folder = dirname(copy); ; folder = dirname(folder)) {
    const record = join(folder, RECORD_FILE);
    if (existsSync(record)) {
      const { tools } = JSON.parse(readFileSync(record, 'utf8'));
      for (let top = folder; ; top = dirname(top)) {
        const place = relative(top, copy).split(sep).join('/');
        if (Object.values(tools).some(line => line?.at === place)) return { record, top };
        if (dirname(top) === top) break;
      }
    }
    if (dirname(folder) === folder) return null;
  }
}

/** The names of a record's copies and where each points, absolute: [name or name prefix, target, wildcard]. */
export function namesOf(record, top) {
  const { tools } = JSON.parse(readFileSync(record, 'utf8'));
  const recordAt = relative(top, dirname(record)).split(sep).join('/');
  return Object.entries(importMapOf({ tools }, recordAt)).map(([key, [target]]) => {
    const wild = key.endsWith('/*');
    const at = resolvePath(top, wild ? target.slice(0, -1) : target);
    if (at !== top && !at.startsWith(top + sep)) throw new Error(`${record}: ${key} points outside the project (${target}).`);
    return [wild ? key.slice(0, -1) : key, at, wild];
  });
}

/** The file address `specifier` names through `names`; null when no name covers it. */
export function nameUrl(specifier, names) {
  for (const [key, at, wild] of names) {
    if (!wild && specifier === key) return pathToFileURL(at).href;
    if (wild && specifier.startsWith(key)) {
      const rest = specifier.slice(key.length);
      if (rest.split(/[?#]/u, 1)[0].split('/').includes('..')) return null;
      return pathToFileURL(join(at, rest.split(/[?#]/u, 1)[0])).href + rest.slice(rest.split(/[?#]/u, 1)[0].length);
    }
  }
  return null;
}

const MODULE_FORMAT = { '.ts': 'module-typescript', '.mts': 'module-typescript', '.js': 'module', '.mjs': 'module' };

/** The ES module format for a file inside one of `copies` (absolute folders) that declares no type of its own; null for any
 *  other file. `declared(folder)` says whether a folder's package.json names a type. */
export function copiedFormat(url, copies, declared) {
  if (!url.startsWith('file:')) return null;
  const file = fileURLToPath(url);
  const format = MODULE_FORMAT[file.slice(file.lastIndexOf('.'))];
  const copy = copies.find(folder => file.startsWith(folder + sep));
  if (!format || !copy) return null;
  for (let folder = dirname(file); ; folder = dirname(folder)) {
    if (declared(folder)) return null;
    if (folder === copy) return format;
  }
}

const typed = new Map();
const declaresType = folder => {
  if (!typed.has(folder)) {
    const manifest = join(folder, 'package.json');
    let type = false;
    try { type = existsSync(manifest) && typeof JSON.parse(readFileSync(manifest, 'utf8')).type === 'string'; } catch { type = false; }
    typed.set(folder, type);
  }
  return typed.get(folder);
};

let names = [];
let copies = [];

export async function initialize(data) {
  const found = data?.record && data?.top ? { record: resolvePath(data.record), top: resolvePath(data.top) }
    : projectAround(dirname(dirname(fileURLToPath(import.meta.url))));
  names = found ? namesOf(found.record, found.top) : [];
  copies = names.filter(([, , wild]) => wild).map(([, at]) => at);
}

export async function resolve(specifier, context, next) {
  const url = nameUrl(specifier, names);
  const resolved = await next(url ?? specifier, context);
  const format = copiedFormat(resolved.url, copies, declaresType);
  return format ? { ...resolved, format } : resolved;
}
