// Bounded transport diagnosis and read-only PostgreSQL proof, separate from any correction apply or full test suite.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { admittedSource, checkedRequest, CLAIM_GUARD, nativeAsk, requestInSource, runCorrection } from '../do-work/correct-a-stored-step-on-this-computer.mjs';
import { sqlReader } from '../../run-sql-in-my-database/do-work/sql-reader.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const [commit, output, ...extra] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(commit ?? '') || !isAbsolute(output ?? '') || extra.length) throw new Error('Exact source commit and absolute proof output are required.');
const requestPath = 'tools/workflows/checks/requests/pikzels-workspace-operations-20261212.request.json';
const request = checkedRequest(JSON.parse(readFileSync(requestInSource(root, requestPath, commit), 'utf8')));
const source = admittedSource(root, requestPath, request.correction_name, commit);
const helpers = ['tools/run-sql-in-my-database/do-work/sql_here.py', 'tools/workflows/test/native-sql-direct-clock.py', 'tools/workflows/test/native-correction-direct-clock.mjs'];
const git = args => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
git(['ls-files', '--error-unmatch', '--', ...helpers]);
assert.equal(git(['status', '--porcelain', '--untracked-files=all', '--', ...helpers]), '');
source.files.push(...helpers.map(path => ({ path, git_blob: git(['rev-parse', `${commit}:${path}`]) })));
const ask = nativeAsk();
const before = await runCorrection('inspect', request, { source, ask });
let staleClaimRefused = false;
try { await runCorrection('inspect', { ...request, claim_key: request.claim_key + '-stale' }, { source, ask }); }
catch (error) { staleClaimRefused = error.code === 'current_claim_refused'; }
assert.equal(staleClaimRefused, true, 'The actual database must refuse a stale expected claim before any owner statement.');
const reader = sqlReader();
const scriptAt = reader?.findIndex(word => /(?:^|\/)sql_here\.py$/.test(word)) ?? -1;
let direct;
if (scriptAt < 1 || reader.slice(scriptAt + 1).join(' ') !== '--lines') {
  direct = { ok: false, blocked: 'The computer local_reader is not the existing sql_here.py --lines owner; no alternate interpreter or program was selected.' };
} else {
  const done = spawnSync(reader[0], [...reader.slice(1, scriptAt), join(root, 'tools/workflows/test/native-sql-direct-clock.py')], {
    input: JSON.stringify({ request, recipe: before.recipe, guard: CLAIM_GUARD }), encoding: 'utf8', timeout: 100000, maxBuffer: 1 << 20,
  });
  try { direct = JSON.parse(done.stdout); } catch { direct = { ok: false, blocked: 'The owned direct SQL diagnostic returned no complete JSON proof.' }; }
  if (done.status !== 0 || done.signal || done.error) direct = { ...direct, ok: false,
    native_exit: { status: done.status, signal: done.signal, code: done.error?.code ?? null } };
}
const after = await runCorrection('inspect', request, { source, ask });
assert.equal(after.before_definition_sha256, before.before_definition_sha256);
assert.equal(after.before_input_schema_sha256, before.before_input_schema_sha256);
assert.equal(after.before_source_sha256, before.before_source_sha256);
const proof = { protocol: 'native-direct-sql-clock-inspection/1', ok: direct.ok === true, read_only: true, before, direct,
  stale_claim_refused: staleClaimRefused, unchanged_after: true,
  scope: 'Existing SQL owner direct API; sequential credential admission, two actual open backends, bounded owned row lock, synthetic SELECT-only heartbeat. No production apply or canonical value change.' };
writeFileSync(output, JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' });
process.stdout.write(JSON.stringify(proof) + '\n');
if (!proof.ok) process.exitCode = 1;
