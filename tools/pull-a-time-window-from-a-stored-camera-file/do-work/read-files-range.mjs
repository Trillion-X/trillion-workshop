// Read exact immutable ranges using the existing run-scoped Files transport.
// No account login, credential lookup, share URL, or legacy reader fallback.
import { callFiles } from '../../records-door/read-data/raw-pieces.mjs';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const PIECE_BYTES = 32768; // base64 fits the bounded JSON reply
export function routeOf(descriptor) {
  const url = new URL(descriptor?.url);
  if (url.protocol !== 'http:' || !['127.0.0.1','[::1]','localhost'].includes(url.hostname)
      || url.username || url.password || descriptor.files_resource !== 'tool:your-files'
      || typeof descriptor.capability !== 'string' || !descriptor.capability)
    throw new Error('A run-scoped Files door is required');
  return {url: url.href, capability: descriptor.capability, filesTool: descriptor.files_resource,
    toolsAddress: descriptor.tools_resource ?? '@tools'};
}
// A folder-scoped Files right can read a name under that folder, not a bare
// identity. The name is only a locator: every response must still prove the
// original pinned identity, so a renamed/replaced file is never accepted.
function locatorOf(identity, source_name) {
  if (source_name === undefined || source_name === null) return identity;
  if (typeof source_name !== 'string' || !source_name.startsWith('/') ||
      /[\\\x00-\x1f\x7f]/.test(source_name) ||
      source_name.slice(1).split('/').some(part => !part || part === '.' || part === '..'))
    throw new Error('Invalid scoped Files name');
  return source_name;
}
export async function readExactRange(route, {identity, source_name, offset, length}, call = callFiles) {
  if (!/^(1f|12):[a-f0-9]{64}$/.test(identity ?? '') ||
      !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) ||
      length <= 0 || !Number.isSafeInteger(offset + length))
    throw new Error('Invalid immutable Files range');
  const locator = locatorOf(identity, source_name);
  const pieces = [];
  let total;
  for (let cursor = offset; cursor < offset + length;) {
    const size = Math.min(PIECE_BYTES, offset + length - cursor);
    const reply = await call(route, 'read_file_span',
      {name_or_identity: locator, offset: cursor, length: size}, randomUUID());
    if (reply?.identity !== identity || reply.offset !== cursor ||
        reply.bytes_returned !== size || reply.encoding !== 'base64' ||
        !Number.isSafeInteger(reply.byte_length) || reply.byte_length < offset + length ||
        (total !== undefined && reply.byte_length !== total) || typeof reply.content !== 'string')
      throw new Error('Files did not return the exact requested range');
    total = reply.byte_length;
    const bytes = Buffer.from(reply.content, 'base64');
    if (bytes.length !== size || bytes.toString('base64') !== reply.content)
      throw new Error('Invalid range bytes');
    pieces.push(bytes);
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
