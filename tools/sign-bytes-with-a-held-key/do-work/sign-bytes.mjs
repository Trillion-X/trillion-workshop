#!/usr/bin/env node
// tools/sign-bytes-with-a-held-key/do-work/sign-bytes.mjs
//
// Purpose
//   Signs the exact bytes it is given (lowercase hex) with the Ed25519 key the person's vault holds under a name, through the
//   engine's one signing operation `secrets:sign` on @secrets with `payload_hex` (trillion-x tools/managed-runtime
//   src/secrets.rs `held_sign_input`). For a signature over bytes that are not text: a canonical binary encoding such as the
//   CBOR a signed-event-effects program's `bytes-to-sign` answers.
//
// Non-Negotiable Invariants
//   1. The key stays in the vault: the engine answers only the signature. The name is the one the listed row's right names
//      (invoke.records.from_listed_row); the engine refuses any other name, so a run never signs under a key its row does
//      not grant.
//   2. The bytes signed are exactly the decoded hex: lowercase, an even number of digits, at most 64 KiB of bytes, as the
//      engine takes them. Anything else is refused before any call.
//   3. The answer is { name, signature_hex }: 128 lowercase hex digits, the engine's signature unchanged.
//   4. The run's capability is never printed, logged, put in an error or returned.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openRecordsDoor, RecordsDoorError } from '../../records-door/read-data/records-door.mjs';

export const OPERATION = 'secrets:sign';
const MOST_BYTES = 64 * 1024;
const NAME = /^[a-z0-9][a-z0-9._-]*$/;
const HEX = /^(?:[0-9a-f]{2})+$/;
const SIGNATURE = /^[0-9a-f]{128}$/;

export class SignError extends Error {
  constructor(message, status = 1) {
    super(message);
    this.status = status;
  }
}

/** The name and the hex of one request, or a SignError naming what is wrong. */
export function requestOf(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new SignError('Give {name, bytes_hex}.', 2);
  const extra = Object.keys(input).filter(key => key !== 'name' && key !== 'bytes_hex' && key !== 'row');
  if (extra.length) throw new SignError(`Give only name and bytes_hex; not ${extra.join(', ')}.`, 2);
  const { name, bytes_hex: hex } = input;
  if (typeof name !== 'string' || !NAME.test(name)) throw new SignError('Give the held key\'s name.', 2);
  if (typeof hex !== 'string' || !HEX.test(hex)) throw new SignError('Give bytes_hex: the bytes to sign as lowercase hex, an even number of digits.', 2);
  if (hex.length / 2 > MOST_BYTES) throw new SignError('The bytes to sign are more than the engine takes (64 KiB).', 2);
  return { name, hex };
}

/** Signs the request's bytes under its held key through `door` (openRecordsDoor's). Answers { name, signature_hex }. */
export async function signBytes(input, door) {
  const { name, hex } = requestOf(input);
  let answer;
  try {
    answer = await door.secrets(OPERATION, { name, payload_hex: hex });
  } catch (error) {
    if (error instanceof RecordsDoorError) throw new SignError(`The vault did not sign: ${error.code}.`, 3);
    throw error;
  }
  const signature = answer?.signature;
  if (typeof signature !== 'string' || !SIGNATURE.test(signature)) throw new SignError('The vault answered no Ed25519 signature.', 3);
  return { name, signature_hex: signature };
}

async function main() {
  const text = await new Promise((done, failed) => {
    const chunks = [];
    process.stdin.on('data', chunk => chunks.push(chunk));
    process.stdin.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', failed);
  });
  let input;
  try {
    input = JSON.parse(text);
  } catch {
    throw new SignError('Give {name, bytes_hex} as JSON on stdin.', 2);
  }
  process.stdout.write(`${JSON.stringify(await signBytes(input, openRecordsDoor()))}\n`);
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  main().catch(error => {
    process.stderr.write(`${error instanceof SignError ? error.message : 'The signing run failed.'}\n`);
    process.exitCode = error.status ?? 1;
  });
}
