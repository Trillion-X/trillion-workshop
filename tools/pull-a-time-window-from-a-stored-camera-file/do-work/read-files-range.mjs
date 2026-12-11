// Read exact immutable ranges using the existing run-scoped raw Files transport.
// No account login, credential lookup, share URL, or legacy reader fallback.
import { capabilityReader } from '../../live-namespace/do-work/files-stream.mjs';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const PIECE_BYTES = 32 * 1024 * 1024; // Files' maximum raw span
export function routeOf(descriptor) {
  const url = new URL(descriptor?.url);
  if (url.protocol !== 'http:' || !['127.0.0.1','[::1]','localhost'].includes(url.hostname)
      || url.username || url.password || descriptor.files_resource !== 'tool:your-files'
      || typeof descriptor.capability !== 'string' || !descriptor.capability)
    throw new Error('A run-scoped Files door is required');
  return {url: url.href, capability: descriptor.capability, files_resource: descriptor.files_resource,
    tools_resource: descriptor.tools_resource ?? '@tools'};
}
// The parent camera reader charges each logical range once before launching
// this bridge. Never let the shared transport silently request another span:
// a retry would require an additional reservation against that parent budget.
const noRetry = () => { throw Object.assign(new Error('Camera range retry needs a new byte reservation'), { permanent: true }); };
export async function readExactRange(route, {identity, source_name, offset, length}, makeReader = capabilityReader) {
  if (!/^(1f|12):[a-f0-9]{64}$/.test(identity ?? '') ||
      !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) ||
      length <= 0 || !Number.isSafeInteger(offset + length))
    throw new Error('Invalid immutable Files range');
  const scoped = source_name !== undefined && source_name !== null;
  const read = makeReader(route, scoped ? {sourceName: source_name, pinnedIdentity: identity} : {});
  const pieces = [];
  let total;
  for (let cursor = offset; cursor < offset + length;) {
    const size = Math.min(PIECE_BYTES, offset + length - cursor);
    const reply = await read(identity, cursor, size, 110, undefined, {reserveRetry: noRetry});
    if (!Number.isSafeInteger(reply?.total) || reply.total < offset + length ||
        (total !== undefined && total !== reply.total) || !Buffer.isBuffer(reply.bytes) || reply.bytes.length !== size)
      throw new Error('Files did not return the exact requested range');
    total = reply.total;
    pieces.push(reply.bytes);
    cursor += size;
  }
  return Buffer.concat(pieces, length);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const {descriptor, ...range} = JSON.parse(readFileSync(0, 'utf8'));
    process.stdout.write(await readExactRange(routeOf(descriptor), range));
  } catch {
    // Never print a bearer, response body, or private bytes on failure.
    process.stderr.write('Canonical Files range refused or unverified\n');
    process.exitCode = 1;
  }
}
