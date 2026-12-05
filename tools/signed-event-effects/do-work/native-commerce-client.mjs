// Transport only. The pinned Rust program creates/signs facts, authenticates
// authority receipts, and folds admitted effects into access. No JS authority.
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';

const nonempty = value => typeof value === 'string' && value.trim() === value && value.length > 0;
const refusal = message => Object.assign(new Error(message), { code: 'signed_authority_not_configured' });

export function bindNativeCommerceProcess({ program, authorityUrl, signerId, namespace,
  signingSeedFile, signingSeedEnvName, timeoutMs = 30_000 }) {
  if (!isAbsolute(program ?? '') || !nonempty(authorityUrl) || !nonempty(signerId) || !nonempty(namespace)
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000
    || (!!signingSeedFile === !!signingSeedEnvName)
    || (signingSeedFile && !isAbsolute(signingSeedFile))
    || (signingSeedEnvName && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(signingSeedEnvName))) {
    throw refusal('Bind the pinned native program, original authority, namespace and exactly one existing credential source.');
  }
  const args = ['--authority-url', authorityUrl, '--signer-id', signerId, '--namespace', namespace,
    '--timeout-ms', String(timeoutMs), ...(signingSeedFile ? ['--signing-seed-hex-file', signingSeedFile]
      : ['--signing-seed-env-name', signingSeedEnvName])];
  return Object.freeze({
    async run(request) {
      // Existing quote amounts are bigint. JSON string cents preserve them
      // exactly; the native contract validates all numeric semantics.
      const bytes = Buffer.from(JSON.stringify(request, (_key, value) => typeof value === 'bigint' ? String(value) : value));
      if (bytes.length > 1024 * 1024) throw new Error('The private commerce request exceeds its bounded input size.');
      return new Promise((resolve, reject) => {
        // No shell; no request value becomes a flag, program path or environment
        // field. Preserve inherited trust, network and key-injector controls.
        const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'], timeout: timeoutMs * 3 });
        let output = Buffer.alloc(0);
        let diagnostics = 0;
        let settled = false;
        const fail = error => { if (!settled) { settled = true; reject(error); } };
        child.on('error', fail);
        child.stdin.on('error', error => { if (error.code !== 'EPIPE') fail(error); });
        child.stdout.on('data', chunk => {
          if (output.length + chunk.length > 8 * 1024 * 1024) {
            child.kill(); fail(new Error('The native commerce answer exceeded its bounded size.')); return;
          }
          output = Buffer.concat([output, chunk]);
        });
        // A failed CLI/library may write diagnostics. Do not echo a raw process
        // stream or a request body to a public checkout response.
        child.stderr.on('data', chunk => { diagnostics += chunk.length; if (diagnostics > 64 * 1024) child.kill(); });
        child.on('close', (status, signal) => {
          if (settled) return;
          let answer;
          try { answer = JSON.parse(output.toString('utf8')); }
          catch { fail(new Error(`The native commerce program did not return a receipt (${signal ?? status}).`)); return; }
          if (status !== 0 || answer?.ok !== true) {
            const error = new Error(answer?.error?.message ?? 'The original signed authority refused this operation.');
            error.code = answer?.error?.code ?? 'signed_commerce_refused';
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
