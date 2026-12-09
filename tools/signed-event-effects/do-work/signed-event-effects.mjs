// Transport only. The Rust program gives the bytes to sign, signs, admits and
// verifies; this spawns it without a shell and carries one bounded JSON request.
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';

const refusal = message => Object.assign(new Error(message), { code: 'signed_event_effects_not_configured' });
// The bounds of the transport this one sits beside (do-work/native-commerce-client.mjs):
// request 1 MiB (also the program's own bound, signed_commerce.rs:27), answer 8 MiB,
// diagnostics 64 KiB, timeout 30 s by default and at most 120 s.
const MAX_REQUEST = 1024 * 1024;
const MAX_ANSWER = 8 * 1024 * 1024;
const MAX_DIAGNOSTICS = 64 * 1024;

/** Binds the built program and, for op sign, exactly one seed source the caller already holds.
 *  No request can name a program or a seed source; the binding adds it to sign requests. */
export function bindSignedEventEffectsProgram({ program, signingSeedFile, signingSeedEnvName, timeoutMs = 30_000 }) {
  if (!isAbsolute(program ?? '') || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000
    || (signingSeedFile && signingSeedEnvName)
    || (signingSeedFile && !isAbsolute(signingSeedFile))
    || (signingSeedEnvName && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(signingSeedEnvName))) {
    throw refusal('Bind the built program and at most one seed source: an absolute seed file or one environment field name.');
  }
  const seed = signingSeedFile ? { seed_file: signingSeedFile }
    : signingSeedEnvName ? { seed_env_name: signingSeedEnvName } : null;
  return Object.freeze({
    async run(request) {
      if (request === null || typeof request !== 'object' || Array.isArray(request)
        || 'seed_file' in request || 'seed_env_name' in request) {
        throw refusal('A request is one object and never names a seed source; the binding holds it.');
      }
      if (request.op === 'sign' && !seed) throw refusal('This binding holds no seed source, so it cannot sign.');
      const sent = request.op === 'sign' ? { ...request, ...seed } : request;
      const bytes = Buffer.from(JSON.stringify(sent, (_key, value) => typeof value === 'bigint' ? String(value) : value));
      if (bytes.length > MAX_REQUEST) throw new Error('The signed-event-effects request exceeds its bounded input size.');
      return new Promise((resolve, reject) => {
        const child = spawn(program, [], { stdio: ['pipe', 'pipe', 'pipe'], timeout: timeoutMs });
        let output = Buffer.alloc(0);
        let diagnostics = 0;
        let settled = false;
        const fail = error => { if (!settled) { settled = true; reject(error); } };
        child.on('error', fail);
        child.stdin.on('error', error => { if (error.code !== 'EPIPE') fail(error); });
        child.stdout.on('data', chunk => {
          if (output.length + chunk.length > MAX_ANSWER) {
            child.kill(); fail(new Error('The signed-event-effects answer exceeded its bounded size.')); return;
          }
          output = Buffer.concat([output, chunk]);
        });
        // Diagnostics are counted, never echoed: they may quote a request.
        child.stderr.on('data', chunk => { diagnostics += chunk.length; if (diagnostics > MAX_DIAGNOSTICS) child.kill(); });
        child.on('close', (status, signal) => {
          if (settled) return;
          let answer;
          try { answer = JSON.parse(output.toString('utf8')); }
          catch { fail(new Error(`The signed-event-effects program gave no answer (${signal ?? status}).`)); return; }
          if (status !== 0 || answer?.ok !== true) {
            const error = new Error(answer?.error?.message ?? 'The signed-event-effects program refused this request.');
            error.code = answer?.error?.code ?? 'signed_event_effects_refused';
            fail(error); return;
          }
          settled = true;
          resolve(answer.result);
        });
        child.stdin.end(bytes);
      });
    },
  });
}
