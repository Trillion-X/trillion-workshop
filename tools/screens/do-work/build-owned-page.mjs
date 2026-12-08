import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const pageAddress = /^\/pages\/tool:[a-z0-9][a-z0-9-]*\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/;
const ownImport = /^\.\.?\//;
const outputName = /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/;
const sharedStyle = 'tool-owned-shared-style';
const sharedAsset = 'tool-owned-shared-asset';
const sharedJSON = 'tool-owned-shared-json';
const styleLoader = '/pages/tool:screens/load-screen.mjs';

function validAddress(address) {
  return typeof address === 'string' && pageAddress.test(address)
    && !address.split('/').some(part => part === '.' || part === '..');
}

function inside(folder, path) {
  const name = relative(folder, path);
  return name && name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name);
}

/**
 * Compile one owner's browser files. The host supplies addresses for shared imports: `link` answers a page address, or
 * `{ compile: FILE }` for a file that has no page address of its own (a part: a folder with no tool card), which is then
 * compiled into this page like the owner's own files.
 */
export async function buildOwnedPage({ build, folder, entry, entries = { index: entry }, outdir, shared = {}, link, resolvers = [] }) {
  const owner = await realpath(folder);
  const entryPoints = await Promise.all(Object.entries(entries).map(async ([output, path]) => {
    if (!outputName.test(output) || typeof path !== 'string') throw new Error('Give each screen entry its own relative output name.');
    const source = await realpath(resolve(owner, path));
    if (!inside(owner, source)) throw new Error('The screen entry must belong to its tool.');
    return { in: source, out: output };
  }));
  if (!entryPoints.length) throw new Error('Give this tool at least one browser entry.');
  const imports = new Map(Object.entries(shared));
  for (const [name, address] of imports) {
    if (!name || !validAddress(address)) {
      throw new Error(`Give shared import ${name} its tool's page address.`);
    }
  }
  return build({
    absWorkingDir: owner,
    entryPoints,
    outdir: resolve(outdir),
    bundle: true,
    format: 'esm',
    splitting: true,
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    logLevel: 'silent',
    write: false,
    metafile: true,
    outExtension: { '.js': '.mjs' },
    loader: { '.svg': 'file', '.woff2': 'file', '.png': 'file', '.webp': 'file', '.wasm': 'file' },
    plugins: [{
      name: 'tool-owned-screen',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, async args => {
          if (args.kind === 'entry-point' || args.pluginData?.checkingOwner) return undefined;
          if (args.namespace === sharedStyle && args.path === styleLoader) return { path: styleLoader, external: true };
          if (args.namespace === sharedJSON) return { path: args.path, external: true };
          const address = imports.get(args.path) ?? await link?.(args, () => builder.resolve(args.path, {
            importer: args.importer, resolveDir: args.resolveDir, kind: args.kind,
            pluginData: { checkingOwner: true }, with: args.with,
          }));
          if (address !== null && typeof address === 'object') {
            if (typeof address.compile !== 'string' || !isAbsolute(address.compile)) {
              return { errors: [{ text: `Give ${args.path} a page address or the absolute file to compile into this page.` }] };
            }
            return { path: address.compile };
          }
          if (address) {
            if (!validAddress(address)) return { errors: [{ text: `Give shared import ${args.path} its tool's page address.` }] };
            if (args.kind === 'import-statement' && address.endsWith('.css')) return { path: address, namespace: sharedStyle };
            if (args.kind === 'import-statement' && address.endsWith('.wasm')) return { path: address, namespace: sharedAsset };
            if (args.kind === 'import-statement' && args.with?.type === 'json' && address.endsWith('.mjs')) {
              return { path: address, namespace: sharedJSON };
            }
            return { path: address, external: true };
          }
          const refuse = () => ({ errors: [{ text: `${args.path} needs a shared page address to leave ${owner}.` }] });
          const localAsset = args.kind === 'url-token' && !isAbsolute(args.path) && !args.path.includes(':');
          if (!ownImport.test(args.path) && !localAsset) return refuse();
          const asked = resolve(args.resolveDir, args.path);
          if (!inside(owner, asked)) return refuse();
          const found = await builder.resolve(args.path, {
            importer: args.importer, resolveDir: args.resolveDir, kind: args.kind,
            pluginData: { checkingOwner: true }, with: args.with,
          });
          if (found.errors.length) return { errors: found.errors };
          if (found.external || !inside(owner, await realpath(found.path))) return refuse();
          return { path: found.path };
        });
        builder.onLoad({ filter: /.*/, namespace: sharedStyle }, ({ path }) => ({
          contents: `import { linkSharedStyles } from ${JSON.stringify(styleLoader)};\n` +
            `await linkSharedStyles(document, ${JSON.stringify([{ tool: path.split('/')[2], address: path }])});`,
          loader: 'js',
        }));
        builder.onLoad({ filter: /.*/, namespace: sharedAsset }, ({ path }) => ({
          contents: `export default ${JSON.stringify(path)};`,
          loader: 'js',
        }));
        builder.onLoad({ filter: /.*/, namespace: sharedJSON }, ({ path }) => ({
          contents: `export { default } from ${JSON.stringify(path)};`,
          loader: 'js',
        }));
      },
    }, ...resolvers],
  });
}
