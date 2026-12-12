import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';

const STANDARD_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function hashContent(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['text', 'base64'].includes(key)) ||
      Object.hasOwn(input, 'text') === Object.hasOwn(input, 'base64')) {
    throw new Error('Give exactly one of text or base64.');
  }
  let bytes;
  if (Object.hasOwn(input, 'text')) {
    if (typeof input.text !== 'string') throw new Error('text must be a string.');
    bytes = new TextEncoder().encode(input.text);
  } else {
    if (typeof input.base64 !== 'string' || !STANDARD_BASE64.test(input.base64)) {
      throw new Error('base64 must be standard base64 text with its padding.');
    }
    bytes = Buffer.from(input.base64, 'base64');
    // Leftover bits in the last character would decode to bytes that encode differently: one byte string, one text.
    if (bytes.toString('base64') !== input.base64) throw new Error('base64 must be standard base64 text with its padding.');
  }
  const identity = makeHashCodeHexFromBytes(bytes);
  return { blake3: identity.slice(3), identity, bytes: bytes.byteLength };
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  try {
    const request = JSON.parse(await text(process.stdin));
    // The native invoker forwards its computer transport envelope in stdin.
    // It is metadata, never input: drop it and keep every other key strict.
    const input = request && typeof request === 'object' && !Array.isArray(request)
      ? Object.fromEntries(Object.entries(request).filter(([key]) => key !== 'computer'))
      : request;
    console.log(JSON.stringify({ result: hashContent(input) }));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 2;
  }
}
