import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { PGlite } from '@electric-sql/pglite';
import { applyEdits, requestFromRow } from '../do-work/apply-a-computer-row.mjs';
import { renderWhatItRuns } from '../do-work/render-what-a-computer-runs.mjs';
import { checkClientInput, bindingContext, CLIENT_SQL, FEEDBACK_SCOPE_SQL, MEMBER_SQL,
  checkMembership, checkObservation, clientRequest, checkClientRequest, runClientAccess,
  mountedAuthRows, publishedSource, checkJournal, boundedJournalRead, readPlayerJournal } from '../do-work/native-review-client-access.mjs';
import { ACCESS_EVIDENCE_PREFIX, ACCESS_EVIDENCE_PROTOCOL, evidenceTarget } from '../../play-an-edit-from-its-recipe/read-data/client-access-evidence.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const json = value => `${JSON.stringify(value, null, 1)}\n`;
const NOW = '2026-12-13T02:00:00.000Z';
const original = () => ({ run: '/fixture/original-change', task_id: 'record:calendar-task:original-change:apply', taken_at: '2026-12-13T01:30:00.000Z', claim_key: 'fixture-take:apply', expected_snapshot: `1f:${'a'.repeat(64)}`, expected_host_commit: 'b'.repeat(40) });
const input = (phase = 'stage') => ({ operation: 'make', phase, computer_name: 'fixture-box', actor: 'ai:fixture-owner', workshop_commit: 'c'.repeat(40), targets_file: '/fixture/targets.json',
  player: { unit: 'review.service', source_commit: 'd'.repeat(40) }, sign_in: { unit: 'sign-in.service', source_commit: 'e'.repeat(40) },
  auth_holder: 'actual-fixture-holder', binding: { client: 'pursuit:fixture', database: 'fixture_client', team: 'existing-team', user_id: 'existing-user' },
  original: original(), ...(phase === 'activate' && { verification_file: `1f:${'9'.repeat(64)}` }) });
const row = () => ({ name: 'fixture-box', address: '192.0.2.1', os: 'linux', arch: 'x86_64', libc: 'gnu', _what: 'synthetic computer', runs: {
  rendered_from_workshop: 'f'.repeat(40), schedule: { keep: 'unchanged' },
  units: [
    { unit: 'review.service', repository: 'https://github.com/Trillion-X/trillion-workshop.git', program: 'tools/play-an-edit-from-its-recipe/do-work/play-an-edit.mjs', workshop_commit: 'd'.repeat(40),
      arguments: '--piece fixture-piece --database fixture_client --feedback-database fixture_feedback --pass-keys https://review.invalid/api/auth/jwks --pass-issuer https://review.invalid --pass-audience https://review.invalid --pass-admit owner@example.invalid --faces /etc/review/faces.json  ',
      files: [{ path: '/etc/review/faces.json', mode: '0644', text: '{}\n' }], environment: { KEEP: 'unchanged' } },
    { unit: 'sign-in.service', repository: 'https://github.com/Trillion-X/trillion-workshop.git', tool_folder: 'tools/better-auth-official', template: 'tools/better-auth-official/on-a-computer/serve-better-auth.service', workshop_commit: 'e'.repeat(40),
      settings: { issuer: 'https://review.invalid', audience: 'https://review.invalid', site: { policy: null }, email: { from: 'Owner <owner@example.invalid>', reply_to: null } },
      credentials: [{ env: 'BETTER_AUTH_STORE_CONNECTION', name: 'sign-in-store-connection', file: '/etc/credstore.encrypted/existing-store', vault_key: 'existing-store-name' }] },
    { unit: 'peer.service', files: [{ path: '/etc/peer/keep', text: 'unchanged' }], arguments: 'unchanged' },
  ],
} });
const source = () => ({ player_commit: 'd'.repeat(40), auth_commit: 'e'.repeat(40), player_sha256: '1'.repeat(64), evidence_sha256: '2'.repeat(64),
  auth_defaults: { issuer: 'https://default.invalid', teams: { claim: 'team_ids', most: 100, owners_claim: 'team_owners' } } });
const context = (given = input(), before = row()) => bindingContext(before, given, source());
const metadata = () => ({ client: [{ client_key: 'pursuit:fixture', is_test: false, kind: 'pursuit-databases', status: 'yes', value: 'fixture_client and fixture_other' }],
  feedback: [{ unscoped: '0' }], member: [{ read_at: NOW, auth_database: 'fixture_auth', tls_active: true, user_id: 'existing-user', email: 'owner@example.invalid', email_verified: true,
    organization_id: 'existing-organization', organization_role: 'owner', team_id: 'existing-team', active_session: true, carried: true }] });
function observations(ctx = context()) {
  const headers = { 'x-review-client-access-mode': 'staged', 'x-review-client-access-binding': ctx.binding_sha256,
    'x-review-player-source': ctx.player_sha256, 'x-review-client-access-evidence-source': ctx.evidence_sha256, 'x-review-client-access-gate': ctx.admission_sha256,
    'x-review-client-access-account': hash(ctx.user_id) };
  return { protocol: 'review-client-access-stage-observation/1', observed_at: NOW, origin: ctx.origin, user_id: ctx.user_id, player_commit: ctx.player_commit, checks: [
    { kind: 'old-owner', method: 'GET', url: `${ctx.origin}/`, status: 200, headers: { ...headers, 'x-review-client-access-decision': 'email-admitted', 'x-review-client-access-receipt': '3'.repeat(32) } },
    { kind: 'team-member', method: 'GET', url: `${ctx.origin}/plan.json?piece=${ctx.piece}&__review_client_access_check=1`, status: 200, headers: { ...headers, 'x-review-client-access-check': 'passed', 'x-review-client-access-decision': 'membership-admitted', 'x-review-client-access-receipt': '4'.repeat(32) } },
    { kind: 'denied', method: 'GET', url: `${ctx.origin}/plan.json?piece=${ctx.piece}&__review_client_access_check=1`, status: 403, headers: { ...headers, 'x-review-client-access-decision': 'membership-denied', 'x-review-client-access-receipt': '5'.repeat(32) } },
  ] };
}
function journalFor(observation = observations(), ctx = context()) {
  return { unit: ctx.player_unit, pid: 123, invocation: 'a'.repeat(32), entries: observation.checks.map((check, index) => ({
    _SYSTEMD_UNIT: ctx.player_unit, _SYSTEMD_INVOCATION_ID: 'a'.repeat(32), _PID: '123', _TRANSPORT: 'stdout', __CURSOR: `fixture-cursor-${index}`, __REALTIME_TIMESTAMP: String(Date.parse(NOW) * 1000),
    MESSAGE: ACCESS_EVIDENCE_PREFIX + JSON.stringify({ protocol: ACCESS_EVIDENCE_PROTOCOL, receipt: check.headers['x-review-client-access-receipt'], finished_at: NOW, mode: 'staged',
      binding_sha256: ctx.binding_sha256, source_sha256: ctx.player_sha256, evidence_sha256: ctx.evidence_sha256, admission_sha256: ctx.admission_sha256,
      account_sha256: check.headers['x-review-client-access-account'], method: check.method, target: evidenceTarget(new URL(check.url), check.method), status: check.status, decision: check.headers['x-review-client-access-decision'] }),
  })) };
}
const plan = () => ({ written: ['/etc/review/client-access.json', '/etc/systemd/system/review.service'], restarted: ['review.service'], removed: [] });
const claim = () => ({ id: original().task_id, status: 'In progress', taken_by: input().actor, actor: input().actor, taken_at: original().taken_at,
  take_request: { key: original().claim_key, taken_at: original().taken_at }, live: { how: 'heartbeat', seen_at: '2026-12-13T01:50:00.000Z', minutes: 60 }, read_at: NOW,
  original_step: { workflow: 'workflow:change-a-computer-row', run: original().run, step: 'apply-the-row' } });
const workflow = () => ({ protocol: 'native-workflow-context/1', read_only: true, run: original().run, folder: original().run, workflow: 'workflow:change-a-computer-row', original: { starter: 'historical-owner' },
  snapshot: original().expected_snapshot, cancelled: null, input: { computer: input().computer_name, window_owner: 'ai:fixture-window-owner' },
  task_links: { 'apply-the-row': { task: original().task_id } }, state: { status: 'paused', waiting: [{ step: 'apply-the-row' }], failed: [], stale: [] },
  answers: { selected: {
    'make-the-request': { present: true, answer: { computer: input().computer_name, request_file: '/fixture/made.json', workshop_commit: input().workshop_commit, row_last_render: row().runs.rendered_from_workshop } },
    'plan-the-apply': { present: true, answer: { ...plan(), not_run_count: 3, differences_explained: 'Actual reviewed differences' } },
    'read-the-booking-activity': { present: true, answer: { computer: input().computer_name, verdict: 'clear', read_at: '2026-12-13T01:59:30.000Z', answers_last_5_min: 0, last_sitting_started_at: '2026-12-13T01:00:00.000Z' } },
  } } });
function fixture(phase = 'stage') {
  const before = row(), given = input(phase);
  if (phase === 'activate') {
    const ctx = context(); before.runs = clientRequest(before, input(), ctx).edits.at(-1).to;
  }
  const ctx = context(given, before), request = requestFromRow(before, clientRequest(before, given, ctx)), bytes = Buffer.from(json(request)), calls = [];
  const state = { before, context: workflow(), claim: claim(), metadata: metadata(), observations: observations(ctx), plan: plan(), reads: 0,
    result: { exit: 0, receipt: { computer: given.computer_name, workshop_commit: given.workshop_commit, apply_exit: 0, row_written: true,
      probe: { sent: 20, ok: 20, failed: 0, retried: 0, slow: 0 }, log_folder: '/fixture/owner-log' } } };
  state.journal = journalFor(state.observations, ctx);
  const made = { request_file: '/fixture/made.json', request_sha256: hash(bytes) };
  const session = { readRow: async () => structuredClone(state.before), owner: async (operation, value) => {
    calls.push({ operation, value: structuredClone(value) });
    if (operation === 'make') return { exit: 0, receipt: requestFromRow(state.before, value) };
    if (operation === 'plan') { state.afterPlan?.(); return { exit: 0, receipt: { plan: true, ...state.plan } }; }
    if (operation === 'differences') return { exit: 0, receipt: { read_only: true, differences: [] } };
    if (state.throwApply) throw new Error('transport lost');
    return state.result;
  }, keepRequest: async value => { assert.deepEqual(value, request); return made; } };
  const deps = { prepare: async () => session, readRequest: async () => bytes, readClaim: async () => structuredClone(state.claim), readContext: async () => structuredClone(state.context),
    readSources: async () => source(), readMembership: async () => { state.reads++; if (state.reads === 2) state.duringFinalProof?.(); return structuredClone(state.metadata); },
    readVerification: async () => Buffer.from(JSON.stringify(state.observations)), readJournal: async () => structuredClone(state.journal), now: () => Date.parse(NOW) + (state.elapsed ?? 0) };
  return { before, ctx, given, request, bytes, calls, state, deps, made,
    apply: { ...given, operation: 'apply', ...made, expected_plan_sha256: hash(json(plan())), window_go_from: workflow().input.window_owner } };
}

test('actual row make/CAS and renderer add exactly the owned binding file and staged flag', () => {
  const f = fixture(), actual = applyEdits(f.before, f.request.edits).row, expected = row();
  expected.runs.units[0].files.push(f.ctx.file); expected.runs.units[0].arguments += '--staged-client-access /etc/review/client-access.json';
  assert.deepEqual(actual, expected); assert.deepEqual(f.before, row());
  const rendered = renderWhatItRuns({ units: [actual.runs.units[0]] });
  assert.deepEqual(rendered.find(file => file.path === f.ctx.file.path), f.ctx.file);
  assert.deepEqual(checkClientRequest(f.request, f.given, source()).context.binding, f.ctx.binding);
});

test('activation changes only the already-staged flag and preserves pass-admit and every service field', () => {
  const f = fixture('activate'), actual = applyEdits(f.before, f.request.edits).row, expected = structuredClone(f.before);
  expected.runs.units[0].arguments = expected.runs.units[0].arguments.replace('--staged-client-access', '--client-access');
  assert.deepEqual(actual, expected); assert.match(actual.runs.units[0].arguments, /--pass-admit owner@example\.invalid/);
  assert.throws(() => bindingContext(row(), input('activate'), source()), /already-staged/);
  assert.throws(() => bindingContext(actual, input(), source()), /already active/);
});

test('every unrelated row/security/source change fails the real existing-owner whole-row CAS', () => {
  for (const mutate of [v => v.address = '198.51.100.2', v => v.runs.units[2].arguments = 'changed', v => v.runs.schedule.keep = false,
    v => v.runs.units[0].arguments += ' --pass-admit anyone@else.invalid', v => v.runs.units[1].credentials[0].vault_key = 'other-store',
    v => v.runs.units[1].settings.site.policy = { terms: 'changed' }, v => v.runs.units[1].settings.email.from = 'Other', v => v.runs.rendered_from_workshop = '0'.repeat(40)]) {
    const f = fixture(), current = row(); mutate(current); const kept = structuredClone(current);
    assert.throws(() => applyEdits(current, f.request.edits), /row changed|request is stale/); assert.deepEqual(current, kept);
  }
});

test('typed request refuses generic changes, source confusion, identity overrides and guessed bindings', () => {
  for (const mutate of [v => v.command = 'anything', v => v.credential_name = 'some-name', v => v.binding.team = '', v => v.binding.database = 'x;select1',
    v => v.player.arguments = '--anything', v => v.sign_in.settings = {}, v => v.verification_file = `1f:${'1'.repeat(64)}`,
    v => v.player.source_commit = 'main', v => v.sign_in.unit = v.player.unit, v => v.auth_holder = '../foreign']) {
    const given = input(); mutate(given); assert.throws(() => checkClientInput(given));
  }
  assert.throws(() => checkClientInput({ ...input('activate'), verification_file: 'claimed-passed' }));
});

test('actual service guards refuse a different issuer, database, team policy, source, file owner or admission boundary', () => {
  for (const mutate of [v => v.runs.units[0].arguments = v.runs.units[0].arguments.replace('fixture_client', 'other_client'),
    v => v.runs.units[0].arguments += ' --person-header x-person', v => v.runs.units[0].arguments = v.runs.units[0].arguments.replace('--pass-admit owner@example.invalid', ''),
    v => v.runs.units[0].arguments += ' --pass-admit owner@example.invalid', v => v.runs.units[0].workshop_commit = '0'.repeat(40),
    v => v.runs.units[1].settings.issuer = 'https://foreign.invalid', v => v.runs.units[1].settings.teams = { everyone: ['all'] },
    v => v.runs.units[1].settings.teams = { everyone: {} }, v => v.runs.units[1].credentials.push({ ...v.runs.units[1].credentials[0] }),
    v => v.runs.units[2].files.push({ path: '/etc/review/client-access.json', text: '{}' }),
    v => v.runs.units[0].files.push({ path: '/etc/review/client-access.json', text: '{}' }), v => v.runs.units[0].files = null,
    v => v.runs.units.push(structuredClone(v.runs.units[0]))]) {
    const before = row(); mutate(before); assert.throws(() => bindingContext(before, input(), source()));
  }
});

test('made bytes cannot change the binding, pass admission, policy, peer, renderer or row identity', () => {
  for (const mutate of [r => r.edits.at(-1).to.units[0].files.at(-1).text = '{}', r => r.edits.at(-1).to.units[0].arguments = '--no-auth',
    r => r.edits.at(-1).to.units[1].settings.site.policy = {}, r => r.edits.at(-1).to.units[2].arguments = 'changed',
    r => r.edits[1].to = '203.0.113.5', r => r.edits.pop(), r => r.links = {}, r => r.workshop_commit = '0'.repeat(40)]) {
    const f = fixture(); mutate(f.request); assert.throws(() => checkClientRequest(f.request, f.given, source()));
  }
});

test('fresh membership requires canonical non-test client mapping and a real current admitted organization owner', () => {
  assert.equal(checkMembership(metadata(), context(), Date.parse(NOW)).tls, 'verify-full');
  for (const mutate of [v => v.client = [], v => v.client[0].is_test = true, v => v.client[0].value = 'fixture_client_wrong', v => v.client[0].status = 'maybe',
    v => v.feedback[0].unscoped = '1', v => v.member = [], v => v.member.push(v.member[0]), v => v.member[0].tls_active = false,
    v => v.member[0].email_verified = false, v => v.member[0].email = 'another@example.invalid', v => v.member[0].active_session = false,
    v => v.member[0].organization_role = 'member', v => v.member[0].team_id = 'invented', v => v.member[0].carried = false,
    v => v.member[0].read_at = '2026-12-13T01:58:59Z', v => v.member[0].read_at = '2026-12-13T02:01:00Z']) {
    const value = metadata(); mutate(value); assert.throws(() => checkMembership(value, context(), Date.parse(NOW)));
  }
});

test('fixed SQL joins real organization/team/member/session rows and handles empty, foreign and expired cases', async () => {
  const db = new PGlite();
  try {
    await db.exec(`create table "user"(id text,email text,"emailVerified" boolean); create table "session"("userId" text,"expiresAt" timestamptz);
      create table organization(id text); create table member("organizationId" text,"userId" text,role text);
      create table team(id text,"organizationId" text); create table "teamMember"("teamId" text,"userId" text,"createdAt" timestamptz);
      create table client_intake(client_key text,is_test boolean); create table client_facts(client_key text,kind text,status text,value text);
      create table seeds(id text,came_from jsonb)`);
    assert.deepEqual((await db.query(MEMBER_SQL, ['existing-user', 'existing-team', 100])).rows, []);
    await db.exec(`insert into "user" values('existing-user','owner@example.invalid',true),('foreign-user','foreign@example.invalid',true);
      insert into organization values('existing-organization'); insert into member values('existing-organization','existing-user','owner');
      insert into team values('existing-team','existing-organization'),('newer-team','existing-organization');
      insert into "teamMember" values('existing-team','existing-user',now()-interval '1 day'),('newer-team','existing-user',now());
      insert into "session" values('existing-user',now()+interval '1 hour');
      insert into client_intake values('pursuit:fixture',false); insert into client_facts values('pursuit:fixture','pursuit-databases','yes','fixture_client')`);
    const own = (await db.query(MEMBER_SQL, ['existing-user', 'existing-team', 100])).rows;
    assert.equal(own.length, 1); assert.equal(own[0].team_id, 'existing-team'); assert.equal(own[0].organization_role, 'owner'); assert.equal(own[0].active_session, true); assert.equal(own[0].carried, true);
    assert.equal((await db.query(MEMBER_SQL, ['existing-user', 'existing-team', 1])).rows[0].carried, false);
    assert.deepEqual((await db.query(MEMBER_SQL, ['foreign-user', 'existing-team', 100])).rows, []);
    assert.deepEqual((await db.query(MEMBER_SQL, ['existing-user', 'foreign-team', 100])).rows, []);
    await db.exec(`update "session" set "expiresAt"=now()-interval '1 minute'`);
    assert.equal((await db.query(MEMBER_SQL, ['existing-user', 'existing-team', 100])).rows[0].active_session, false);
    assert.equal((await db.query(CLIENT_SQL, ['pursuit:fixture'])).rows.length, 1); assert.deepEqual((await db.query(CLIENT_SQL, ['foreign'])).rows, []);
    assert.equal(Number((await db.query(FEEDBACK_SCOPE_SQL)).rows[0].unscoped), 0);
    await db.exec(`insert into seeds values('review:null',null),('review:empty','{}'),('ordinary','{"source":"review-player","client":"pursuit:fixture"}'),('review:valid','{"client":"pursuit:fixture","database":"fixture_client"}'),('unrelated',null)`);
    assert.equal(Number((await db.query(FEEDBACK_SCOPE_SQL)).rows[0].unscoped), 3, 'null and malformed review provenance are not silently hidden');
    assert.equal(own[0].tls_active, null, 'this PGlite fixture is not falsely presented as an actual verified TLS connection');
  } finally { await db.close(); }
});

test('immutable actual wire observations must bind the source, current user, positive routes and denial', () => {
  assert.equal(checkObservation(observations(), context(), Date.parse(NOW)).candidate_denied, true);
  for (const mutate of [v => v.observed_at = '2026-12-13T01:54:59Z', v => v.player_commit = '0'.repeat(40), v => v.origin = 'https://foreign.invalid',
    v => v.checks[0].status = 302, v => v.checks[0].headers['x-review-client-access-account'] = '0'.repeat(64),
    v => v.checks[1].headers['x-review-player-source'] = '0'.repeat(64), v => v.checks[1].headers['x-review-client-access-binding'] = '0'.repeat(64),
    v => v.checks[1].status = 404, v => v.checks[1].headers['x-review-client-access-check'] = undefined,
    v => v.checks[1].headers.authorization = 'not accepted', v => v.checks[1].url += '&__review_client_access_check=1',
    v => v.checks[2].status = 200, v => v.checks[2].url = `${context().origin}/invented?__review_client_access_check=1`,
    v => v.checks[2].headers['x-review-client-access-check'] = 'passed', v => v.checks[2].kind = 'team-member']) {
    const value = observations(); mutate(value); assert.throws(() => checkObservation(value, context(), Date.parse(NOW)));
  }
  const resource = observations(); resource.checks[2] = { ...resource.checks[2], status: 404,
    url: `${context().origin}/tile.mp4?piece=actual-other-piece&head=1f:${'4'.repeat(64)}&__review_client_access_check=1`,
    headers: { ...resource.checks[2].headers, 'x-review-client-access-check': 'passed', 'x-review-client-access-decision': 'client-version-excluded' } };
  assert.equal(checkObservation(resource, context(), Date.parse(NOW)).candidate_denied, true);
  assert.equal(checkObservation(resource, context(), Date.parse(NOW)).foreign_asset_existence_verified, false);
  resource.checks[2].headers['x-review-client-access-decision'] = 'membership-admitted';
  assert.throws(() => checkObservation(resource, context(), Date.parse(NOW)), /generic missing resource/);
});

test('contract needs no account, credential, membership read or native dependency', async () => {
  const result = await runClientAccess({ operation: 'contract' }, new Proxy({}, { get() { throw new Error('No native call'); } }));
  assert.equal(result.contract, true); assert.equal(result.submitted, false); assert.equal(result.verified_live, false);
});

test('stage make, plan and differences use the actual existing owner and do not answer or rewrite the original workflow', async () => {
  const f = fixture(), originalState = structuredClone(f.state.context);
  assert.equal((await runClientAccess(f.given, f.deps)).outcome, 'made');
  assert.deepEqual((await runClientAccess({ ...f.given, operation: 'plan', ...f.made }, f.deps)).plan, plan());
  assert.equal((await runClientAccess({ ...f.given, operation: 'differences', ...f.made }, f.deps)).outcome, 'differences-read');
  assert.deepEqual(f.calls.map(c => c.operation), ['make', 'plan', 'differences']); assert.deepEqual(f.state.context, originalState);
});

test('a stale claim, foreign actor, stale snapshot or stopped original run refuses before the row owner', async () => {
  for (const mutate of [f => f.state.claim.taken_at = NOW, f => f.state.claim.taken_by = 'ai:foreign', f => f.state.claim.live.seen_at = '2026-12-12T00:00:00Z',
    f => f.state.context.snapshot = `1f:${'0'.repeat(64)}`, f => f.state.context.cancelled = { reason: 'stop' }]) {
    const f = fixture(); mutate(f); await assert.rejects(runClientAccess(f.given, f.deps)); assert.equal(f.calls.length, 0);
  }
});

test('no stage or activation owner call can substitute invented membership or claimed observation', async () => {
  for (const phase of ['stage', 'activate']) {
    const f = fixture(phase); f.state.metadata.member = [];
    await assert.rejects(runClientAccess(f.given, f.deps), /metadata/); assert.equal(f.calls.length, 0);
  }
  const f = fixture('activate'); f.state.observations.checks[1].status = 500;
  await assert.rejects(runClientAccess(f.given, f.deps), /candidate/); assert.equal(f.calls.length, 0);
});

test('apply retains original request, plan, booking and real window requirements in both phases', async () => {
  for (const phase of ['stage', 'activate']) for (const mutate of [f => f.apply.request_sha256 = '0'.repeat(64),
    f => f.state.context.answers.selected['make-the-request'].answer.request_file = '/stale/request',
    f => f.state.context.answers.selected['plan-the-apply'].answer.restarted = ['peer.service'],
    f => f.state.context.answers.selected['read-the-booking-activity'].answer.read_at = '2026-12-13T01:54:59Z',
    f => f.apply.window_go_from = 'invented-window-owner']) {
    const f = fixture(phase); mutate(f); await assert.rejects(runClientAccess(f.apply, f.deps)); assert.equal(f.calls.filter(call => call.operation === 'apply').length, 0);
  }
});

test('membership or observation changing while planning refuses immediately before apply', async () => {
  for (const mutate of [f => f.state.metadata.member[0].active_session = false, f => f.state.observations.player_commit = '0'.repeat(40), f => f.state.claim.taken_at = NOW]) {
    const f = fixture('activate'); f.state.afterPlan = () => mutate(f);
    await assert.rejects(runClientAccess(f.apply, f.deps)); assert.deepEqual(f.calls.map(call => call.operation), ['plan']);
  }
});

test('a claim changed during the final metadata, Files or journal await never reaches the held apply', async () => {
  for (const where of ['metadata', 'Files', 'journal']) {
    const f = fixture('activate'), change = () => { f.state.claim.taken_by = f.state.claim.actor = 'ai:other'; f.state.claim.taken_at = NOW; };
    if (where === 'metadata') f.state.duringFinalProof = change;
    else {
      const key = where === 'Files' ? 'readVerification' : 'readJournal', original = f.deps[key]; let reads = 0;
      f.deps[key] = async (...args) => { if (++reads === 2) change(); return original(...args); };
    }
    await assert.rejects(runClientAccess(f.apply, f.deps), /claimant/);
    assert.deepEqual(f.calls.map(call => call.operation), ['plan']);
  }
});

test('a final authority read cannot extend the membership freshness window', async () => {
  const f = fixture('activate'), readContext = f.deps.readContext; let reads = 0;
  f.deps.readContext = async (...args) => { if (++reads === 2) f.state.elapsed = 61000; return readContext(...args); };
  await assert.rejects(runClientAccess(f.apply, f.deps), /outlasted/); assert.deepEqual(f.calls.map(call => call.operation), ['plan']);
});

test('a claim changed while the final original context is read is rechecked before apply', async () => {
  const f = fixture('activate'), readContext = f.deps.readContext; let reads = 0;
  f.deps.readContext = async (...args) => { if (++reads === 2) f.state.claim.taken_by = 'ai:other'; return readContext(...args); };
  await assert.rejects(runClientAccess(f.apply, f.deps), /claimant/); assert.deepEqual(f.calls.map(call => call.operation), ['plan']);
});

test('a forged or stale made preimage cannot select another credential or journal host before current row validation', async () => {
  const f = fixture('activate'), forged = structuredClone(f.request);
  forged.edits.find(edit => edit.at === 'address').from = forged.edits.find(edit => edit.at === 'address').to = '198.51.100.7';
  forged.edits.at(-1).from.units[1].credentials[0].vault_key = 'another-store'; forged.edits.at(-1).to.units[1].credentials[0].vault_key = 'another-store';
  const bytes = Buffer.from(json(forged)); f.deps.readRequest = async () => bytes; f.apply.request_sha256 = hash(bytes);
  await assert.rejects(runClientAccess(f.apply, f.deps), /actual current row/); assert.equal(f.state.reads, 0); assert.deepEqual(f.calls, []);
});

test('caller-created observations cannot qualify without every matching receipt from the current service invocation', async () => {
  const f = fixture('activate'); f.state.journal.entries = [];
  await assert.rejects(runClientAccess(f.apply, f.deps), /journal does not hold/); assert.deepEqual(f.calls, []);
});

test('service receipt matching refuses replay, foreign metadata, forged status and duplicate or malformed records', () => {
  const ctx = context(), observed = observations();
  assert.equal(checkJournal(observed, ctx, journalFor(), Date.parse(NOW)).source, 'systemd-journal');
  for (const mutate of [v => v.invocation = 'b'.repeat(32), v => v.entries[0]._SYSTEMD_UNIT = 'foreign.service', v => v.entries[0]._PID = '124',
    v => v.entries[0]._TRANSPORT = 'syslog', v => v.entries[0].__CURSOR = '', v => v.entries[0].__REALTIME_TIMESTAMP = String((Date.parse(NOW) - 300001) * 1000),
    v => v.entries.push(structuredClone(v.entries[0])), v => v.entries[0].MESSAGE = 'not a receipt', v => v.entries[0].MESSAGE = [v.entries[0].MESSAGE],
    v => v.entries[0].MESSAGE = v.entries[0].MESSAGE.replace('"mode":"staged"', '"mode":"active"'),
    v => v.entries[0].MESSAGE = v.entries[0].MESSAGE.replace('"status":200', '"status":302'),
    v => v.entries[0].MESSAGE = v.entries[0].MESSAGE.replace(ctx.player_sha256, '0'.repeat(64)),
    v => v.entries[0].MESSAGE = v.entries[0].MESSAGE.replace(ctx.evidence_sha256, '0'.repeat(64)),
    v => v.entries[0].MESSAGE = v.entries[0].MESSAGE.replace(ctx.admission_sha256, '0'.repeat(64)),
    v => v.entries[0].MESSAGE = v.entries[0].MESSAGE.replace(ctx.binding_sha256, '0'.repeat(64)),
    v => v.entries[0].MESSAGE = v.entries[0].MESSAGE.replace(hash(ctx.user_id), '0'.repeat(64))]) {
    const journal = journalFor(); mutate(journal); assert.throws(() => checkJournal(observed, ctx, journal, Date.parse(NOW)));
  }
});

test('the fixed journal owner reads only the configured unit and current invocation and detects a restart', async () => {
  const ctx = context(), calls = [], state = `Id=${ctx.player_unit}\nLoadState=loaded\nActiveState=active\nSubState=running\nMainPID=123\nInvocationID=${'a'.repeat(32)}\nNeedDaemonReload=no\nJob=\n`;
  const machines = { [ctx.computer_address]: { ssh: { identity_file: '/fixture/key', known_hosts: '/fixture/known' } } };
  const read = async changed => {
    let states = 0;
    return readPlayerJournal(ctx, { machines, now: () => Date.parse(NOW), run: async (machine, command) => {
      calls.push({ machine, command });
      if (command.startsWith('systemctl')) return ++states === 2 && changed ? state.replace('a'.repeat(32), 'b'.repeat(32)) : state;
      return journalFor().entries.map(value => JSON.stringify(value)).join('\n');
    } });
  };
  assert.equal((await read(false)).entries.length, 3);
  assert.deepEqual(calls[0].machine, { address: ctx.computer_address, ssh: machines[ctx.computer_address].ssh });
  assert.match(calls[1].command, /--lines=1000 --since=@/); assert.match(calls[1].command, /--output=json/); assert.match(calls[1].command, /_SYSTEMD_INVOCATION_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa _PID=123$/);
  assert.equal(calls.some(call => /\||-o cat|--follow/.test(call.command)), false);
  await assert.rejects(read(true), /restarted or changed/);
  await assert.rejects(readPlayerJournal(ctx, { machines: {}, run() { throw new Error('must not run'); } }), /configured host/);
});

test('bounded journal transport kills oversized or stalled SSH reads and never returns a partial success', async () => {
  for (const scenario of ['large', 'stalled']) {
    let killed = 0;
    const spawnImpl = () => {
      const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
      child.kill = signal => { assert.equal(signal, 'SIGKILL'); killed++; queueMicrotask(() => child.emit('close', null)); return true; };
      if (scenario === 'large') queueMicrotask(() => child.stdout.write('too many bytes'));
      return child;
    };
    const owner = async (_machine, _command, _input, spawnChild) => new Promise(resolve => {
      const child = spawnChild('ssh', [], {}); child.once('close', () => resolve('partial'));
    });
    await assert.rejects(boundedJournalRead({}, 'fixed command', owner, spawnImpl, { milliseconds: 10, most: 5 }), /bounded result/);
    assert.equal(killed, 1);
  }
});

test('both phases invoke a matching original held apply once and still require actual product readback', async () => {
  for (const phase of ['stage', 'activate']) {
    const f = fixture(phase), before = structuredClone(f.state.context), result = await runClientAccess(f.apply, f.deps);
    assert.equal(result.outcome, `${phase}-owner-completed`); assert.equal(result.submitted, true); assert.equal(result.verified_live, false);
    assert.equal(f.state.reads, 2); assert.deepEqual(f.calls.map(call => call.operation), ['plan', 'apply']); assert.deepEqual(f.state.context, before);
  }
});

test('a changed plan stops without apply; uncertain, partial or failed owner receipts are never retried', async () => {
  const planned = fixture(); planned.state.plan.written.push('/unrelated');
  assert.equal((await runClientAccess(planned.apply, planned.deps)).outcome, 'plan-changed'); assert.deepEqual(planned.calls.map(call => call.operation), ['plan']);
  for (const mutate of [f => f.state.throwApply = true, f => f.state.result = { exit: 0 }, f => delete f.state.result.receipt.apply_exit,
    f => f.state.result.receipt.probe.failed = 1, f => f.state.result.receipt.apply_outcome = 'row_hold_lost_after_effects']) {
    const f = fixture('activate'); mutate(f); const answer = await runClientAccess(f.apply, f.deps);
    assert.equal(answer.outcome, 'owner-needs-readback'); assert.equal(answer.verified_live, false); assert.equal(f.calls.filter(call => call.operation === 'apply').length, 1);
  }
});

test('the mounted read uses only the configured account owner, exact holder, fixed parameterized SQL and verify-full', async () => {
  const calls = [], ctx = context(), rows = metadata().member;
  const run = (command, args, options) => {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
    let supplied = ''; child.stdin.on('data', bytes => supplied += bytes); child.stdin.on('finish', () => {
      calls.push({ command, args, options, input: JSON.parse(supplied) }); child.stdout.end(JSON.stringify({ structuredContent: { exit_code: 0, result: { rows } } })); child.emit('close', 0);
    }); return child;
  };
  assert.deepEqual(await mountedAuthRows(['/fixture/trillion', 'one'], 'actual-fixture-holder', ctx, run), rows);
  assert.deepEqual(calls[0].args, ['one', 'tools:run', '-', '--pin', 'actual-fixture-holder', '--json', '--timeout', '30']);
  assert.equal(calls[0].options.shell, false); assert.equal(calls[0].input.input.credential_name, 'existing-store-name');
  assert.equal(calls[0].input.input.tls, 'verify-full'); assert.equal(calls[0].input.input.sql, MEMBER_SQL);
  assert.deepEqual(calls[0].input.input.params, ['existing-user', 'existing-team', 100]); assert.equal(calls.length, 1);
});

test('mounted read refuses missing configuration, failed or truncated owner receipt without retry or stderr disclosure', async () => {
  await assert.rejects(mountedAuthRows([], 'holder', context()), /existing native account command/);
  for (const result of [{ exit_code: 1, result: { rows: [] } }, { exit_code: 0, result: {} }, { error: 'credential denied' }]) {
    let called = 0;
    const run = () => {
      called++; const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
      child.stdin.on('finish', () => { child.stderr.end('private detail must not appear'); child.stdout.end(JSON.stringify(result)); child.emit('close', 0); }); return child;
    };
    await assert.rejects(mountedAuthRows(['/fixture/trillion'], 'holder', context(), run), error => /complete membership read/.test(error.message) && !error.message.includes('private detail'));
    assert.equal(called, 1);
  }
});

test('source reads are fixed to the exact published owner files and refuse caller paths or absent bytes', async () => {
  const calls = [], fake = async (...args) => { calls.push(args); return { ok: true, arrayBuffer: async () => Buffer.from('fixture') }; };
  assert.equal(Buffer.from(await publishedSource('d'.repeat(40), 'tools/play-an-edit-from-its-recipe/do-work/play-an-edit.mjs', fake)).toString(), 'fixture');
  assert.equal(calls[0][0], `https://raw.githubusercontent.com/Trillion-X/trillion-workshop/${'d'.repeat(40)}/tools/play-an-edit-from-its-recipe/do-work/play-an-edit.mjs`);
  assert.equal(calls[0][1].redirect, 'error');
  await assert.rejects(publishedSource('main', 'tools/play-an-edit-from-its-recipe/do-work/play-an-edit.mjs', fake));
  await assert.rejects(publishedSource('d'.repeat(40), '../../private', fake));
  await assert.rejects(publishedSource('d'.repeat(40), 'tools/better-auth-official/settings.json', async () => ({ ok: false })), /could not be read/);
  assert.equal(calls.length, 1);
});
