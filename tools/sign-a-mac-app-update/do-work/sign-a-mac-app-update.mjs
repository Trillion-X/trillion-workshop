#!/usr/bin/env node
import { realpathSync } from 'node:fs';
// tools/sign-a-mac-app-update/do-work/sign-a-mac-app-update.mjs
//
// Purpose
//   Signs the Mac app's update record text with the release key the person's vault holds under `mac-app-update-signing-key`,
//   through the engine's one signing operation `secrets:sign` on @secrets (src/secrets.rs). The key never leaves the
//   vault: the engine answers only the signature. The credential is this run's own capability, handed on fd 3 by the Rust run
//   (invoke.records.rights names that one key and that one operation); the engine refuses the call from anyone without a run.
//   The call goes through the shared records door (tools/records-door/read-data/records-door.mjs `secrets`), which reads the
//   engine's descriptor as the engine writes it (url and capability; each right names its own address).
//
// Non-Negotiable Invariants
//   1. The key name is the one the row's right names. A run never signs under any other name.
//   2. The payload is the UTF-8 text the release signs (the record's signed lines), at most 64 KiB, as the engine states.
//   3. The answer is { name, signature_base64 }: an Ed25519 signature over the payload bytes, base64 as App/AppUpdate.swift
//      reads it. The engine's hex signature is converted, never changed.
//   4. The capability is never printed, logged, put in an error or returned. Errors name the engine's fixed words only.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { fileURLToPath } from 'node:url';
import { openRecordsDoor, RecordsDoorError } from '../../records-door/read-data/records-door.mjs';

export const KEY_NAME = 'mac-app-update-signing-key';
export const OPERATION = 'secrets:sign';
const MOST_PAYLOAD_BYTES = 64 * 1024;

export class SignError extends Error {
  constructor(message, status = 1) {
    super(message);
    this.status = status;
  }
}

/** Signs `payload` under the held key through `door` (openRecordsDoor's). Answers { name, signature_base64 }. */
export async function signRecordText({ payload, door }) {
  if (typeof payload !== 'string' || payload === '') throw new SignError('Give the text to sign: the record\'s signed lines, joined by newlines.', 2);
  if (Buffer.byteLength(payload, 'utf8') > MOST_PAYLOAD_BYTES) throw new SignError('The text to sign is larger than the engine takes (64 KiB).', 2);
  let answer;
  try {
    answer = await door.secrets(OPERATION, { name: KEY_NAME, payload });
  } catch (error) {
    if (error instanceof RecordsDoorError) throw new SignError(`The vault refused to sign: ${error.code}.`, 3);
    throw error;
  }
  const hex = answer?.signature;
  if (typeof hex !== 'string' || !/^[0-9a-f]{128}$/.test(hex)) throw new SignError('The vault answered no Ed25519 signature.', 3);
  return { name: KEY_NAME, signature_base64: Buffer.from(hex, 'hex').toString('base64') };
}

async function main() {
  const payload = await new Promise((done, failed) => {
    const chunks = [];
    process.stdin.on('data', chunk => chunks.push(chunk));
    process.stdin.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', failed);
  });
  const answer = await signRecordText({ payload, door: openRecordsDoor() });
  process.stdout.write(`${JSON.stringify(answer)}\n`);
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  main().catch(error => {
    process.stderr.write(`${error instanceof SignError ? error.message : 'The signing run failed.'}\n`);
    process.exitCode = error.status ?? 1;
  });
}
