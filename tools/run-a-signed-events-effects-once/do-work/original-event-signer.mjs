// Invoke the already-existing Rust admit-signed-event-effects program from a
// checked copied-product receipt. Never reimplement canonical CBOR or signing.
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { authorityOrigin, requireRustAdmission, SignedEventAuthorityError } from './signed-event-authority.mjs';

const VALUE_SOURCE = 'signed-event-effects.value-source';
const HASH = /^1f:[0-9a-f]{64}$/;

function reject(code, message) { throw new SignedEventAuthorityError(code, message); }

function checkResolvedPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || typeof payload.event_id !== 'string' || !payload.event_id.trim()
    || typeof payload.namespace !== 'string' || !payload.namespace.trim()
    || typeof payload.idempotency_key !== 'string' || !payload.idempotency_key.trim()
    || !Array.isArray(payload.facts) || !payload.facts.length || !Array.isArray(payload.supersedes)) {
    reject('invalid_payload', 'A complete, already-authored generic event payload is required.');
  }
  const visit = value => {
    if (!value || typeof value !== 'object') return;
    // The original CLI also supports trusted file-value templates. This web
    // bridge accepts already-resolved payloads, never caller-selected file reads.
    if (value.$kind === VALUE_SOURCE) reject('unresolved_payload', 'Resolve event value sources through their owner before signing.');
    for (const item of Object.values(value)) visit(item);
  };
  visit(payload);
}

async function identify(bytes) {
  const { makeHashCodeHexFromBytes } = await import('../../content-identity/read-data/identity.mjs');
  return makeHashCodeHexFromBytes(bytes);
}

function runProgram(program, args, { timeoutMs, seedFd } = {}) {
  return new Promise((resolve, rejectRun) => {
    const stdio = ['ignore', 'pipe', 'pipe'];
    if (seedFd !== undefined) {
      while (stdio.length <= seedFd) stdio.push('ignore');
      stdio[seedFd] = seedFd;
    }
    // Existing HTTPS_PROXY/HTTP_PROXY settings remain in the inherited process
    // environment. No key bytes enter argv, environment, stdout, or this module.
    const child = spawn(program, args, { shell: false, stdio, env: process.env });
    let output = '';
    let failure;
    let killTimer;
    const stop = () => {
      child.kill('SIGTERM');
      killTimer ??= setTimeout(() => child.kill('SIGKILL'), 1000);
      killTimer.unref();
    };
    const timer = setTimeout(() => {
      failure = new SignedEventAuthorityError('signer_timeout', 'The original signer exceeded its deadline.');
      stop();
    }, timeoutMs);
    child.stdout.on('data', data => {
      output += data.toString('utf8');
      if (Buffer.byteLength(output) > 2 * 1024 * 1024) {
        failure = new SignedEventAuthorityError('signer_output_limit', 'The original signer answer exceeded its output bound.');
        stop();
      }
    });
    child.stderr.resume();
    child.on('error', error => { clearTimeout(timer); clearTimeout(killTimer); rejectRun(error); });
    child.on('close', code => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (failure) return rejectRun(failure);
      if (code !== 0) return rejectRun(new SignedEventAuthorityError('signer_failed', `The original signer exited with status ${code}.`));
      resolve(output);
    });
  });
}

// Configuration is supplied by the trusted composition root, never by checkout
// request fields. binaryIdentity comes from the original copied-file receipt.
export function createOriginalEventSigner({ program, binaryIdentity, signingSeedFile, signerId, authorityUrl,
  namespaces, seedFd, timeoutMs = 30000 }, { run = runProgram, identity = identify } = {}) {
  const origin = authorityOrigin(authorityUrl);
  if (!isAbsolute(program ?? '') || basename(program) !== 'admit-signed-event-effects' || !HASH.test(binaryIdentity ?? '')) {
    reject('signer_configuration', 'The original copied signer binary and its checked content identity are required.');
  }
  if (!isAbsolute(signingSeedFile ?? '') || typeof signerId !== 'string' || !signerId.trim()
    || !Array.isArray(namespaces) || !namespaces.length || namespaces.some(name => typeof name !== 'string' || !name.trim())
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) {
    reject('signer_configuration', 'The existing signer binding, allowed namespaces, and bounded timeout are required.');
  }
  if (seedFd !== undefined && (!Number.isInteger(seedFd) || seedFd < 3 || seedFd > 32
    || ![`/dev/fd/${seedFd}`, `/proc/self/fd/${seedFd}`].includes(signingSeedFile))) {
    reject('signer_configuration', 'An inherited signing descriptor must match its configured file path.');
  }
  return Object.freeze({
    async admit(payload) {
      checkResolvedPayload(payload);
      if (!namespaces.includes(payload.namespace)) reject('namespace_not_bound', 'This namespace is not in the configured signer binding.');
      const bytes = await readFile(program);
      if (await identity(bytes) !== binaryIdentity) reject('signer_identity_changed', 'The signer no longer matches its checked copied-product receipt.');
      const folder = await mkdtemp(join(tmpdir(), 'signed-event-admission-'));
      const payloadFile = join(folder, 'payload.json');
      try {
        await writeFile(payloadFile, JSON.stringify(payload), { mode: 0o600 });
        const stdout = await run(program, [
          '--payload', payloadFile,
          '--signing-seed-hex-file', signingSeedFile,
          '--signer-id', signerId,
          '--authority-url', origin,
          '--timeout-ms', String(timeoutMs),
        ], { timeoutMs: timeoutMs + 2000, seedFd });
        let answer;
        try { answer = JSON.parse(stdout); } catch { reject('invalid_signer_reply', 'The original signer did not return a JSON answer.'); }
        return requireRustAdmission(answer, [payload.event_id]);
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },
  });
}
