// test/take-open-work-login-rests.test.mjs
// Explicit login selection and historical receipt helpers remain independently checked.
// The logins are values a run was handed (vault `run mounts`), so no vault command and no secret is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { acquireAiAuth, restingLogins } from '../harness/ai-auth.mjs';
import { keepRunValues } from '../harness/vault-value.mjs';
import { chosenAi, parkedOnlyByLimits, plan, restOf, restsByLogin, runPass, takerCard } from '../harness/take-open-work.mjs';
import settingsFile from '../harness/take-open-work.json' with { type: 'json' };
// Headroom always met and a measurement that meets any limit above no load.
const OPEN = { most_load_per_core: Infinity, least_free_memory_bytes: 0 };
const MEASURED = { load_per_core: 0, free_memory_bytes: Infinity };

const NOW = '2026-11-22T11:00:00.000Z';
const LATER = '2026-11-25T03:00:00.000Z';
const SOONER = '2026-11-23T23:00:00.000Z';
const POOL = { claude_env: 'CLAUDE_CODE_OAUTH_TOKEN', claude_token_names: ['login-5', 'login-1'] };
const VAULT = { from: 'run mounts' };
keepRunValues({ 'login-5': 'value-five', 'login-1': 'value-one', 'login-2': 'value-two' });
const settings = { ...settingsFile, headroom: OPEN, use_ai: 'claude', ai_order: ['claude'], working_folder: '/work', triage: undefined, work_mcp: undefined, vault: VAULT, ai_auth: { claude: POOL } };
const job = id => ({ handoff_id: id, state: 'open', status: 'open', to_agent: null, input: {}, handed_at: '2026-11-22T10:00:00.000Z', hold_until: null });

test('a rest on one login does not block another: the run takes the next login, and the AI is not resting', () => {
  const folder = tempFolder(join(tmpdir(), 'login-rests-one-'));
  const resting = { 'login-5': LATER };
  const auth = acquireAiAuth(POOL, { folder, runId: 'r1', vault: VAULT, staleMs: 60_000, resting, now: NOW });
  assert.equal(auth.login, 'login-1');
  assert.deepEqual(auth.env, { CLAUDE_CODE_OAUTH_TOKEN: 'value-one' });
  auth.done();
  const rested = { ...settings, resting, resting_because: { 'login-5': 'weekly limit' } };
  assert.equal(restOf(rested, 'claude', NOW), null);
  assert.equal(chosenAi(rested, NOW).id, 'claude');
  // A login with no rest kept is untested, not full: it is the one taken.
  const fresh = acquireAiAuth({ claude_token_names: ['login-2'] }, { folder, runId: 'r2', vault: VAULT, staleMs: 60_000, resting, now: NOW });
  assert.equal(fresh.login, 'login-2');
  fresh.done();
});

test('every login resting leaves no available login and names the earliest reset', () => {
  const folder = tempFolder(join(tmpdir(), 'login-rests-all-'));
  const resting = { 'login-5': LATER, 'login-1': SOONER };
  assert.equal(acquireAiAuth(POOL, { folder, runId: 'r1', vault: VAULT, staleMs: 60_000, resting, now: NOW }), null);
  assert.deepEqual(restingLogins(POOL, resting, NOW), { logins: ['login-5', 'login-1'], resting: ['login-5', 'login-1'], all: true, earliest: SOONER });
  const rested = { ...settings, resting, resting_because: { 'login-5': 'five', 'login-1': 'one' }, state_folder: folder };
  assert.deepEqual(restOf(rested, 'claude', NOW), { until: SOONER, because: 'one', login: 'login-1' });
});

test('a rest kept for the whole AI before rests were per login holds the pool\'s first login only', () => {
  assert.deepEqual(restsByLogin({ claude: POOL }, { claude: LATER }, { claude: 'old words' }),
    { resting: { 'login-5': LATER }, resting_because: { 'login-5': 'old words' } });
  // The login's own rest, when it keeps one, wins over the old AI-wide record.
  assert.deepEqual(restsByLogin({ claude: POOL }, { claude: LATER, 'login-5': SOONER }, {}), { resting: { 'login-5': SOONER }, resting_because: {} });
  // An AI on its own sign-in keeps its rest under its own id.
  assert.deepEqual(restsByLogin({}, { claude: LATER }, {}), { resting: { claude: LATER }, resting_because: {} });
  const folder = tempFolder(join(tmpdir(), 'login-rests-old-'));
  const { resting } = restsByLogin({ claude: POOL }, { claude: LATER }, {});
  assert.equal(acquireAiAuth(POOL, { folder, runId: 'r1', vault: VAULT, staleMs: 60_000, resting, now: NOW }).login, 'login-1');
});

test('two runs at the same moment never take the same login: the lock is taken before the value is read', () => {
  const folder = tempFolder(join(tmpdir(), 'login-rests-two-'));
  const first = acquireAiAuth(POOL, { folder, runId: 'r1', vault: VAULT, staleMs: 60_000, resting: {}, now: NOW });
  const second = acquireAiAuth(POOL, { folder, runId: 'r2', vault: VAULT, staleMs: 60_000, resting: {}, now: NOW });
  assert.deepEqual([first.login, second.login], ['login-5', 'login-1']);
  assert.equal(acquireAiAuth(POOL, { folder, runId: 'r3', vault: VAULT, staleMs: 60_000, resting: {}, now: NOW }), null, 'a third waits for a free login');
  first.done();
  assert.equal(acquireAiAuth(POOL, { folder, runId: 'r4', vault: VAULT, staleMs: 60_000, resting: {}, now: NOW }).login, 'login-5');
});

test('work parked only because its runs met spent logins is told apart from work with a real failure', () => {
  const record = { handoff_id: 'h1', parked: true, limit_hit: true };
  const limitOnly = [{ handoff_id: 'h1', limit_hit: true }, { handoff_id: 'h1', limit_hit: true }, { handoff_id: 'other', limit_hit: false }];
  assert.equal(parkedOnlyByLimits(record, limitOnly), true);
  assert.equal(parkedOnlyByLimits(record, [...limitOnly, { handoff_id: 'h1' }]), false, 'one attempt that did not end at a limit keeps the park');
  assert.equal(parkedOnlyByLimits({ ...record, limit_hit: false }, limitOnly), false, 'the last attempt failed for real');
  assert.equal(parkedOnlyByLimits({ ...record, parked: false }, limitOnly), false, 'not parked: nothing to resume');
  assert.equal(parkedOnlyByLimits(undefined, limitOnly), false);
});

test('with take_unassigned_when empty, a task handed to nobody is not taken; one naming this taker is', () => {
  assert.deepEqual(settings.tasks.take_unassigned_when, [], 'the shipped settings take no unassigned work');
  const open = [{ ...job('nobody'), task: true, assignees: [] }, { ...job('mine'), task: true, assignees: ['ai:take-open-work-mac'] }];
  const { start } = plan({ open, agents: [], settings, started: new Map(), headroom: MEASURED, chats: new Map(), agent_id: 'ai:take-open-work-mac', computer: 'Mac', now: NOW });
  assert.deepEqual(start.map(item => item.handoff_id), ['mine']);
});

test('retired worker cannot claim, publish, or launch on any login state', async () => {
  for (const resting of [{}, {'login-5': LATER}, {'login-5': LATER, 'login-1': SOONER}]) {
    const input = new Proxy({}, { get() { assert.fail('retired pass inspected caller inputs'); } });
    await assert.rejects(runPass(input), /Dedicated task taker retired/);
    assert.throws(() => takerCard({...settings, resting}, 'Fixture', NOW), /Dedicated task taker retired/);
  }
});
