// Native read-only admission for a reviewed correction. This file never calls apply.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { admittedSource, checkedRequest, nativeAsk, requestInSource, runCorrection } from '../do-work/correct-a-stored-step-on-this-computer.mjs';
import { inspectClaimClockAfterRecipeLock } from './native-correction-lock-clock.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const [commit, output, ...extra] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(commit ?? '') || !isAbsolute(output ?? '') || extra.length) throw new Error('The exact commit and an absolute proof output file are required.');
const requestPath = 'tools/workflows/checks/requests/pikzels-workspace-operations-20261212.request.json';
const request = checkedRequest(JSON.parse(readFileSync(requestInSource(root, requestPath, commit), 'utf8')));
const source = admittedSource(root, requestPath, request.correction_name, commit);
const ask = nativeAsk();
const current = await runCorrection('inspect', request, { source, ask });
assert.equal(current.read_only, true);
assert.equal(current.mutation_attempted, false);
let staleClaimRefused = false;
try { await runCorrection('inspect', { ...request, claim_key: request.claim_key + '-stale' }, { source, ask }); }
catch (error) { staleClaimRefused = error.code === 'current_claim_refused'; }
assert.equal(staleClaimRefused, true, 'The actual database must refuse a stale expected claim before any owner statement.');
let clockAfterLock = null, clockFailure = null;
try { clockAfterLock = await inspectClaimClockAfterRecipeLock(request, current.recipe); }
catch (error) { clockFailure = String(error.message).slice(0, 4000); }
const after = await runCorrection('inspect', request, { source, ask });
assert.equal(after.before_definition_sha256, current.before_definition_sha256);
assert.equal(after.before_input_schema_sha256, current.before_input_schema_sha256);
assert.equal(after.before_source_sha256, current.before_source_sha256);
// WORKSHOP_SOURCE is supplied by the native tool owner, never by this request.
// Report a missing source explicitly; metadata alone is not an installed byte match.
let installed = { available: false, why: 'The native owner did not supply an absolute WORKSHOP_SOURCE.' };
const installedRoot = process.env.WORKSHOP_SOURCE;
if (installedRoot && isAbsolute(installedRoot)) {
  const files = ['tools/models-on-this-computer/read-data/models-on-this-computer.mjs', 'tools/models-on-this-computer/read-data/models-on-this-computer.json'];
  installed = { available: true, root: installedRoot, files: files.map(path => {
    try {
      const bytes = readFileSync(join(installedRoot, path));
      return { path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), git_blob: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') };
    } catch { return { path, available: false, why: 'The declared installed file could not be read.' }; }
  }) };
}
const proof = { protocol: 'native-correction-inspection-proof/1', ok: clockFailure === null, read_only: true, current, stale_claim_refused: staleClaimRefused,
  claim_clock_after_recipe_lock: clockAfterLock, unchanged_after_refusal_and_concurrency_proof: true,
  concurrency_proof_error: clockFailure,
  installed_source_observation: installed, scope: 'Native inspection only. No canonical value changes, correction apply, generation, task move, remote coding agent, deployment or workflow continuation. The concurrency proof briefly locks existing rows and uses a synthetic short heartbeat only inside a SELECT.' };
writeFileSync(output, JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' });
process.stdout.write(JSON.stringify(proof) + '\n');
if (clockFailure !== null) process.exitCode = 1;
