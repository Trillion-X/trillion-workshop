import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { workshopShellImportsPlugin } from './workshop-shell-imports.mjs';
import { partsAreToolsPlugin } from '../../workspace-screens/web/scripts/parts-are-tools.mjs';
import { classCandidates, workspaceUtilitiesOnlySource } from '../../screen-look/do-work/workspace-utility-source.mjs';

/** The file that makes a folder under tools/ a tool. A folder without one is a part (part.json, files other tools use). */
export const TOOL_CARD = 'what-this-tool-does-and-how-to-run-it.json';

/**
 * Build the requested Workshop pages in a staging directory. Every output is
 * under its own tool, including the browser modules other tools load by URL.
 * A part has no page address, so a file of a part is compiled into the page
 * of the tool that imports it, and a part never owns an output.
 * The inputs here are explicit entry points, never the Workshop's screen offers.
 */
export async function buildOwnedWorkspacePages(workshop, output, buildOwnedPage) {
  workshop = await realpath(workshop);
  output = resolve(output);
  if (output === workshop || relative(workshop, output).split(sep)[0] !== '..') {
    throw new Error('Stage generated pages outside the Workshop checkout.');
  }
  const compiler = pathToFileURL(join(workshop, 'tools/screens/do-work/build-owned-page.mjs'));
  buildOwnedPage ??= (await import(compiler.href)).buildOwnedPage;
  const require = createRequire(join(workshop, 'package.json'));
  const { build } = require('esbuild');
  const tools = join(workshop, 'tools');
  const dependencyRoot = join(workshop, 'node_modules');
  // A pinned Workshop tree links node_modules to its lockfile's shared install.
  const installedDependencies = await realpath(dependencyRoot);
  const shell = join(tools, 'workspace-screens/web');
  const resolvers = [
    workshopShellImportsPlugin(shell, { workshop, modules: dependencyRoot }),
    partsAreToolsPlugin(shell, tools, JSON.parse(await readFile(join(shell, 'scripts/parts-are-tools.json'), 'utf8'))),
  ];
  const names = new Map();
  const compiled = new Map();
  // Every script file a compiled module was made from: the class words the pages draw with are read from them.
  const classSources = new Set();
  const written = new Map();
  // A catalog can be declared by a separate project at runtime.
  const importsFromNpm = new Map([['zod', null]]);
  const fixedShared = new Set(['records-source.ts', 'records.ts', 'api.ts', 'open-screen.ts', 'screen-runner.ts', 'host-channel.ts', 'store-changes.ts'].map(name =>
    join(shell, 'src/workspace', name)));
  const sources = [
    ['screen-look', 'screen', 'screen-look/show/mount-screen-look-full-surface.tsx'],
    ['find-anything-from-one-box', 'screen', 'find-anything-from-one-box/show/workspace-find.tsx'],
    ['keep-goals-and-focus', 'screen', 'keep-goals-and-focus/show/mount-home-page.tsx'],
    ['workspace-screens', 'menu-bar', 'workspace-screens/web/src/workspace/alone-page.tsx'],
  ];
  const noScreenImport = new Set(sources.map(([, , source]) => join(tools, source)));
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
    if (path === join(tools, 'json-expansion.mjs')) return promiseOutput('shared-code', 'json-expansion.mjs', path, { direct: true });

    const [owner, local] = sourceOwner(path);
    const extension = extname(path);
    const direct = ['.wasm', '.woff2', '.png', '.svg', '.webp'].includes(extension);
    const file = 'linked/' + local + (direct || extension === '.css' ? '' : '.mjs');
    return promiseOutput(owner, file, path, { direct });
  }
  const packageFile = name => name.replace(/^@/, 'npm-') + '.mjs';
  for (const [owner, entry, source] of sources) promiseOutput(owner, entry + '.mjs', join(tools, source));
  for (const file of fixedShared) linkFile(file);
  promiseOutput('keep-goals-and-focus', 'home-card.mjs', join(tools, 'keep-goals-and-focus/show/home-card-mount.tsx'));
  promiseOutput('keep-goals-and-focus', 'menu-greeting.mjs', join(tools, 'keep-goals-and-focus/show/home-mount.tsx'));
  promiseOutput('workspace-screens', 'screens-together.mjs', join(shell, 'src/workspace/screen-own-arrangement.ts'));
  promiseOutput('ui', 'notification-panel.mjs', join(tools, 'ui/show/coss/notification-panel.tsx'));
  promiseOutput('ui', 'card.mjs', join(tools, 'ui/show/card/Card.tsx'));
  promiseOutput('screens', 'a2ui.mjs', join(tools, 'screens/show/a2ui.ts'));
  promiseOutput('screen-look', 'wear.mjs', join(tools, 'screen-look/show/apply-chosen-screen-look.ts'));
  promiseOutput('screen-look', 'start-owned-screen-look.mjs', join(tools, 'screen-look/show/start-owned-screen-look.ts'));
  for (const [owner, entry] of sources) {
    const boot = entry === 'menu-bar' ? 'menu-bar-boot' : 'open-page';
    promiseOutput(owner, `${boot}.mjs`, join(tools, owner, 'show', `${boot}.ts`));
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
    const result = await buildOwnedPage({ build, folder: scope, entries: { [name]: entry }, outdir: assets, resolvers,
      link: async (request, lookup) => {
        if (request.path.startsWith('/pages/tool:')) return request.path;
        if (request.path === '#workspace-records') return linkFile(join(shell, 'src/workspace/records.ts'));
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
          return '/pages/tool:ui/built/dependencies/' + packageFile(request.path);
        }
        if (noScreenImport.has(requested) && requested !== source) throw new Error('Open the other screen by address: ' + requested);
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
  // React packages ship CommonJS entry points. Give the shared UI owner one browser module for each public dependency.
  const vendorsAt = join(output, 'ui/show/dependencies');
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
  for (const asset of vendors.outputFiles) await emit('ui', relative(join(output, 'ui/show'), asset.path), asset.contents);
  const screenLook = join(tools, 'screen-look');
  const { things } = JSON.parse(await readFile(join(screenLook, 'things-to-store-and-run.json'), 'utf8'));
  const utilities = things.map(row => row.payload).find(row =>
    row?.subject_id === 'resource:global-css' && row.value_json?.includes('tailwindcss v'));
  if (!utilities) throw new Error('Screen Look did not declare its shared utility stylesheet.');
  // The kept sheet carries the reset, the theme and the utilities of the day it was made; a class a shared part names since
  // (the option row's text-start, Dec 3 2026: every Find row's words sat in the middle of the row) was in no sheet. So the
  // utilities every compiled module names are compiled against Screen Look's theme and laid after it: one later, sorted
  // utilities layer, whose order wins for every class it holds.
  const { compile } = require('@tailwindcss/node');
  const named = await compile(workspaceUtilitiesOnlySource(await readFile(join(screenLook, 'show/coss-workspace.css'), 'utf8')), {
    base: dirname(require.resolve('tailwindcss/package.json')), onDependency: () => {},
  });
  const candidates = new Set();
  for (const file of [...classSources].sort()) for (const word of classCandidates(await readFile(file, 'utf8'))) candidates.add(word);
  await emit('screen-look', 'global.css', JSON.parse(utilities.value_json) + '\n' + named.build([...candidates]));
  await writeFile(join(output, 'compiled.json'), JSON.stringify(Object.fromEntries(compiled), null, 2));
  return { modules: compiled.size, owners: [...new Set([...names.values()].map(item => item.owner))].sort() };
}
