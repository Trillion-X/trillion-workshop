// scripts/tool-folders.mjs
//
// Purpose
//   Where the Workshop's shared rows and tool folders are, read from records/tool-folders.json: the files of rows to
//   load at deploy, and which folder holds each tool package by name. The open tools live in the public
//   trillion-workshop module (github.com/Trillion-X/trillion-workshop, installed by package.json); the closed parts of
//   this repository are read the same way. Nothing here names a tool, a package or a module.
//
// Non-negotiable invariants
//   1. A tool folder name is found in exactly one place; a second folder of the same name is refused, never shadowed.
//   2. A listed module that is not installed is refused with what to run, never skipped.
//   3. A folder path stays inside its repository or module: no absolute path and no "..".
//
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { offeredRowsIn } from '../../../../tools/keep-and-wake-ai-sessions-on-this-computer/src/workspace/offered-screens.mjs';
import { resolveLocal } from '../../../../tools/check-bundle-package-boundaries/scripts/part-side-effects.mjs';

const repo = resolve(import.meta.dirname, '..');
const inside = (path, what) => {
  if (typeof path !== 'string' || path.startsWith('/') || path.split('/').includes('..')) throw new Error(`records/tool-folders.json: ${what} must be a folder inside its repository or module, not ${JSON.stringify(path)}.`);
  return path;
};

/** The files of rows and the tool folder of each package name that `folders` (records/tool-folders.json) lists.
 *  A module is read from `modules`, except one `installedAt` names (the Workshop itself, which no node_modules entry links to). */
export function toolFolders(folders = JSON.parse(readFileSync(resolve(repo, 'records/tool-folders.json'), 'utf8')).folders, root = repo, modules = join(root, 'node_modules'), installedAt = {}) {
  const rowFiles = [];
  const packages = new Map();
  for (const folder of folders) {
    const base = folder.module === undefined ? root : (Object.hasOwn(installedAt, folder.module) ? installedAt[folder.module] : resolve(modules, inside(folder.module, 'module')));
    if (!existsSync(base)) throw new Error(`The tool folders in ${folder.module} are not installed; run npm install.`);
    if (folder.rows !== undefined) {
      const named = new RegExp(folder.rows_named);
      const at = resolve(base, inside(folder.rows, 'rows'));
      rowFiles.push(...readdirSync(at).filter(name => named.test(name)).sort().map(name => join(at, name)));
    }
    if (folder.packages === undefined) continue;
    const at = resolve(base, inside(folder.packages, 'packages'));
    const excluded = folder.exclude_packages ?? [];
    if (!Array.isArray(excluded) || excluded.some(name => typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(name))) throw new Error('Package exclusions must name exact package folders.');
    for (const name of readdirSync(at, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()) {
      if (excluded.includes(name)) continue;
      const where = join(at, name);
      if (packages.has(name)) throw new Error(`Two tool folders are named ${name}: ${packages.get(name)} and ${where}. Rename or remove one.`);
      packages.set(name, where);
      const rows = folder.rows_in_each_package && join(where, folder.rows_in_each_package);
      if (rows && existsSync(rows)) rowFiles.push(rows);
    }
  }
  const packageDir = name => {
    const where = packages.get(name);
    if (!where) throw new Error(`No tool folder has the package ${name}; add it to a folder listed in records/tool-folders.json.`);
    return where;
  };
  return { rowFiles, packageDir };
}

function confinedPath(folder, path) {
  const target = realpathSync(resolve(folder, path));
  const within = relative(folder, target);
  if (within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) {
    throw new Error(`The tool path ${path} leaves ${folder}.`);
  }
  return target;
}

/** The copies selected by an explicitly supplied git project, read in the same way as the add tool. */
export async function projectToolFolders(folder) {
  const { IMPORT_ROOT, RECORD_FILE, placeOf, readProjectRecord, recordPlace } = await import('../../../../tools/add-a-tool-to-a-project/read-data/record.ts');
  const project = realpathSync(folder);
  const place = recordPlace(project);
  const packages = new Map();
  const copiedFiles = new Map();
  if (place !== null) {
    const receipt = confinedPath(project, join(place, RECORD_FILE));
    if (receipt !== resolve(project, place, RECORD_FILE) || !statSync(receipt).isFile()) throw new Error(`The project's tool receipt must be a regular file: ${receipt}`);
    const { record } = readProjectRecord(resolve(project, place));
    for (const [name, copy] of Object.entries(record.tools)) {
      const at = confinedPath(project, placeOf(copy.at, `Where ${name} is copied`));
      if (!statSync(at).isDirectory()) throw new Error(`The copied tool ${name} is not a folder: ${at}.`);
      if (existsSync(join(at, 'part.json'))) confinedPath(at, 'part.json');
      packages.set(name, at);
      copiedFiles.set(name, copy.files);
    }
  }
  const screenPackages = new Map();
  const offered = offeredRowsIn(packages, project).filter(({ id, screen, offeredBy }) => {
    if (screen.kind !== 'module') return true;
    const name = screen.module?.package;
    if (!name || !screen.module.entry) throw new Error(`The project screen ${id} must name its package and entry.`);
    const at = packages.get(offeredBy);
    const entry = placeOf(screen.module.entry, `Entry for ${id}`);
    const files = copiedFiles.get(offeredBy);
    // A registry may copy only a dependency's shared files and leave its own screen behind.
    if (files && !Object.hasOwn(files, entry) && !existsSync(join(at, entry))) return false;
    if (!entry || !statSync(confinedPath(at, entry)).isFile()) throw new Error(`The project screen ${id} must name a file in ${at}.`);
    if (screenPackages.has(name) && screenPackages.get(name) !== at) throw new Error(`Two copied tools offer screen modules in package ${name}.`);
    screenPackages.set(name, at);
    return true;
  });
  const isWithin = file => file === project || file.startsWith(project + sep);
  return {
    offered,
    rowFiles: [],
    packageDir(name) {
      const at = screenPackages.get(name);
      if (!at) throw new Error(`The project has no screen package ${name}.`);
      return at;
    },
    owns: isWithin,
    imports: {
      name: 'project-tool-imports',
      setup(builder) {
        builder.onResolve({ filter: /^trillion-workshop\/tools\// }, args => {
          if (!isWithin(args.importer)) return undefined;
          const [name, ...path] = args.path.slice(IMPORT_ROOT.length).split('/');
          const at = packages.get(name);
          if (!at) throw new Error(`The project does not hold the tool ${name}.`);
          const asked = resolveLocal(join(at, ...path));
          if (!asked) throw new Error(`The project's copy of ${name} does not hold ${path.join('/')}.`);
          return { path: confinedPath(at, asked) };
        });
        builder.onResolve({ filter: /^(\.\.?\/|\/)/ }, args => {
          if (!isWithin(args.importer)) return undefined;
          const asked = resolve(args.resolveDir, args.path);
          if (!isWithin(asked)) throw new Error(`The screen import ${args.path} leaves its project.`);
          const target = resolveLocal(asked);
          return target ? { path: confinedPath(project, target) } : undefined;
        });
      },
    },
  };
}
