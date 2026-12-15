import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { workshopShellImportsPlugin } from './workshop-shell-imports.mjs';

/** The file that makes a folder under tools/ a tool. A folder without one is a part (part.json, files other tools use). */
export const TOOL_CARD = 'what-this-tool-does-and-how-to-run-it.json';

/** The key of a tool's (or part's) part.json that holds what it declares to the page build. */
export const PAGE_DECLARATION = 'workspace_pages';

// What an owner may declare under PAGE_DECLARATION. Every path is inside the declaring tool's folder.
//   outputs               [{ file, source, page? }]  a browser module the owner serves at /pages/tool:<owner>/built/<file>, compiled
//                         from `source`; `page: true` marks a screen's own entry, which no other screen may import.
//   page_once             [path]  files that hold page-wide state (the records store): every page links each once, from the owner.
//   address_aliases       { name: path }  an import name every page may use for one of the owner's files, linked once.
//   root_files            [name]  files straight under tools/ that this owner serves unchanged.
//   shell                 { folder, parts_plugin, parts_declaration }  the web shell the pages build against (exactly one owner).
//   page_compiler         { file }  the module that compiles one owner's page (exactly one owner).
//   stylesheet            { output, kept_sheet, theme, utility_source }  the one shared stylesheet (exactly one owner).
//   browser_dependencies  { folder, always }  where the shared npm modules are served, and those every page needs (exactly one owner).
const SINGLE = ['shell', 'page_compiler', 'stylesheet', 'browser_dependencies'];
const DECLARED = new Set(['outputs', 'page_once', 'address_aliases', 'root_files', ...SINGLE]);

const insideTool = value => typeof value === 'string' && value.length > 0 && !/[\\\u0000-\u001f\u007f]/.test(value)
  && value.split('/').every(part => part && part !== '.' && part !== '..');

/** Every tool's declaration to the page build, read from its part.json: Map of owner folder to what it declared. */
export async function readPageDeclarations(tools) {
  const found = await Promise.all((await readdir(tools)).map(async owner => {
    const text = await readFile(join(tools, owner, 'part.json'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    });
    const declared = text === undefined ? undefined : JSON.parse(text)[PAGE_DECLARATION];
    return declared === undefined ? [] : [[owner, declared]];
  }));
  const declarations = new Map(found.flat().sort(([a], [b]) => (a < b ? -1 : 1)));
  for (const [owner, declared] of declarations) {
    for (const key of Object.keys(declared)) if (!DECLARED.has(key)) throw new Error(`${owner}/part.json ${PAGE_DECLARATION} names ${key}, which the page build does not read.`);
  }
  return declarations;
}

/** The one owner that declares `key`, and what it declared. */
function declaredOnce(declarations, key) {
  const owners = [...declarations].filter(([, declared]) => declared[key] !== undefined);
  if (owners.length !== 1) throw new Error(`Exactly one tool declares ${PAGE_DECLARATION}.${key} in its part.json; ${owners.length} do.`);
  return { owner: owners[0][0], declared: owners[0][1][key] };
}

/**
 * The compiled edges that reach another tool's file that tool does not name public, and that no entry of `listed` allows.
 * An edge is { from, spec, to } with repository-relative paths; `publicOf(owner)` tests a path inside that owner's folder.
 */
export function compiledEdgesPastPublicFiles(edges, { publicOf, listed }) {
  const allowed = new Set(listed.map(edge => `${edge.from}\0${edge.to}`));
  return edges.filter(edge => {
    const [, owner, ...path] = edge.to.split('/');
    const inside = path.join('/');
    return inside !== 'part.json' && !publicOf(owner)(inside) && !allowed.has(`${edge.from}\0${edge.to}`);
  });
}

/**
 * Judge the edges one page build compiled: each edge that crosses into another tool must land on a file that tool names public
 * (its part.json), unless test/imports-past-public-files.json lists that import (`edges`, the file scan's, or `compiled_edges`, the ones only a build sees). The list can only shrink (the push test reads
 * it at the merge-base with origin/main), so a page cannot start compiling a new import past an owner's public files.
 */
export async function checkCompiledEdges(workshop, edges) {
  const helpers = await import(pathToFileURL(join(workshop, 'test-helpers/imports-past-public-files.mjs')).href);
  const kept = JSON.parse(await readFile(join(workshop, helpers.BASELINE_FILE), 'utf8'));
  const listed = [...kept.edges, ...kept.compiled_edges];
  const publics = new Map();
  for (const owner of new Set(edges.map(edge => edge.to.split('/')[1]))) {
    const text = await readFile(join(workshop, 'tools', owner, 'part.json'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    });
    publics.set(owner, helpers.publicTest(text === undefined ? undefined : JSON.parse(text)));
  }
  const beyond = compiledEdgesPastPublicFiles(edges, { publicOf: owner => publics.get(owner), listed });
  if (beyond.length) {
    throw new Error(`${beyond.length} compiled import(s) reach a file its tool does not name public (part.json public or exports), ` +
      'and test/imports-past-public-files.json does not list them. Name the file public in its owner, or move it to the tool whose job it is:\n' +
      beyond.map(edge => `  ${edge.from} imports ${edge.spec} -> ${edge.to} (page ${edge.page})`).join('\n'));
  }
}

/**
 * Build the requested Workshop pages in a staging directory. Every output is
 * under its own tool, including the browser modules other tools load by URL.
 * A part has no page address, so a file of a part is compiled into the page
 * of the tool that imports it, and a part never owns an output.
 * What is built is each tool's own declaration in its part.json (PAGE_DECLARATION); no tool is named here.
 */
export async function buildOwnedWorkspacePages(workshop, output, buildOwnedPage) {
  workshop = await realpath(workshop);
  output = resolve(output);
  if (output === workshop || relative(workshop, output).split(sep)[0] !== '..') {
    throw new Error('Stage generated pages outside the Workshop checkout.');
  }
  const tools = join(workshop, 'tools');
  const declarations = await readPageDeclarations(tools);
  const own = (owner, path) => {
    if (!insideTool(path)) throw new Error(`${owner}/part.json ${PAGE_DECLARATION} names ${JSON.stringify(path)}, which is not a path inside the tool.`);
    return join(tools, owner, path);
  };
  const single = key => declaredOnce(declarations, key);
  const compilerDeclaration = single('page_compiler');
  const compiler = pathToFileURL(own(compilerDeclaration.owner, compilerDeclaration.declared.file));
  buildOwnedPage ??= (await import(compiler.href)).buildOwnedPage;
  const require = createRequire(join(workshop, 'package.json'));
  const { build } = require('esbuild');
  const dependencyRoot = join(workshop, 'node_modules');
  // A pinned Workshop tree links node_modules to its lockfile's shared install.
  const installedDependencies = await realpath(dependencyRoot);
  const shellDeclaration = single('shell');
  const shell = own(shellDeclaration.owner, shellDeclaration.declared.folder);
  const { partsAreToolsPlugin } = await import(pathToFileURL(join(shell, shellDeclaration.declared.parts_plugin)).href);
  const resolvers = [
    workshopShellImportsPlugin(shell, { workshop, modules: dependencyRoot }),
    partsAreToolsPlugin(shell, tools, JSON.parse(await readFile(join(shell, shellDeclaration.declared.parts_declaration), 'utf8'))),
  ];
  const names = new Map();
  const compiled = new Map();
  // Every import a compiled module made into another tool's file, from the pages' own link answers.
  const crossToolEdges = new Map();
  // Every script file a compiled module was made from: the class words the pages draw with are read from them.
  const classSources = new Set();
  const written = new Map();
  const dependencies = single('browser_dependencies');
  // A catalog can be declared by a separate project at runtime.
  const importsFromNpm = new Map(dependencies.declared.always.map(name => [name, null]));
  const dependenciesAddress = '/pages/tool:' + dependencies.owner + '/built/' + dependencies.declared.folder + '/';
  const fixedShared = new Set();
  const noScreenImport = new Set();
  const rootFiles = new Map();
  const aliases = new Map();
  const pathsInside = (root, file) => file.startsWith(root + sep);
  const ownFolder = name => join(tools, name);
  // A file of a folder under tools/ that has no tool card: a part's file, compiled into the page that imports it.
  const partFile = file => {
    if (!pathsInside(tools, file)) return false;
    const [folder, ...path] = relative(tools, file).split(sep);
    return path.length > 0 && !existsSync(join(tools, folder, TOOL_CARD));
  };
  const sourceOwner = file => {
    if (!pathsInside(tools, file)) throw new Error('No Workshop tool owns ' + file);
    const [owner, ...path] = relative(tools, file).split(sep);
    if (!path.length) throw new Error('Leave shared source in an owning tool: ' + file);
    return [owner, path.join('/')];
  };
  function promiseOutput(owner, file, source, options = {}) {
    const address = '/pages/tool:' + owner + '/built/' + file;
    const base = names.get(address);
    if (base && base.source !== source) throw new Error(address + ' names two different files');
    names.set(address, { owner, file, source, ...options });
    return address;
  }
  function linkFile(path) {
    const root = rootFiles.get(path);
    if (root) return promiseOutput(root.owner, root.file, path, { direct: true });

    const [owner, local] = sourceOwner(path);
    const extension = extname(path);
    const direct = ['.wasm', '.woff2', '.png', '.svg', '.webp'].includes(extension);
    const file = 'linked/' + local + (direct || extension === '.css' ? '' : '.mjs');
    return promiseOutput(owner, file, path, { direct });
  }
  const packageFile = name => name.replace(/^@/, 'npm-') + '.mjs';
  for (const [owner, declared] of declarations) {
    for (const name of declared.root_files ?? []) {
      if (!insideTool(name) || name.includes('/')) throw new Error(`${owner}/part.json ${PAGE_DECLARATION}.root_files names ${JSON.stringify(name)}, which is not a file straight under tools/.`);
      rootFiles.set(join(tools, name), { owner, file: name });
    }
    for (const [name, path] of Object.entries(declared.address_aliases ?? {})) {
      if (aliases.has(name)) throw new Error(`${PAGE_DECLARATION}.address_aliases names ${name} in two tools.`);
      aliases.set(name, own(owner, path));
    }
  }
  for (const [owner, declared] of declarations) {
    for (const { file, source, page } of declared.outputs ?? []) {
      promiseOutput(owner, file, own(owner, source));
      if (page) noScreenImport.add(own(owner, source));
    }
    for (const path of declared.page_once ?? []) {
      fixedShared.add(own(owner, path));
      linkFile(own(owner, path));
    }
  }
  async function emit(owner, name, bytes) {
    const path = join(output, owner, 'show', name);
    const previous = written.get(path);
    if (previous) {
      if (!previous.equals(Buffer.from(bytes))) throw new Error(`Two different build outputs for ${owner}/show/${name}`);
      return;
    }
    written.set(path, Buffer.from(bytes));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }
  for (const [address, item] of names) {
    const { owner, file, source, direct } = item;
    const extension = extname(source);
    if (direct) {
      await emit(owner, file, await readFile(source));
      continue;
    }
    if (extension === '.json') {
      const data = JSON.parse(await readFile(source, 'utf8'));
      await emit(owner, file, 'export default ' + JSON.stringify(data) + ';\n');
      continue;
    }
    const [sourcePackage, entry] = sourceOwner(source);
    if (sourcePackage !== owner) throw new Error(`${address} cannot compile files owned by ${sourcePackage}.`);
    const scope = ownFolder(sourcePackage);
    const ownerDependencies = await realpath(join(scope, 'node_modules')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    const filePath = join(output, owner, 'show', file);
    const assets = dirname(filePath);
    const name = file.split('/').at(-1).replace(/\.(mjs|css)$/, '').replaceAll('.', '-');
    // An import of another tool's file is recorded with the file that made it (the compiled-graph check below).
    const crossing = (request, requested) => {
      if (!request.importer || !pathsInside(tools, request.importer) || !pathsInside(tools, requested) || rootFiles.has(requested)) return;
      if (sourceOwner(request.importer)[0] === sourceOwner(requested)[0]) return;
      const edge = {
        from: relative(workshop, request.importer).split(sep).join('/'),
        spec: request.path,
        to: relative(workshop, requested).split(sep).join('/'),
        page: address,
      };
      crossToolEdges.set(`${edge.from}\0${edge.to}\0${address}`, edge);
    };
    // Like the vendor modules below, shared chunks travel as base64 in one tools:page answer.
    // Compact them before esbuild assigns content names so all importers reference the shipped bytes.
    const result = await buildOwnedPage({ build: options => build({ ...options, minify: true, keepNames: true }),
      folder: scope, entries: { [name]: entry }, outdir: assets, resolvers,
      link: async (request, lookup) => {
        if (request.path.startsWith('/pages/tool:')) return request.path;
        if (aliases.has(request.path)) {
          crossing(request, aliases.get(request.path));
          return linkFile(aliases.get(request.path));
        }
        const found = await lookup();
        if (found.errors.length) return undefined;
        const requested = await realpath(found.path);
        const inSharedInstall = pathsInside(installedDependencies, requested);
        const inOwnerInstall = ownerDependencies && pathsInside(ownerDependencies, requested);
        if (inSharedInstall || inOwnerInstall) {
          const prior = importsFromNpm.get(request.path);
          if (prior && prior !== requested) {
            // The lockfile cache can install the same package at the root and under its owner.
            const [first, next] = await Promise.all([readFile(prior), readFile(requested)]);
            if (!first.equals(next)) throw new Error('Browser dependency resolves to two different files: ' + request.path);
          }
          importsFromNpm.set(request.path, prior ?? requested);
          return dependenciesAddress + packageFile(request.path);
        }
        if (noScreenImport.has(requested) && requested !== source) throw new Error('Open the other screen by address: ' + requested);
        crossing(request, requested);
        if (pathsInside(scope, requested) && !fixedShared.has(requested)) return undefined;
        if (partFile(requested)) return { compile: requested };
        return linkFile(requested);
      },
    }).catch(error => { throw new Error(address + ': ' + error.message, { cause: error }); });
    const outputs = result.outputFiles;
    const base = join(assets, name + (extension === '.css' ? '.css' : '.mjs'));
    for (const asset of outputs) {
      await emit(owner, asset.path === base ? file : relative(join(output, owner, 'show'), asset.path), asset.contents);
    }
    compiled.set(address, { sourcePackage, inputs: Object.keys(result.metafile.inputs), owner });
    for (const input of Object.keys(result.metafile.inputs)) {
      if (/^[\w-]+:/.test(input)) continue; // a shared address another tool compiles (namespace:/pages/...), not a file here
      const file = resolve(scope, input);
      if (pathsInside(tools, file) && /\.(m?[jt]sx?)$/.test(file)) classSources.add(file);
    }
  }
  // React packages ship CommonJS entry points. Give the shared dependencies' owner one browser module for each public dependency.
  const vendorsAt = join(output, dependencies.owner, 'show', dependencies.declared.folder);
  const react = new Set(['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime']);
  const entryPoints = Object.fromEntries([...importsFromNpm].sort().map(([name, path]) =>
    [packageFile(name).slice(0, -4), react.has(name) ? name : path ?? name]));
  const vendors = await build({ absWorkingDir: workshop, entryPoints, outdir: vendorsAt, bundle: true, splitting: true,
    format: 'esm', platform: 'browser', minify: true, write: false, outExtension: { '.js': '.mjs' },
    define: { 'process.env.NODE_ENV': '"production"' }, plugins: [{ name: 'react-browser-exports', setup(builder) {
      builder.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, args => args.kind === 'entry-point' && react.has(args.path)
        ? { path: args.path, namespace: 'react-browser-exports' } : undefined);
      builder.onLoad({ filter: /.*/, namespace: 'react-browser-exports' }, ({ path }) => ({
        contents: 'import lib from ' + JSON.stringify(path) + '; export default lib;\n' +
          Object.keys(require(path)).filter(name => /^[$A-Z_a-z][$\w]*$/.test(name) && name !== 'default')
            .map(name => 'export const ' + name + ' = lib.' + name + ';').join('\n'),
        resolveDir: workshop,
        loader: 'js',
      }));
    } }] });
  for (const asset of vendors.outputFiles) await emit(dependencies.owner, relative(join(output, dependencies.owner, 'show'), asset.path), asset.contents);
  const { owner: lookOwner, declared: look } = single('stylesheet');
  const { classCandidates, workspaceUtilitiesOnlySource } = await import(pathToFileURL(own(lookOwner, look.utility_source)).href);
  const { things } = JSON.parse(await readFile(own(lookOwner, look.kept_sheet), 'utf8'));
  const utilities = things.map(row => row.payload).find(row =>
    row?.subject_id === 'resource:global-css' && row.value_json?.includes('tailwindcss v'));
  if (!utilities) throw new Error(`${lookOwner} did not declare its shared utility stylesheet.`);
  // The kept sheet carries the reset, the theme and the utilities of the day it was made; a class a shared part names since
  // (the option row's text-start, Dec 3 2026: every Find row's words sat in the middle of the row) was in no sheet. So the
  // utilities every compiled module names are compiled against the look's theme and laid after it: one later, sorted
  // utilities layer, whose order wins for every class it holds.
  const { compile } = require('@tailwindcss/node');
  const named = await compile(workspaceUtilitiesOnlySource(await readFile(own(lookOwner, look.theme), 'utf8')), {
    base: dirname(require.resolve('tailwindcss/package.json')), onDependency: () => {},
  });
  const candidates = new Set();
  for (const file of [...classSources].sort()) for (const word of classCandidates(await readFile(file, 'utf8'))) candidates.add(word);
  await emit(lookOwner, look.output, JSON.parse(utilities.value_json) + '\n' + named.build([...candidates]));
  await writeFile(join(output, 'compiled.json'), JSON.stringify(Object.fromEntries([...compiled].sort(([a], [b]) => (a < b ? -1 : 1))), null, 2));
  const edges = [...crossToolEdges.values()].sort((a, b) => `${a.from}\0${a.to}\0${a.page}`.localeCompare(`${b.from}\0${b.to}\0${b.page}`));
  await writeFile(join(output, 'compiled-edges.json'), JSON.stringify(edges, null, 2));
  await checkCompiledEdges(workshop, edges);
  return { modules: compiled.size, owners: [...new Set([...names.values()].map(item => item.owner))].sort() };
}
