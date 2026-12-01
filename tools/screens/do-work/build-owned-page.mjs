import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const pageAddress = /^\/pages\/tool:[a-z0-9][a-z0-9-]*\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/;
const ownImport = /^\.\.?\//;

function inside(folder, path) {
  const name = relative(folder, path);
  return name && name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name);
}

/** Compile one owner's browser entry. The host supplies addresses for shared imports. */
export async function buildOwnedPage({ build, folder, entry, outdir, shared = {} }) {
  const owner = await realpath(folder);
  const source = await realpath(resolve(owner, entry));
  if (!inside(owner, source)) throw new Error('The screen entry must belong to its tool.');
  const imports = new Map(Object.entries(shared));
  for (const [name, address] of imports) {
    if (!name || typeof address !== 'string' || !pageAddress.test(address)
        || address.split('/').some(part => part === '.' || part === '..')) {
      throw new Error(`Give shared import ${name} its tool's page address.`);
    }
  }
  return build({
    absWorkingDir: owner,
    entryPoints: [{ in: source, out: 'index' }],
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
    loader: { '.svg': 'file', '.woff2': 'file', '.png': 'file', '.webp': 'file' },
    plugins: [{
      name: 'tool-owned-screen',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, async args => {
          if (args.kind === 'entry-point' || args.pluginData?.checkingOwner) return undefined;
          const address = imports.get(args.path);
          if (address) return { path: address, external: true };
          const refuse = () => ({ errors: [{ text: `${args.path} needs a shared page address to leave ${owner}.` }] });
          const localAsset = args.kind === 'url-token' && !isAbsolute(args.path) && !args.path.includes(':');
          if (!ownImport.test(args.path) && !localAsset) return refuse();
          const asked = resolve(args.resolveDir, args.path);
          if (!inside(owner, asked)) return refuse();
          const found = await builder.resolve(args.path, {
            importer: args.importer, resolveDir: args.resolveDir, kind: args.kind,
            pluginData: { checkingOwner: true },
          });
          if (found.errors.length) return { errors: found.errors };
          if (found.external || !inside(owner, await realpath(found.path))) return refuse();
          return { path: found.path };
        });
      },
    }],
  });
}
