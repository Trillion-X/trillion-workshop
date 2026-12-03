import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifestIdentity } from '../../content-identity/read-data/manifest.mjs';
import { untarGz } from '../../keep-and-wake-ai-sessions-on-this-computer/src/tar-gz.mjs';
import { runInDatabase } from './publish-tool-in-database.mjs';
import { descriptorProblems, fingerprintOf, MAX_SAVED_BYTES, SAVED_TABLE } from './save-tool.mjs';

const CARD = 'what-this-tool-does-and-how-to-run-it.json';
const own = (value, key) => Object.hasOwn(value, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const pathInside = path => typeof path === 'string' && !/[\\\0]/.test(path)
  && path.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');

function packageFiles(files, item, fingerprint) {
  if (files === undefined || files === fingerprint) return { package_files: [item] };
  if (!object(files)) throw new Error('The tool names a different archive or an unsupported file declaration.');
  const current = files.package_files;
  if (current !== undefined && current !== null && !object(current) && !Array.isArray(current)) {
    throw new Error('The saved tool has an invalid package_files declaration.');
  }
  const packages = Array.isArray(current) ? current : current ? [current] : [];
  return { ...files, package_files: [...packages, item] };
}

function withSavedFiles(invoke, item, fingerprint) {
  const mounted = { ...invoke, workdir: invoke.workdir ?? item.at, files: packageFiles(invoke.files, item, fingerprint) };
  if (object(invoke.by_input?.variants)) {
    const variants = Object.fromEntries(Object.entries(invoke.by_input.variants).map(([name, variant]) => {
      if (!object(variant) || (own(variant, 'kind') && variant.kind !== 'container') || !own(variant, 'files') || variant.files === null) {
        return [name, variant];
      }
      if (object(variant.files) && !own(variant.files, 'package_files')) return [name, variant];
      return [name, { ...variant, files: packageFiles(variant.files, item, fingerprint) }];
    }));
    mounted.by_input = { ...invoke.by_input, variants };
  }
  return mounted;
}

function savedFiles(descriptor, bytes) {
  if (!bytes.length) return { files: [], workdir: null };
  if (descriptor.invoke?.kind !== 'container') throw new Error('Only a saved container can add archive files to a tool folder.');
  const workdir = descriptor.invoke.workdir ?? '/work';
  if (typeof workdir !== 'string' || (workdir !== '/' && (!workdir.startsWith('/') || !pathInside(workdir.slice(1))))) {
    throw new Error('The saved container needs an absolute working folder.');
  }
  const prefix = workdir.slice(1) + (workdir === '/' ? '' : '/');
  const files = untarGz(bytes, { withBytes: true, withMode: true, regularFilesOnly: true, maxBytes: MAX_SAVED_BYTES }).map(file => {
    const name = file.name.startsWith(prefix) ? file.name.slice(prefix.length) : '';
    if (!pathInside(name) || name.split('/')[0].toLowerCase() === CARD || !Number.isSafeInteger(file.mode)) {
      throw new Error('The saved archive contains a file outside its working folder, an invalid mode, or a reserved name.');
    }
    return { ...file, name };
  });
  if (!files.length) throw new Error('There are no files in the saved archive.');
  return { files, workdir };
}

/** Copy a saved tool's current card and pinned archive into an owner-selected folder. The owner keeps that place separately. */
export async function exportSavedTool({ tool_id, fingerprint, tools_folder }, client) {
  const match = typeof tool_id === 'string' && /^tool:([a-z0-9][a-z0-9-]*)$/.exec(tool_id);
  if (!match || typeof fingerprint !== 'string' || !/^1f:[0-9a-f]{64}$/.test(fingerprint)
    || typeof tools_folder !== 'string' || !tools_folder) {
    throw new Error('Give the saved tool ID, its full fingerprint, and an existing folder of tools.');
  }
  const { rows: [row] } = await client.query(
    'SELECT id, descriptor, fingerprint, files FROM ' + SAVED_TABLE + " AS saved WHERE id = $1 AND to_jsonb(saved)->>'status' IS DISTINCT FROM 'deleted'",
    [tool_id],
  );
  if (!row || row.fingerprint !== fingerprint || fingerprintOf(row.files) !== fingerprint) {
    throw new Error('The saved tool with that exact fingerprint is not available.');
  }
  const { descriptor } = row;
  if (!object(descriptor) || descriptor.id !== tool_id || descriptorProblems(descriptor).length) {
    throw new Error('The saved row does not contain a valid card for that tool.');
  }
  const { files, workdir } = savedFiles(descriptor, row.files);
  const packageName = match[1];
  const card = { ...descriptor, kind: 'ai-tool-descriptor' };
  if (workdir !== null) {
    card.invoke = withSavedFiles(card.invoke, { package: packageName, paths: files.map(file => file.name), at: workdir }, fingerprint);
  }
  const cardBytes = Buffer.from(JSON.stringify({ kind: 'tool-cards', records: [{ payload: card }] }, null, 2) + '\n');
  const filesIdentity = manifestIdentity([[CARD, cardBytes], ...files.map(file => [file.name, file.bytes])]);
  const folder = join(realpathSync(tools_folder), packageName);
  mkdirSync(folder, { mode: 0o700 });
  try {
    for (const file of files) {
      const target = join(folder, file.name);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.bytes, { flag: 'wx', mode: (file.mode & 0o111) ? 0o755 : 0o644 });
    }
    const temporaryCard = join(folder, '.card-' + randomUUID());
    writeFileSync(temporaryCard, cardBytes, { flag: 'wx' });
    renameSync(temporaryCard, join(folder, CARD));
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  }
  return { tool_id, fingerprint, files_blake3: filesIdentity, folder };
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const requirePostgres = createRequire(new URL('../../run-sql-in-my-database/package.json', import.meta.url));
  runInDatabase(exportSavedTool, () => ({ default: requirePostgres('pg') })).then(answer => console.log(JSON.stringify(answer))).catch(error => {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  });
}
