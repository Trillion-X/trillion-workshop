import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifestIdentity } from '../../content-identity/read-data/manifest.mjs';
import { untarGz } from '../../keep-and-wake-ai-sessions-on-this-computer/src/tar-gz.mjs';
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

function exportName({ tool_id, fingerprint, tools_folder }) {
  const match = typeof tool_id === 'string' && /^tool:([a-z0-9][a-z0-9-]*)$/.exec(tool_id);
  if (!match || typeof fingerprint !== 'string' || !/^1f:[0-9a-f]{64}$/.test(fingerprint)
    || typeof tools_folder !== 'string' || !tools_folder) {
    throw new Error('Give the saved tool ID, its full fingerprint, and an existing folder of tools.');
  }
  return match[1];
}

/** Copy a saved tool's current card and pinned archive into an owner-selected folder. */
export async function exportSavedTool(input, client) {
  exportName(input);
  const { rows: [row] } = await client.query(
    'SELECT id, descriptor, fingerprint, files FROM ' + SAVED_TABLE + " AS saved WHERE id = $1 AND to_jsonb(saved)->>'status' IS DISTINCT FROM 'deleted'",
    [input.tool_id],
  );
  return exportSavedToolRow(input, row);
}

/** Same exporter for a verified snapshot handed over by the saved-row reader on another computer.
 * No database credentials, no publication to the marketplace, and no registration or sealing of a place.
 * The destination is the explicitly granted folder, not a path supplied in the snapshot.
 */
export function exportSavedToolSnapshot({ tool_id, fingerprint, descriptor, bytes_base64, status }, tools_folder) {
  const input = { tool_id, fingerprint, tools_folder };
  exportName(input);
  if (status === 'deleted' || typeof bytes_base64 !== 'string'
    || bytes_base64.length > Math.ceil(MAX_SAVED_BYTES / 3) * 4
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(bytes_base64)) {
    throw new Error('Give a non-deleted saved-tool snapshot with its bounded base64 archive.');
  }
  const files = Buffer.from(bytes_base64, 'base64');
  if (files.toString('base64') !== bytes_base64 || files.length > MAX_SAVED_BYTES) {
    throw new Error('The archive must be canonical base64 within the saved-tool size limit.');
  }
  return exportSavedToolRow(input, { id: tool_id, descriptor, fingerprint, files, status });
}

export function exportSavedToolRow({ tool_id, fingerprint, tools_folder }, row) {
  const packageName = exportName({ tool_id, fingerprint, tools_folder });
  if (!row || row.id !== tool_id || row.status === 'deleted' || row.fingerprint !== fingerprint
    || !ArrayBuffer.isView(row.files) || row.files.byteLength > MAX_SAVED_BYTES
    || fingerprintOf(row.files) !== fingerprint) {
    throw new Error('The saved tool with that exact fingerprint is not available.');
  }
  const { descriptor } = row;
  if (!object(descriptor) || descriptor.id !== tool_id || descriptorProblems(descriptor).length) {
    throw new Error('The saved row does not contain a valid card for that tool.');
  }
  const { files, workdir } = savedFiles(descriptor, row.files);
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
  try {
    if (process.argv[2] === '--from-snapshot') {
      const input = JSON.parse(readFileSync(0, 'utf8'));
      console.log(JSON.stringify({ result: exportSavedToolSnapshot(input, process.argv[3]) }));
    } else {
      const { runInDatabase } = await import('./publish-tool-in-database.mjs');
      const requirePostgres = createRequire(new URL('../../run-sql-in-my-database/package.json', import.meta.url));
      console.log(JSON.stringify(await runInDatabase(exportSavedTool, () => ({ default: requirePostgres('pg') }))));
    }
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
}
