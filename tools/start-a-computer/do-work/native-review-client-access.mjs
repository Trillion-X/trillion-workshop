// Fixed two-phase client access through the existing computer-row owner.
// Membership remains in Better Auth. This entry neither creates a session/team
// nor removes the existing email admission while replacement access is checked.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { checkInput as checkConfigurationInput, checkClaim, checkOriginal, checkApplyContinuation, realDependencies as configurationDependencies } from './native-review-configuration.mjs';
import { planProjection, ownerCompleted, nativeTargets } from './native-engine-build.mjs';
import { ACCESS_CHECK_MARKER, ACCESS_EVIDENCE_PREFIX, ACCESS_EVIDENCE_PROTOCOL, admissionIdentity, evidenceTarget } from '../../play-an-edit-from-its-recipe/read-data/client-access-evidence.mjs';

const PROTOCOL = 'native-review-client-access/1';
const REPOSITORY = 'https://github.com/Trillion-X/trillion-workshop.git';
const PLAYER = 'tools/play-an-edit-from-its-recipe/do-work/play-an-edit.mjs';
const SETTINGS = 'tools/better-auth-official/settings.json';
const EVIDENCE = 'tools/play-an-edit-from-its-recipe/read-data/client-access-evidence.mjs';
const MARKER = ACCESS_CHECK_MARKER;
const COMMIT = /^[0-9a-f]{40}$/;
const IDENTITY = /^1f:[0-9a-f]{64}$/;
const DATABASE = /^[a-z_][a-z0-9_]{0,62}$/;
const HASH = /^[0-9a-f]{64}$/;
const ROUTING = ['name', 'address', 'os', 'arch', 'libc', '_what'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, most = 512) => typeof value === 'string' && value === value.trim() && value.length > 0 && value.length <= most && !/[\0\r\n]/.test(value);
const sha = value => createHash('sha256').update(value).digest('hex');
const json = value => `${JSON.stringify(value, null, 1)}\n`;
const refuse = words => { throw new Error(words); };
function only(value, fields, name) {
  if (!object(value) || Object.keys(value).some(key => !fields.includes(key))) refuse(`${name} contains an unsupported field.`);
}
function sharedInput(input) {
  const { phase, binding, sign_in, auth_holder, verification_file, player, ...common } = input;
  return { ...common, player: { unit: player?.unit, commit: player?.source_commit } };
}
export function checkClientInput(input) {
  only(input, ['operation', 'computer', 'computer_name', 'actor', 'workshop_commit', 'targets_file', 'request_file', 'request_sha256', 'expected_plan_sha256', 'window_go_from', 'original', 'phase', 'player', 'sign_in', 'auth_holder', 'binding', 'verification_file'], 'The client access request');
  if (input.operation === 'contract') {
    if (Object.keys(input).some(key => !['operation', 'computer'].includes(key))) refuse('Contract takes no deployment input.');
    return input;
  }
  if (!['make', 'plan', 'differences', 'apply'].includes(input.operation) || !['stage', 'activate'].includes(input.phase)) refuse('Name make, plan, differences or apply, and stage or activate.');
  only(input.player, ['unit', 'source_commit'], 'player');
  only(input.sign_in, ['unit', 'source_commit'], 'sign_in');
  if (!text(input.sign_in.unit, 180) || !COMMIT.test(input.sign_in.source_commit ?? '') || input.sign_in.unit === input.player.unit) refuse('Name the separate existing sign-in unit and its exact source pin.');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(input.auth_holder ?? '')) refuse('auth_holder must name the actual authorized holder for the installed verified-TLS SQL tool.');
  only(input.binding, ['client', 'database', 'team', 'user_id'], 'binding');
  if (![input.binding.client, input.binding.team, input.binding.user_id].every(value => text(value)) || !DATABASE.test(input.binding.database ?? '')) refuse('The binding needs exact actual client, database, team and verified user ids.');
  if (input.phase === 'activate' ? !IDENTITY.test(input.verification_file ?? '') : input.verification_file !== undefined) refuse('Only activation consumes the immutable actual staged HTTP observations.');
  checkConfigurationInput(sharedInput(input));
  return input;
}

function unitOf(row, name) {
  const found = Array.isArray(row.runs?.units) ? row.runs.units.filter(unit => unit.unit === name) : [];
  if (found.length !== 1 || found[0].repository !== REPOSITORY) refuse('The existing pinned Workshop service was not found uniquely.');
  return found[0];
}
function argumentsOf(value) {
  if (typeof value !== 'string' || value.length > 65536 || /[\0\r\n"'\\]/.test(value)) refuse('The existing owner arguments must be unquoted single-line words.');
  const words = value.trim().split(/\s+/), found = new Map();
  for (let at = 0; at < words.length; at += 2) {
    if (!/^--[a-z][a-z-]*$/.test(words[at]) || !words[at + 1] || words[at + 1].startsWith('--') || found.has(words[at])) refuse('The existing player arguments are ambiguous.');
    found.set(words[at], words[at + 1]);
  }
  return found;
}
function laid(under, over) {
  const out = { ...under };
  for (const [key, value] of Object.entries(over)) out[key] = object(value) && object(under[key]) ? laid(under[key], value) : value;
  return out;
}
export function bindingContext(row, input, source) {
  if (!object(row) || row.name !== input.computer_name || row.os !== 'linux' || row.arch !== 'x86_64' || row.libc !== 'gnu'
      || !ROUTING.every(key => Object.hasOwn(row, key)) || !COMMIT.test(row.runs?.rendered_from_workshop ?? '')) refuse('The complete current Linux computer row is required.');
  const player = unitOf(row, input.player.unit), auth = unitOf(row, input.sign_in.unit);
  if (player.program !== PLAYER || player.workshop_commit !== input.player.source_commit
      || auth.tool_folder !== 'tools/better-auth-official' || auth.template !== 'tools/better-auth-official/on-a-computer/serve-better-auth.service'
      || auth.workshop_commit !== input.sign_in.source_commit) refuse('The actual source-bound player and sign-in owners changed.');
  if (!source || source.player_commit !== player.workshop_commit || source.auth_commit !== auth.workshop_commit || !HASH.test(source.player_sha256 ?? '')
      || !HASH.test(source.evidence_sha256 ?? '') || !object(source.auth_defaults)) refuse('The exact published owner source was not read.');
  const args = argumentsOf(player.arguments), settings = laid(source.auth_defaults, auth.settings ?? {});
  const issuer = settings.issuer, audience = settings.audience;
  let origin; try { origin = new URL(issuer); } catch { refuse('The existing sign-in issuer is not an HTTPS origin.'); }
  if (origin.protocol !== 'https:' || origin.origin !== issuer || args.get('--pass-issuer') !== issuer || args.get('--pass-audience') !== audience
      || args.get('--pass-keys') !== `${issuer}/api/auth/jwks` || args.has('--person-header')) refuse('The existing signed identity boundary must stay exact.');
  const admitted = (args.get('--pass-admit') ?? '').split(',');
  if (!admitted.length || admitted.some(email => !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(email))) refuse('Staging and activation preserve the existing nonempty verified-email admission list.');
  if (args.get('--database') !== input.binding.database || !text(args.get('--piece')) || !DATABASE.test(args.get('--feedback-database') ?? '')) refuse('The actual player must name this client database, piece and feedback store.');
  if (!object(settings.teams) || !text(settings.teams.claim, 200) || !Number.isInteger(settings.teams.most) || settings.teams.most < 1 || settings.teams.most > 1000
      || (settings.teams.everyone !== undefined && (!Array.isArray(settings.teams.everyone) || settings.teams.everyone.length !== 0))) refuse('Use the existing real-membership team claim; no everyone grant or new defaults are admitted.');
  const mounts = auth.credentials?.filter(credential => credential.env === 'BETTER_AUTH_STORE_CONNECTION') ?? [];
  if (mounts.length !== 1 || !/^[A-Za-z0-9_.:-]{1,128}$/.test(mounts[0].vault_key ?? '')) refuse('The declared sign-in store has no unique held credential name.');
  const faces = args.get('--faces');
  if (!faces || !isAbsolute(faces) || !/^\/[A-Za-z0-9._/-]+$/.test(faces) || faces.split('/').includes('..') || !Array.isArray(player.files) || player.files.filter(file => file.path === faces).length !== 1) refuse('The existing owned player configuration folder was not proved.');
  const path = join(dirname(faces), 'client-access.json');
  if ((row.runs.machine?.files ?? []).some(file => file.path === path) || row.runs.units.some(unit => unit !== player && unit.files?.some(file => file.path === path))) refuse('Another declared owner already names the client binding path.');
  const binding = { client: input.binding.client, database: input.binding.database, team: input.binding.team, team_claim: settings.teams.claim };
  const file = { path, mode: '0644', text: `${JSON.stringify(binding, null, 2)}\n` };
  const existing = (player.files ?? []).filter(item => item.path === path);
  if (existing.length > 1 || (existing.length && !isDeepStrictEqual(existing[0], file))) refuse('A different binding or file policy already occupies the owned path.');
  if (args.has('--client-access')) refuse('Client access is already active; read back its existing operation instead of staging or reactivating it.');
  if (args.has('--staged-client-access') && (args.get('--staged-client-access') !== path || existing.length !== 1)) refuse('The current staged argument does not name this exact declared binding.');
  if (input.phase === 'activate' && (!args.has('--staged-client-access') || existing.length !== 1)) refuse('Activation requires the same already-staged binding and source.');
  return { binding, binding_sha256: sha(JSON.stringify(binding)), file, credential_name: mounts[0].vault_key, origin: issuer,
    admitted, user_id: input.binding.user_id, most: settings.teams.most, piece: args.get('--piece'), feedback_database: args.get('--feedback-database'),
    player_sha256: source.player_sha256, evidence_sha256: source.evidence_sha256, player_commit: player.workshop_commit, auth_commit: auth.workshop_commit,
    admission_sha256: admissionIdentity({ keys: args.get('--pass-keys'), issuer, audience, admit: admitted, teamClaim: settings.teams.claim }),
    computer_address: row.address, player_unit: player.unit };
}

export const CLIENT_SQL = `select i.client_key,i.is_test,f.kind,f.status,f.value from public.client_intake i
 join public.client_facts f on f.client_key=i.client_key where i.client_key=$1 and f.kind='pursuit-databases'`;
export const FEEDBACK_SCOPE_SQL = `select count(*) as unscoped from public.seeds where
 (id like 'review:%' or came_from->>'source'='review-player') and
 (nullif(came_from->>'client','') is null or nullif(came_from->>'database','') is null)`;
export const MEMBER_SQL = `select clock_timestamp() as read_at,current_database() as auth_database,
 (select ssl from pg_stat_ssl where pid=pg_backend_pid()) as tls_active,
 u.id as user_id,u.email,u."emailVerified" as email_verified,o.id as organization_id,m.role as organization_role,t.id as team_id,
 exists(select 1 from "session" s where s."userId"=u.id and s."expiresAt">clock_timestamp()) as active_session,
 exists(select 1 from (select own."teamId" from "teamMember" own where own."userId"=u.id order by own."createdAt" desc limit $3) carried where carried."teamId"=t.id) as carried
 from "user" u join "teamMember" tm on tm."userId"=u.id join team t on t.id=tm."teamId"
 join organization o on o.id=t."organizationId" join member m on m."organizationId"=o.id and m."userId"=u.id
 where u.id=$1 and t.id=$2`;
export function checkMembership(observed, context, now = Date.now()) {
  const { client, feedback, member } = observed ?? {};
  const mapping = new RegExp(`(^|[^A-Za-z0-9_])${context.binding.database}([^A-Za-z0-9_]|$)`);
  if (!Array.isArray(client) || client.length !== 1 || client[0].client_key !== context.binding.client || client[0].is_test !== false
      || client[0].kind !== 'pursuit-databases' || client[0].status !== 'yes' || typeof client[0].value !== 'string' || !mapping.test(client[0].value)) refuse('The canonical client owner does not prove this database association.');
  if (!Array.isArray(feedback) || feedback.length !== 1 || String(feedback[0].unscoped) !== '0') refuse('Unscoped review history must be resolved through its original owner before staging.');
  const row = Array.isArray(member) && member.length === 1 ? member[0] : null;
  const at = Date.parse(row?.read_at ?? '');
  if (!row || row.tls_active !== true || row.user_id !== context.user_id || row.team_id !== context.binding.team || row.email_verified !== true
      || row.active_session !== true || row.carried !== true || !text(row.organization_id) || !String(row.organization_role).split(',').map(word => word.trim()).includes('owner')
      || typeof row.email !== 'string' || !context.admitted.map(email => email.toLowerCase()).includes(row.email.toLowerCase())
      || !Number.isFinite(at) || at > now + 1000 || now - at > 60000) refuse('Fresh verified-TLS metadata must prove the real admitted owner, live session, organization ownership and carried team membership.');
  return { read_at: row.read_at, auth_database: row.auth_database, tls: 'verify-full', user_id: row.user_id, organization_id: row.organization_id, team_id: row.team_id,
    email_verified: true, active_session: true, carried: true, client: context.binding.client, database: context.binding.database };
}

export function checkObservation(value, context, now = Date.now()) {
  only(value, ['protocol', 'observed_at', 'origin', 'user_id', 'player_commit', 'checks'], 'The immutable observation');
  const at = Date.parse(value.observed_at ?? '');
  if (value.protocol !== 'review-client-access-stage-observation/1' || value.origin !== context.origin || value.user_id !== context.user_id
      || value.player_commit !== context.player_commit || !Number.isFinite(at) || at > now + 1000 || now - at > 300000 || !Array.isArray(value.checks) || value.checks.length !== 3) refuse('The actual staged observation is stale or names another source, origin or account.');
  const kinds = new Set(), receipts = new Set();
  for (const check of value.checks) {
    only(check, ['kind', 'method', 'url', 'status', 'headers'], 'Each HTTP observation');
    only(check.headers, ['x-review-client-access-mode', 'x-review-client-access-binding', 'x-review-player-source', 'x-review-client-access-account', 'x-review-client-access-check',
      'x-review-client-access-evidence-source', 'x-review-client-access-gate', 'x-review-client-access-decision', 'x-review-client-access-receipt'], 'The selected response headers');
    let url; try { url = new URL(check.url); } catch { refuse('The observation needs the actual HTTPS request URL.'); }
    if (url.origin !== context.origin || url.username || url.password || url.hash || check.method !== 'GET' || kinds.has(check.kind)
        || check.headers['x-review-client-access-mode'] !== 'staged' || check.headers['x-review-client-access-binding'] !== context.binding_sha256
        || check.headers['x-review-player-source'] !== context.player_sha256 || check.headers['x-review-client-access-evidence-source'] !== context.evidence_sha256
        || check.headers['x-review-client-access-gate'] !== context.admission_sha256 || !HASH.test(check.headers['x-review-client-access-account'] ?? '')
        || !/^[0-9a-f]{32}$/.test(check.headers['x-review-client-access-receipt'] ?? '') || receipts.has(check.headers['x-review-client-access-receipt'])
        || !evidenceTarget(url, check.method)) refuse('The HTTP observation is not bound to this staged source and configuration.');
    receipts.add(check.headers['x-review-client-access-receipt']);
    kinds.add(check.kind);
    const owner = check.headers['x-review-client-access-account'] === sha(context.user_id);
    const marked = url.searchParams.getAll(MARKER).length === 1 && url.searchParams.get(MARKER) === '1';
    if (check.kind === 'old-owner') {
      if (!owner || check.status !== 200 || url.pathname !== '/' || url.search || check.headers['x-review-client-access-check'] !== undefined
          || check.headers['x-review-client-access-decision'] !== 'email-admitted') refuse('The actual unchanged owner route must still open during staging.');
    } else if (check.kind === 'team-member') {
      if (!owner || check.status !== 200 || !marked || url.pathname !== '/plan.json' || url.searchParams.get('piece') !== context.piece || check.headers['x-review-client-access-check'] !== 'passed'
          || check.headers['x-review-client-access-decision'] !== 'membership-admitted') refuse('The actual team-bound candidate must open its real configured piece.');
    } else if (check.kind === 'denied') {
      if (!marked || ![403, 404].includes(check.status)) refuse('Keep a real denied candidate request, not a claimed verdict.');
      if (check.status === 403 && (url.pathname !== '/plan.json' || url.searchParams.get('piece') !== context.piece || check.headers['x-review-client-access-check'] !== undefined
          || check.headers['x-review-client-access-decision'] !== 'membership-denied')) refuse('A membership denial must name the real configured piece and cannot also say the membership check passed.');
      if (check.status === 404 && (!owner || check.headers['x-review-client-access-check'] !== 'passed' || url.pathname !== '/tile.mp4'
          || !text(url.searchParams.get('piece')) || url.searchParams.get('piece') === context.piece || !IDENTITY.test(url.searchParams.get('head') ?? '')
          || check.headers['x-review-client-access-decision'] !== 'client-version-excluded')) refuse('A scope denial needs the actual source-owned version exclusion; a generic missing resource is not evidence.');
    } else refuse('Keep exactly old-owner, team-member and denied observations.');
  }
  if (!['old-owner', 'team-member', 'denied'].every(kind => kinds.has(kind))) refuse('The staged positive and negative observations are incomplete.');
  return { observed_at: value.observed_at, source_sha256: context.player_sha256, evidence_sha256: context.evidence_sha256, admission_sha256: context.admission_sha256,
    binding_sha256: context.binding_sha256, old_owner: true, candidate_member: true, candidate_denied: true,
    denial: value.checks.find(check => check.kind === 'denied').headers['x-review-client-access-decision'], foreign_asset_existence_verified: false };
}

export function checkJournal(observation, context, journal, now = Date.now()) {
  if (!object(journal) || journal.unit !== context.player_unit || !Number.isSafeInteger(journal.pid) || journal.pid <= 0
      || !/^(?!0{32}$)[0-9a-f]{32}$/.test(journal.invocation ?? '') || !Array.isArray(journal.entries) || journal.entries.length > 1000) refuse('The current configured player journal was not read.');
  const wanted = new Map(observation.checks.map(check => [check.headers['x-review-client-access-receipt'], check])), found = new Map();
  for (const row of journal.entries) {
    if (!object(row) || typeof row.MESSAGE !== 'string' || !row.MESSAGE.startsWith(ACCESS_EVIDENCE_PREFIX)) refuse('The selected journal output was incomplete or malformed.');
    let receipt; try { receipt = JSON.parse(row.MESSAGE.slice(ACCESS_EVIDENCE_PREFIX.length)); } catch { refuse('A player journal receipt is malformed.'); }
    if (!wanted.has(receipt?.receipt)) continue;
    only(receipt, ['protocol', 'receipt', 'finished_at', 'mode', 'binding_sha256', 'source_sha256', 'evidence_sha256', 'admission_sha256', 'account_sha256', 'method', 'target', 'status', 'decision'], 'The service-owned receipt');
    const check = wanted.get(receipt.receipt), finished = Date.parse(receipt.finished_at ?? '');
    const micros = /^[0-9]{1,20}$/.test(row.__REALTIME_TIMESTAMP ?? '') ? BigInt(row.__REALTIME_TIMESTAMP) : 0n;
    const received = Number(micros / 1000n), target = evidenceTarget(new URL(check.url), check.method);
    if (found.has(receipt.receipt) || receipt.protocol !== ACCESS_EVIDENCE_PROTOCOL || receipt.mode !== 'staged'
        || row._SYSTEMD_UNIT !== context.player_unit || row._SYSTEMD_INVOCATION_ID !== journal.invocation || row._PID !== String(journal.pid) || row._TRANSPORT !== 'stdout'
        || !text(row.__CURSOR, 4096) || !Number.isFinite(finished) || !Number.isSafeInteger(received) || Math.abs(received - finished) > 5000
        || received > now + 1000 || now - received > 300000 || finished > now + 1000 || now - finished > 300000
        || receipt.binding_sha256 !== context.binding_sha256 || receipt.source_sha256 !== context.player_sha256 || receipt.evidence_sha256 !== context.evidence_sha256
        || receipt.admission_sha256 !== context.admission_sha256 || receipt.account_sha256 !== check.headers['x-review-client-access-account']
        || receipt.method !== check.method || receipt.target !== target || receipt.status !== check.status || receipt.decision !== check.headers['x-review-client-access-decision']) refuse('The observed response has no matching fresh receipt from this actual player invocation.');
    found.set(receipt.receipt, { receipt: receipt.receipt, cursor: row.__CURSOR, received_at: new Date(received).toISOString(), finished_at: receipt.finished_at,
      method: receipt.method, target: receipt.target, status: receipt.status, decision: receipt.decision });
  }
  if (found.size !== wanted.size) refuse('The actual player journal does not hold every requested completed response.');
  return { source: 'systemd-journal', unit: journal.unit, pid: journal.pid, invocation: journal.invocation, checked_at: new Date(now).toISOString(), receipts: [...found.values()] };
}

// Reuse the original row owner's SSH transport, with a fixed read and bounded
// child lifetime/output. A timeout kills the child rather than leaving a raced
// read running. No command, host or raw SSH option is an input to this tool.
export async function boundedJournalRead(machine, command, owner, spawnImpl = spawn, { milliseconds = 30000, most = 4 * 1024 * 1024 } = {}) {
  let cut = false;
  const boundedSpawn = (program, args, options) => {
    if (program !== 'ssh') refuse('The existing journal owner must use its configured SSH transport.');
    const child = spawnImpl(program, args, options); let bytes = 0;
    const stop = () => { cut = true; child.kill('SIGKILL'); };
    const timer = setTimeout(stop, milliseconds);
    const count = chunk => { bytes += chunk.length; if (bytes > most) stop(); };
    child.stdout.on('data', count); child.stderr.on('data', count);
    child.once('close', () => clearTimeout(timer)); child.once('error', () => clearTimeout(timer));
    return child;
  };
  let out; try { out = await owner(machine, command, undefined, boundedSpawn); }
  catch { refuse('The configured player journal read did not return a complete result.'); }
  if (cut || typeof out !== 'string' || Buffer.byteLength(out) > most) refuse('The configured player journal read exceeded its bounded result.');
  return out;
}

export async function readPlayerJournal(context, { machines, run, now = Date.now }) {
  const selected = machines[context.computer_address];
  if (!selected?.ssh || !/^[A-Za-z0-9_.@-]{1,180}\.service$/.test(context.player_unit ?? '')) refuse('The current player has no original configured host/unit owner.');
  const machine = { address: context.computer_address, ssh: selected.ssh }, unit = `'${context.player_unit}'`;
  const stateCommand = `systemctl show -p Id -p LoadState -p ActiveState -p SubState -p MainPID -p InvocationID -p NeedDaemonReload -p Job ${unit}`;
  const stateOf = async () => {
    const out = await run(machine, stateCommand), values = {}, lines = out.trim().split('\n');
    for (const line of lines) {
      const at = line.indexOf('='), key = line.slice(0, at);
      if (at < 1 || Object.hasOwn(values, key)) refuse('The player process identity is incomplete or duplicated.');
      values[key] = line.slice(at + 1);
    }
    if (values.Id !== context.player_unit || values.LoadState !== 'loaded' || values.ActiveState !== 'active' || values.SubState !== 'running'
        || !/^[1-9][0-9]*$/.test(values.MainPID ?? '') || !Number.isSafeInteger(Number(values.MainPID))
        || !/^(?!0{32}$)[0-9a-f]{32}$/.test(values.InvocationID ?? '') || values.NeedDaemonReload !== 'no' || !['', '0'].includes(values.Job)) refuse('The configured player is not one stable current running invocation.');
    return values;
  };
  const before = await stateOf(), since = Math.floor((now() - 300000) / 1000);
  const command = `journalctl --no-pager --output=json --lines=1000 --since=@${since} --grep='^review-client-access-response/1 ' --output-fields=MESSAGE,_SYSTEMD_UNIT,_SYSTEMD_INVOCATION_ID,_PID,_TRANSPORT _SYSTEMD_UNIT=${context.player_unit} _SYSTEMD_INVOCATION_ID=${before.InvocationID} _PID=${before.MainPID}`;
  const output = await run(machine, command);
  if (Buffer.byteLength(output) > 4 * 1024 * 1024) refuse('The player journal output exceeds its fixed bound.');
  const entries = output.trim() ? output.trim().split('\n').map(line => { try { return JSON.parse(line); } catch { refuse('The player journal did not return complete JSON records.'); } }) : [];
  if (entries.length > 1000 || !isDeepStrictEqual(before, await stateOf())) refuse('The player restarted or changed while its journal was read.');
  return { unit: context.player_unit, pid: Number(before.MainPID), invocation: before.InvocationID, entries };
}

export function clientRequest(row, input, context) {
  const after = structuredClone(row.runs), player = after.units.find(unit => unit.unit === input.player.unit);
  if (!player.files.some(file => file.path === context.file.path)) player.files.push(structuredClone(context.file));
  if (input.phase === 'stage') {
    if (!argumentsOf(player.arguments).has('--staged-client-access')) player.arguments += `${/\s$/.test(player.arguments) ? '' : ' '}--staged-client-access ${context.file.path}`;
  } else player.arguments = player.arguments.replace(/(^|\s)--staged-client-access(?=\s)/, '$1--client-access');
  return { computer: input.computer_name, workshop_commit: input.workshop_commit,
    edits: [...ROUTING.map(at => ({ at, from: structuredClone(row[at]), to: structuredClone(row[at]) })), { at: 'runs', from: structuredClone(row.runs), to: after }] };
}
export function checkClientRequest(request, input, source) {
  only(request, ['computer', 'workshop_commit', 'edits'], 'The made request');
  if (request.computer !== input.computer_name || request.workshop_commit !== input.workshop_commit || !Array.isArray(request.edits) || request.edits.length !== ROUTING.length + 1) refuse('The made request names another computer, renderer or edit scope.');
  const before = {}, seen = new Set();
  for (const edit of request.edits) {
    only(edit, ['at', 'from', 'to'], 'The row edit');
    if (![...ROUTING, 'runs'].includes(edit.at) || seen.has(edit.at) || !Object.hasOwn(edit, 'from') || !Object.hasOwn(edit, 'to')) refuse('The whole row guard is incomplete or duplicated.');
    seen.add(edit.at); before[edit.at] = edit.from;
  }
  const context = bindingContext(before, input, source);
  if (!isDeepStrictEqual(request, clientRequest(before, input, context))) refuse('Only the exact binding file and staged/active flag may change; old admission and every other field are preserved.');
  return { before, context };
}
const publicOwner = value => { if (!object(value)) return null; const { changes, ...rest } = value; return rest; };
export async function runClientAccess(raw, deps) {
  const input = checkClientInput(raw);
  if (input.operation === 'contract') return { protocol: PROTOCOL, submitted: false, contract: true, phases: ['stage', 'activate'],
    owner: 'workflow:change-a-computer-row / apply-a-computer-row.mjs', membership: 'Actual Better Auth session, organization and team rows; this tool creates none.',
    preservation: 'Staged ordinary URLs retain the current email admission. Marked read-only requests test membership; activation requires actual positive and negative observations. The old pass-admit is never removed.', verified_live: false };
  const authority = async () => { const claim = checkClaim(await deps.readClaim(input), input); return { claim, context: checkOriginal(await deps.readContext(input), input, claim) }; };
  const initial = await authority(), session = await deps.prepare(input), source = await deps.readSources(input);
  const base = { protocol: PROTOCOL, operation: input.operation, phase: input.phase, submitted: false, computer: input.computer_name, workshop_commit: input.workshop_commit,
    actual_claim: initial.claim, original_snapshot: initial.context.snapshot, verified_live: false };
  let request, context;
  if (input.operation === 'make') {
    const row = await session.readRow(input.computer_name); context = bindingContext(row, input, source); request = clientRequest(row, input, context);
  } else {
    const bytes = await deps.readRequest(input.request_file);
    if (sha(bytes) !== input.request_sha256) refuse('The exact made request bytes changed.');
    request = JSON.parse(bytes); ({ context } = checkClientRequest(request, input, source));
    const row = await session.readRow(input.computer_name), actual = bindingContext(row, input, source);
    if (!isDeepStrictEqual(request, clientRequest(row, input, actual))) refuse('The made request is stale against the actual current row; no metadata or journal route was used.');
    context = actual;
  }
  const prove = async () => {
    const membership = checkMembership(await deps.readMembership(context, input), context, deps.now?.() ?? Date.now());
    let observation;
    if (input.phase === 'activate') {
      const bytes = await deps.readVerification(input.verification_file);
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > 65536) refuse('Files must hold the complete bounded staged observation.');
      const captured = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      observation = checkObservation(captured, context, deps.now?.() ?? Date.now());
      observation.journal = checkJournal(captured, context, await deps.readJournal(context, input), deps.now?.() ?? Date.now());
    }
    return { membership, ...(observation && { staged_observation: { ...observation, identity: input.verification_file } }) };
  };
  const proof = await prove();
  if (input.operation === 'make') {
    const made = await session.owner('make', request);
    if (made.exit !== 0 || !object(made.receipt)) return { ...base, ...proof, outcome: 'native-make-refused', owner: publicOwner(made.receipt), exit: made.exit, logs: made.logs };
    checkClientRequest(made.receipt, input, source);
    return { ...base, ...proof, outcome: 'made', ...await session.keepRequest(made.receipt), row_last_render: request.edits.at(-1).from.rendered_from_workshop,
      binding_sha256: context.binding_sha256, binding_file: context.file.path, player_source_sha256: context.player_sha256 };
  }
  if (input.operation === 'differences') {
    const read = await session.owner('differences', request);
    return { ...base, ...proof, outcome: read.exit === 0 && read.receipt?.read_only === true && Array.isArray(read.receipt.differences) ? 'differences-read' : 'differences-unconfirmed', owner: publicOwner(read.receipt), exit: read.exit, logs: read.logs };
  }
  const planned = await session.owner('plan', request);
  if (planned.exit !== 0) return { ...base, ...proof, outcome: 'native-plan-refused', owner: publicOwner(planned.receipt), exit: planned.exit, logs: planned.logs };
  const plan = planProjection(planned.receipt), planSha = sha(json(plan));
  if (input.operation === 'plan') return { ...base, ...proof, plan, plan_sha256: planSha, logs: planned.logs };
  if (planSha !== input.expected_plan_sha256) return { ...base, outcome: 'plan-changed', plan, plan_sha256: planSha, logs: planned.logs };
  const currentProof = await prove();
  const current = await authority();
  // Context is also an awaited read. Keep the actual claim as the final witness
  // before the synchronous guards and single normal owner invocation.
  current.claim = checkClaim(await deps.readClaim(input), input);
  checkApplyContinuation(current.context, input, current.claim, plan, request);
  const now = deps.now?.() ?? Date.now();
  if (now - Date.parse(currentProof.membership.read_at) > 60000 || (currentProof.staged_observation &&
      (now - Date.parse(currentProof.staged_observation.observed_at) > 300000 || currentProof.staged_observation.journal.receipts.some(receipt => now - Date.parse(receipt.received_at) > 300000)))) refuse('The final original authority read outlasted the required fresh access evidence.');
  let applied;
  try { applied = await session.owner('apply', request); }
  catch { return { ...base, ...currentProof, actual_claim: current.claim, submitted: null, outcome: 'owner-needs-readback', request_file: input.request_file, request_sha256: input.request_sha256, plan_sha256: planSha }; }
  return { ...base, ...currentProof, actual_claim: current.claim, submitted: true,
    outcome: ownerCompleted(applied, input) && applied.receipt.probe.failed === 0 ? `${input.phase}-owner-completed` : 'owner-needs-readback',
    exit: applied.exit, owner: publicOwner(applied.receipt), logs: applied.logs, request_sha256: input.request_sha256, plan_sha256: planSha,
    next: 'Read the actual signed-in product and preserve this original owner receipt. No task, workflow or verified-live outcome is completed by this entry.' };
}

function unwrapped(value) {
  for (let count = 0; count < 10; count++) {
    if (value?.structuredContent) { value = value.structuredContent; continue; }
    if (value?.result?.structuredContent) { value = value.result.structuredContent; continue; }
    if (value?.result?.exit_code !== undefined) { value = value.result; continue; }
    if (value?.content?.[0]?.type === 'text') { try { value = JSON.parse(value.content[0].text); continue; } catch {} }
    break;
  }
  return value;
}
export async function publishedSource(commit, path, fetcher = fetch) {
  if (!COMMIT.test(commit) || ![PLAYER, SETTINGS, EVIDENCE].includes(path)) refuse('Only the exact published player, evidence and sign-in settings source may be read.');
  const response = await fetcher(`https://raw.githubusercontent.com/Trillion-X/trillion-workshop/${commit}/${path}`, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) refuse('The exact published owner source could not be read.');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > 2 * 1024 * 1024) refuse('The published owner source exceeds its bound.');
  return bytes;
}
export async function mountedAuthRows(words, holder, context, run = spawn) {
  if (!Array.isArray(words) || !words.length || !isAbsolute(words[0]) || words.some(word => typeof word !== 'string' || !word || /[\0\r\n]/.test(word))) refuse('The SQL owner must name its existing native account command.');
  const request = { tool: 'tool:run-sql-in-my-database', input: { credential_name: context.credential_name, tls: 'verify-full', sql: MEMBER_SQL, params: [context.user_id, context.binding.team, context.most], statement_timeout_ms: 30000 } };
  return new Promise((resolve, reject) => {
    const child = run(words[0], [...words.slice(1), 'tools:run', '-', '--pin', holder, '--json', '--timeout', '30'], { shell: false, stdio: ['pipe', 'pipe', 'pipe'], timeout: 45000 });
    const chunks = []; let size = 0, tooLarge = false;
    child.stdout.on('data', bytes => { size += bytes.length; if (size <= 262144) chunks.push(bytes); else { tooLarge = true; child.kill(); } });
    child.stderr.on('data', () => {});
    child.once('error', () => reject(new Error('The declared mounted SQL owner did not start.')));
    child.once('close', code => {
      let response; try { response = unwrapped(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch {}
      if (code !== 0 || tooLarge || response?.exit_code !== 0 || !Array.isArray(response.result?.rows)) { reject(new Error('The mounted verified-TLS SQL owner did not return a complete membership read.')); return; }
      resolve(response.result.rows);
    });
    child.stdin.on('error', () => {}); child.stdin.end(JSON.stringify(request));
  });
}
export function realDependencies(source, home = userInfo().homedir, keptFolder) {
  const existing = configurationDependencies(source, home, keptFolder);
  return { ...existing,
    async readSources(input) {
      const [player, evidence, auth] = await Promise.all([publishedSource(input.player.source_commit, PLAYER), publishedSource(input.player.source_commit, EVIDENCE), publishedSource(input.sign_in.source_commit, SETTINGS)]);
      return { player_commit: input.player.source_commit, auth_commit: input.sign_in.source_commit, player_sha256: sha(player), evidence_sha256: sha(evidence), auth_defaults: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(auth)) };
    },
    async readMembership(context, input) {
      const sql = await import(pathToFileURL(join(source, 'tools/run-sql-in-my-database/do-work/sql-reader.mjs')).href);
      const workflow = await import(pathToFileURL(join(source, 'tools/workflows/read-data/workflow-rows.mjs')).href);
      const settings = JSON.parse(await readFile(sql.settingsPath(home), 'utf8'));
      const read = async (database, statement, params) => {
        const answer = await sql.askTheReader(sql.sqlReader(home), { database, sql: statement, params });
        if (answer.exit_code !== 0 || !Array.isArray(answer.result?.rows)) refuse('The existing canonical SQL owner did not return the required client/history metadata.');
        return answer.result.rows;
      };
      const [client, feedback, member] = await Promise.all([read(workflow.databaseOf(), CLIENT_SQL, [context.binding.client]),
        read(context.feedback_database, FEEDBACK_SCOPE_SQL, []), mountedAuthRows(settings.engine_operation_command, input.auth_holder, context)]);
      return { client, feedback, member };
    },
    async readVerification(identity) {
      const { keptBytesHere } = await import(pathToFileURL(join(source, 'tools/live-namespace/do-work/kept-bytes-on-this-computer.mjs')).href);
      return keptBytesHere().readBytes(identity);
    },
    async readJournal(context, input) {
      const sql = await import(pathToFileURL(join(source, 'tools/run-sql-in-my-database/do-work/sql-reader.mjs')).href);
      const { onMachine } = await import(pathToFileURL(join(source, 'tools/start-a-computer/do-work/start-a-computer.mjs')).href);
      const settings = JSON.parse(await readFile(sql.settingsPath(home), 'utf8')), targetData = JSON.parse(await readFile(input.targets_file, 'utf8'));
      const targets = nativeTargets(settings, targetData, input.actor, home);
      const machines = Object.fromEntries(Object.entries(targets.machines).map(([address, machine]) => [address, { ssh: Object.fromEntries(Object.entries(machine.ssh).map(([key, value]) => [key, value.replaceAll('{home}', home)])) }]));
      return readPlayerJournal(context, { machines, run: (machine, command) => boundedJournalRead(machine, command, onMachine) });
    },
  };
}
if (process.argv[1] && await realpath(process.argv[1]).catch(() => '') === await realpath(new URL(import.meta.url))) {
  try {
    let raw = ''; for await (const bytes of process.stdin) { raw += bytes; if (Buffer.byteLength(raw) > 32768) refuse('The typed client access request is too large.'); }
    const input = JSON.parse(raw), deps = input.operation === 'contract' ? {} : realDependencies(process.env.WORKSHOP_SOURCE, userInfo().homedir, process.argv[2]);
    process.stdout.write(JSON.stringify(await runClientAccess(input, deps)) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ protocol: PROTOCOL, outcome: 'refused-or-unconfirmed', submitted: null, error: String(error.message).slice(0, 1200) }) + '\n');
    process.exitCode = 1;
  }
}
