import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { applyEdits, requestFromRow } from '../do-work/apply-a-computer-row.mjs';
import { checkInput, canonicalLook, appendRunsDatabase, wantedFromRow, checkMadeRequest, checkClaim, checkOriginal, observedHost, readHostBuild,
  checkApplyContinuation, CURRENT_CLAIM_SQL, runReviewConfiguration } from '../do-work/native-review-configuration.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const json = value => `${JSON.stringify(value, null, 1)}\n`;
const now = '2026-12-13T01:00:00.000Z';
const original = () => ({ run: '/fixture/original-change', task_id: 'record:calendar-task:original-change:apply', taken_at: '2026-12-13T00:00:00.000Z', claim_key: 'original-take:take:original-change', expected_snapshot: `1f:${'a'.repeat(64)}`, expected_host_commit: 'b'.repeat(40) });
const input = () => ({ operation: 'make', computer_name: 'fixture-box', actor: 'ai:fixture-owner', workshop_commit: 'c'.repeat(40), targets_file: '/fixture/targets.json',
  player: { unit: 'review.service', commit: 'd'.repeat(40), runs_database: 'fixture_runs' }, sign_in: { unit: 'sign-in.service', commit: 'd'.repeat(40), page_look: true }, original: original() });
const row = () => ({ name: 'fixture-box', address: '192.0.2.1', os: 'linux', arch: 'x86_64', libc: 'gnu', _what: 'synthetic computer', runs: {
  rendered_from_workshop: 'e'.repeat(40), engine_build: { engine_commit: 'f'.repeat(40), engine_sha256: '0'.repeat(64) },
  units: [
    { unit: 'review.service', repository: 'https://github.com/Trillion-X/trillion-workshop.git', program: 'tools/play-an-edit-from-its-recipe/do-work/play-an-edit.mjs', workshop_commit: '1'.repeat(40),
      arguments: '--database fixture_client --feedback-database fixture_feedback --pass-keys https://review.invalid/jwks --pass-issuer https://review.invalid --pass-audience https://review.invalid --pass-admit owner@example.invalid',
      credentials: [{ env: 'EXISTING', vault_key: 'existing-name' }], environment: { KEEP: 'unchanged' }, files: [{ path: '/fixture/reader', mode: '0755', text: 'unchanged' }] },
    { unit: 'sign-in.service', repository: 'https://github.com/Trillion-X/trillion-workshop.git', tool_folder: 'tools/better-auth-official', template: 'tools/better-auth-official/on-a-computer/serve-better-auth.service', workshop_commit: '2'.repeat(40),
      settings: { issuer: 'https://review.invalid', audience: 'https://review.invalid', teams: { team_ids: { client: ['real-team'] }, team_owners: ['real-user'] },
        email: { from: 'Owner <owner@example.invalid>', reply_to: null }, site: { name: 'Existing name', look_css: '', theme: { scheme: 'light', data_theme: 'owned-theme', theme_color: '#ffffff' }, policy: null, links: [] } },
      credentials: [{ name: 'resend-api-key', vault_key: 'provider-name' }], secret_vault_key: 'original-secret-name' },
    { unit: 'peer.service', arguments: 'keep every byte', workshop_commit: '3'.repeat(40) },
  ], schedule: { original: true },
} });
const claim = () => ({ id: original().task_id, status: 'In progress', taken_by: input().actor, actor: input().actor, taken_at: original().taken_at,
  take_request: { key: original().claim_key, taken_at: original().taken_at }, live: { how: 'heartbeat', seen_at: '2026-12-13T00:50:00.000Z', minutes: 60 }, read_at: now,
  original_step: { workflow: 'workflow:change-a-computer-row', run: original().run, step: 'apply-the-row' } });
const plan = () => ({ written: ['/fixture/settings', '/fixture/unit'], restarted: ['review.service', 'sign-in.service'], removed: [] });
const context = () => ({ protocol: 'native-workflow-context/1', read_only: true, run: original().run, folder: original().run, workflow: 'workflow:change-a-computer-row', original: { starter: 'historical-owner' },
  snapshot: original().expected_snapshot, cancelled: null, input: { computer: input().computer_name, window_owner: 'ai:fixture-window-owner' },
  task_links: { 'apply-the-row': { task: original().task_id } }, state: { status: 'paused', waiting: [{ step: 'apply-the-row' }], failed: [], stale: [] },
  answers: { selected: {
    'make-the-request': { present: true, answer: { computer: input().computer_name, request_file: '/fixture/made.json', workshop_commit: input().workshop_commit, row_last_render: row().runs.rendered_from_workshop } },
    'plan-the-apply': { present: true, answer: { ...plan(), not_run_count: 3, differences_explained: 'Actual reviewed differences' } },
    'read-the-booking-activity': { present: true, answer: { computer: input().computer_name, verdict: 'clear', read_at: '2026-12-13T00:59:30.000Z', answers_last_5_min: 0, last_sitting_started_at: '2026-12-12T23:30:00.000Z' } },
  } } });

function fixture() {
  const request = requestFromRow(row(), wantedFromRow(row(), input())), bytes = Buffer.from(json(request)), calls = [];
  const state = { context: context(), claim: claim(), plan: plan(), result: { exit: 0, receipt: { computer: input().computer_name, workshop_commit: input().workshop_commit, apply_exit: 0, row_written: true, probe: { sent: 20, ok: 20, failed: 0, retried: 0, slow: 0 }, log_folder: '/fixture/owner-log' } } };
  const made = { request_file: '/fixture/made.json', request_sha256: hash(bytes) };
  const session = {
    readRow: async () => row(),
    owner: async (operation, value) => {
      calls.push({ operation, value: structuredClone(value) });
      if (operation === 'make') return { exit: 0, receipt: requestFromRow(row(), value) };
      if (operation === 'plan') { if (state.afterPlan) state.afterPlan(); return { exit: 0, receipt: { plan: true, ...state.plan } }; }
      if (operation === 'differences') return { exit: 0, receipt: { read_only: true, operation: 'differences', differences: [] } };
      if (state.throwApply) throw new Error('transport lost');
      return state.result;
    },
    keepRequest: async value => { assert.deepEqual(value, request); return made; },
  };
  const deps = { prepare: async () => session, readRequest: async () => bytes, readClaim: async () => structuredClone(state.claim), readContext: async () => structuredClone(state.context) };
  return { request, bytes, calls, state, deps, session, made, apply: { ...input(), operation: 'apply', ...made, expected_plan_sha256: hash(json(plan())), window_go_from: context().input.window_owner } };
}

test('the actual owner changes only the requested existing source pins, appended run store and canonical look', () => {
  const before = row(), request = requestFromRow(before, wantedFromRow(before, input()));
  checkMadeRequest(request, input());
  const actual = applyEdits(before, request.edits).row, expected = row(), look = canonicalLook();
  expected.runs.units[0].workshop_commit = input().player.commit;
  expected.runs.units[0].arguments += ' --runs-database fixture_runs';
  expected.runs.units[1].workshop_commit = input().sign_in.commit;
  expected.runs.units[1].settings.site.look_css = look.css;
  expected.runs.units[1].settings.site.theme.theme_color = look.theme_color;
  assert.deepEqual(actual, expected);
  assert.deepEqual(before, row(), 'the original read remains unchanged');
  assert.match(look.sha256, /^[0-9a-f]{64}$/); assert.ok(look.bytes > 0);
});

test('the actual owner refuses changes to any peer, access, credential, policy, renderer or routing field after make', () => {
  const request = requestFromRow(row(), wantedFromRow(row(), input()));
  for (const change of [r => r.runs.units[2].arguments += ' changed', r => r.address = '198.51.100.1', r => r.runs.rendered_from_workshop = '9'.repeat(40),
    r => r.runs.units[0].arguments += ' --pass-admit stranger@example.invalid', r => r.runs.units[1].settings.issuer = 'https://foreign.invalid',
    r => r.runs.units[1].settings.teams.team_ids.client.push('foreign-team'), r => r.runs.units[1].secret_vault_key = 'another-secret',
    r => r.runs.units[1].settings.site.policy = { terms: 'new words' }, r => r.runs.schedule.original = false]) {
    const moved = row(); change(moved); const untouched = structuredClone(moved);
    assert.throws(() => applyEdits(moved, request.edits), /row changed|request is stale/); assert.deepEqual(moved, untouched);
  }
});

test('a tampered made request cannot add unrelated edits or change even one identity/security field', () => {
  for (const change of [r => r.edits.push({ at: 'files', from: [], to: ['untrusted'] }), r => r.edits.at(-1).to.units[1].settings.site.policy = {},
    r => r.edits.at(-1).to.units[1].settings.email.from = 'Someone else', r => r.edits.at(-1).to.units[0].arguments = '--pass-admit anyone',
    r => r.edits.at(-1).to.engine_build.engine_commit = '0'.repeat(40), r => r.links = { folder: '/tmp', set: {} },
    r => r.edits[1].to = '203.0.113.1', r => r.edits.pop()]) {
    const candidate = fixture().request; change(candidate); assert.throws(() => checkMadeRequest(candidate, input()));
  }
});

test('missing, duplicate and foreign services refuse before any owner operation', () => {
  for (const change of [r => r.runs.units.shift(), r => r.runs.units.push(structuredClone(r.runs.units[0])),
    r => r.runs.units[0].program = 'other.mjs', r => r.runs.units[1].template = 'other.service', r => r.runs.units[0].repository = 'https://foreign.invalid/repo',
    r => r.runs.units[1].settings.site.theme.scheme = 'dark', r => delete r.runs.rendered_from_workshop]) {
    const candidate = row(); change(candidate); assert.throws(() => wantedFromRow(candidate, input()));
  }
});

test('runs database comes only from its explicit value and never replaces a prior one or changes existing argument bytes', () => {
  const before = row().runs.units[0].arguments + '  ';
  assert.equal(appendRunsDatabase(before, 'different_explicit_store'), before + '--runs-database different_explicit_store');
  const held = before + '--runs-database fixture_runs'; assert.equal(appendRunsDatabase(held, 'fixture_runs'), held);
  for (const text of [held, before + '--runs-database=fixture_runs', before + '--runs-database fixture_runs --runs-database fixture_runs', before + '"quoted value"', before + '\\escaped']) {
    assert.throws(() => appendRunsDatabase(text, 'new_store'));
  }
});

test('source-only and canonical-look-only requests leave every other setting untouched', () => {
  const sourceOnly = input(); delete sourceOnly.sign_in; delete sourceOnly.player.runs_database;
  const expected = row(); expected.runs.units[0].workshop_commit = sourceOnly.player.commit;
  assert.deepEqual(applyEdits(row(), wantedFromRow(row(), sourceOnly).edits).row, expected);
  const lookOnly = input(); delete lookOnly.player; delete lookOnly.sign_in.commit;
  const looked = row(); looked.runs.units[1].settings.site.look_css = canonicalLook().css;
  looked.runs.units[1].settings.site.theme.theme_color = canonicalLook().theme_color;
  assert.deepEqual(applyEdits(row(), wantedFromRow(row(), lookOnly).edits).row, looked);
});

test('closed input rejects arbitrary CSS, commands, credentials, generic edits and altered existing wrappers', () => {
  for (const change of [v => v.command = 'anything', v => v.credentials = {}, v => v.edits = [], v => v.sign_in.look_css = 'url(https://foreign.invalid)',
    v => v.player.arguments = '--no-auth', v => v.sign_in.page_look = false, v => v.player.runs_database = 'x;select1',
    v => v.original.expected_snapshot = 'unverified', v => v.actor = '', v => v.sign_in.unit = v.player.unit]) {
    const v = input(); change(v); assert.throws(() => checkInput(v));
  }
});

test('actual actor, exact current claim, original task, live heartbeat and explicit stop checks all precede make', async () => {
  for (const change of [c => c.actor = 'ai:foreign', c => c.taken_by = 'ai:foreign', c => c.taken_at = now, c => c.take_request.key = 'stale',
    c => c.take_request.taken_at = now, c => c.status = 'Done', c => c.live.seen_at = '2026-12-12T20:00:00.000Z',
    c => c.live.seen_at = '2026-12-13T02:00:00.000Z', c => c.user_stop = true, c => c.continuation = { cancelled: true },
    c => c.original_step.run = '/foreign', c => c.original_step.workflow = 'workflow:another']) {
    const f = fixture(); change(f.state.claim); await assert.rejects(runReviewConfiguration(input(), f.deps), /claimant|original workflow/); assert.equal(f.calls.length, 0);
  }
});

test('the exact read-only claim query reads canonical task and actor records in actual PostgreSQL', async () => {
  const db = new PGlite();
  try {
    await db.exec('create table public.calendar_tasks(id text,status text,taken_by text,taken_at text,details jsonb); create table public.users(id text,live jsonb)');
    const c = claim(), details = { take_request: c.take_request, told_as: { payload: c.original_step } };
    await db.query('insert into public.users values($1,$2)', [c.actor, { ...c.live, seen_at: new Date().toISOString() }]);
    await db.query('insert into public.calendar_tasks values($1,$2,$3,$4,$5)', [c.id, c.status, c.taken_by, c.taken_at, details]);
    const read = async () => JSON.parse(JSON.stringify((await db.query(CURRENT_CLAIM_SQL, [c.id, c.actor])).rows));
    const rows = await read(); assert.equal(rows.length, 1); assert.equal(checkClaim(rows[0], input()).actor, c.actor);
    assert.equal((await db.query(CURRENT_CLAIM_SQL, [c.id, 'ai:foreign'])).rows.length, 0);
    await db.query('update public.calendar_tasks set taken_at=$1 where id=$2', [now, c.id]);
    const retaken = (await read())[0]; assert.throws(() => checkClaim(retaken, input()), /claimant/);
    await db.query('delete from public.users where id=$1', [c.actor]); assert.equal((await read()).length, 0);
  } finally { await db.close(); }
});

test('a claim older than 120 minutes stays valid while it is the actual current claim and its actor is live', () => {
  const given = input(), held = claim(); given.original.taken_at = held.taken_at = held.take_request.taken_at = '2026-12-12T20:00:00.000Z';
  assert.equal(checkClaim(held, given).taken_at, given.original.taken_at);
});

test('make, plan and differences keep the original run untouched and use the actual owner', async () => {
  const f = fixture(), originalContext = structuredClone(f.state.context);
  const made = await runReviewConfiguration(input(), f.deps); assert.equal(made.outcome, 'made'); assert.equal(made.submitted, false);
  const planned = await runReviewConfiguration({ ...input(), operation: 'plan', ...f.made }, f.deps);
  assert.deepEqual(planned.plan, plan()); assert.equal(planned.plan_sha256, f.apply.expected_plan_sha256);
  const differences = await runReviewConfiguration({ ...input(), operation: 'differences', ...f.made }, f.deps); assert.equal(differences.outcome, 'differences-read');
  assert.deepEqual(f.calls.map(c => c.operation), ['make', 'plan', 'differences']); assert.deepEqual(f.state.context, originalContext);
});

test('a changed request hash is refused before plan or apply', async () => {
  const f = fixture(); await assert.rejects(runReviewConfiguration({ ...f.apply, request_sha256: '0'.repeat(64) }, f.deps), /bytes changed/); assert.equal(f.calls.length, 0);
});

test('stale original make, plan, booking, window, snapshot and target require original owner continuation', async () => {
  const changes = [c => c.answers.selected['make-the-request'].answer.request_file = '/old/made.json',
    c => c.answers.selected['make-the-request'].answer.workshop_commit = '0'.repeat(40),
    c => c.answers.selected['make-the-request'].answer.row_last_render = '0'.repeat(40),
    c => c.answers.selected['plan-the-apply'].answer.restarted = ['sign-in.service'],
    c => c.answers.selected['read-the-booking-activity'].answer.read_at = '2026-12-13T00:30:00.000Z',
    c => c.answers.selected['read-the-booking-activity'].answer.answers_last_5_min = 1,
    c => c.answers.selected['read-the-booking-activity'].answer.last_sitting_started_at = '2026-12-13T00:59:00.000Z',
    c => c.input.window_owner = 'someone-else', c => c.snapshot = `1f:${'b'.repeat(64)}`,
    c => c.task_links['apply-the-row'].task = 'record:calendar-task:foreign', c => c.input.computer = 'foreign',
    c => c.cancelled = { reason: 'stopped' }, c => c.state.waiting = []];
  for (const change of changes) {
    const f = fixture(); change(f.state.context); await assert.rejects(runReviewConfiguration(f.apply, f.deps)); assert.equal(f.calls.filter(c => c.operation === 'apply').length, 0);
  }
});

test('a claim or context changed during plan is refused immediately before the held owner', async () => {
  for (const change of [f => f.state.claim.taken_at = now, f => f.state.context.snapshot = `1f:${'b'.repeat(64)}`]) {
    const f = fixture(); f.state.afterPlan = () => change(f); await assert.rejects(runReviewConfiguration(f.apply, f.deps));
    assert.deepEqual(f.calls.map(c => c.operation), ['plan']);
  }
});

test('a changed native plan cannot apply even with unchanged original answers', async () => {
  const f = fixture(); f.state.plan.written.push('/peer/file'); const result = await runReviewConfiguration(f.apply, f.deps);
  assert.equal(result.outcome, 'plan-changed'); assert.equal(result.submitted, false); assert.deepEqual(f.calls.map(c => c.operation), ['plan']);
});

test('only matching current original evidence invokes the held row owner exactly once', async () => {
  const f = fixture(), before = structuredClone(f.state.context); const result = await runReviewConfiguration(f.apply, f.deps);
  assert.equal(result.outcome, 'owner-completed'); assert.equal(result.submitted, true); assert.deepEqual(f.calls.map(c => c.operation), ['plan', 'apply']);
  assert.deepEqual(f.calls[1].value, f.request); assert.deepEqual(f.state.context, before, 'no fabricated native answer or task completion');
});

test('unknown transport, partial receipt, failed probes and malformed zero exits remain unknown without replay', async () => {
  for (const change of [f => f.state.throwApply = true, f => f.state.result = { exit: 0 }, f => delete f.state.result.receipt.apply_exit,
    f => { f.state.result.receipt.probe.failed = 1; f.state.result.receipt.probe.ok = 19; }, f => f.state.result.receipt.apply_outcome = 'row_hold_lost_after_effects']) {
    const f = fixture(); change(f); const result = await runReviewConfiguration(f.apply, f.deps);
    assert.equal(result.outcome, 'owner-needs-readback'); assert.equal(f.calls.filter(c => c.operation === 'apply').length, 1);
  }
});

test('contract is available without a credential, original run or any native dependency', async () => {
  const result = await runReviewConfiguration({ operation: 'contract' }, new Proxy({}, { get() { throw new Error('No dependency may be touched'); } }));
  assert.equal(result.contract, true); assert.equal(result.submitted, false);
});

test('host inspection calls only the declared build-info command and returns only observed metadata', async () => {
  const calls = [], actual = { protocol: 'workflow-host-build/1', built_from: '7'.repeat(40), program: '/fixture/bin/wf', settings_file: '/fixture/config/wf.json', unrelated: 'not returned' };
  const readBuild = () => readHostBuild(async (...args) => { calls.push(args); return { code: 0, stdout: JSON.stringify(actual) }; });
  const deps = new Proxy({ readBuild }, { get(target, key) { if (key !== 'readBuild') throw new Error('No workflow, row, credential or other dependency may be read'); return target[key]; } });
  const result = await runReviewConfiguration({ operation: 'inspect-host' }, deps);
  assert.deepEqual(calls, [[['build-info'], '', undefined]]);
  assert.equal(result.read_only, true); assert.equal(result.submitted, false);
  assert.deepEqual(result.host, { protocol: actual.protocol, built_from: actual.built_from, program: actual.program, settings_file: actual.settings_file });
});

test('host inspection preserves an absent compiled identity instead of inferring a source pin', async () => {
  const actual = { protocol: 'workflow-host-build/1', built_from: null, program: null, settings_file: '/fixture/config/wf.json' };
  const result = await runReviewConfiguration({ operation: 'inspect-host' }, { readBuild: async () => actual });
  assert.deepEqual(result.host, actual); assert.equal(result.host.built_from, null);
  assert.throws(() => observedHost({ ...actual, protocol: 'unrelated' }), /build-info/);
  await assert.rejects(readHostBuild(async () => ({ code: 1, stdout: '' })), /successful native answer/);
});

test('host inspection refuses caller command, path, arguments, actor, run and credential input before reading anything', async () => {
  for (const extra of [{ command: 'show' }, { path: '/foreign/wf' }, { args: ['answer'] }, { actor: 'ai:other' }, { original: original() }, { targets_file: '/fixture/targets' }, { credential_name: 'a-held-name' }]) {
    await assert.rejects(runReviewConfiguration({ operation: 'inspect-host', ...extra }, new Proxy({}, { get() { throw new Error('Unexpected dependency read'); } })), /unsupported|no deployment/);
  }
});
