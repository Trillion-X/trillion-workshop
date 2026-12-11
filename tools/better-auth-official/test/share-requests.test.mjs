// tools/better-auth-official/test/share-requests.test.mjs
//
// Share requests and the owner's decision at /grants (share-requests.mjs): a member of a team asks the team's owner for one tool on
// one of the owner's computers; the owner sees it waiting and presses Allow, which keeps the grant at that computer through the one
// MCP tool of the door, with the owner's own session pass; or Refuse, which keeps nothing. The door is a stand-in MCP server on
// loopback that records each call and answers as told, so nothing reaches a real computer. Test addresses only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStore } from '../test-fixtures/embedded-store.mjs';
import { startStandInSender } from '../test-fixtures/stand-in-sender.mjs';
import { teamRequest, TEAM_ACTIONS } from '../web/teams-guide.ts';
import { SHARE_REQUEST_PATHS, grantLabel, keepCall } from '../share-requests.mjs';

const shipped = JSON.parse(readFileSync(new URL('../settings.json', import.meta.url), 'utf8'));
process.env.BETTER_AUTH_SECRET = 'a-scratch-secret-for-this-test-only-0123456789';
const { getMigrations } = await import('better-auth/db/migration');
const store = await startStore();
const sender = await startStandInSender();
process.env.CREDENTIALS_DIRECTORY = sender.credentials;

// The stand-in door: initialize answers a session id, tools/call is recorded with its bearer and answered by `door.answer`.
const door = { calls: [], answer: 'kept' };
const doorServer = createServer((request, response) => {
  let text = '';
  request.on('data', chunk => { text += chunk; });
  request.on('end', () => {
    const message = JSON.parse(text);
    if (message.method === 'initialize') return response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'stand-in' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: {} } }));
    if (!('id' in message)) return response.writeHead(202).end();
    door.calls.push({ bearer: request.headers.authorization, session: request.headers['mcp-session-id'], name: message.params.name, arguments: message.params.arguments });
    const result = door.answer === 'kept'
      ? { content: [{ type: 'text', text: 'kept' }], structuredContent: { label: message.params.arguments.input.label, on: true } }
      : { isError: true, content: [{ type: 'text', text: 'The computer owner-box is not reachable now.' }] };
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n\n`);
  });
});
await new Promise(done => doorServer.listen(0, '127.0.0.1', done));
const DOOR = `http://127.0.0.1:${doorServer.address().port}/mcp`;
test.after(() => { store.stop(); sender.stop(); doorServer.close(); });

let made = 0;
let caller = 0;
async function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'share-requests-'));
  const settings = { ...shipped, disabled_paths: ['/token'], email: sender.email, mcp: { ...shipped.mcp, resource: DOOR } };
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings));
  process.env.BETTER_AUTH_SETTINGS = join(dir, 'settings.json');
  process.env.BETTER_AUTH_STORE_CONNECTION = await store.database();
  const { auth, pool } = await import(`../auth.mjs?share-requests-${made++}`);
  store.hold(pool);
  await (await getMigrations(auth.options)).runMigrations();
  const origin = settings.base_url;
  const call = (path, { body, cookie } = {}) => auth.handler(new Request(`${origin}${settings.base_path}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { origin, 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${(caller++ % 250) + 1}`, ...(cookie ? { cookie } : {}) },
    body: body && JSON.stringify(body),
  }));
  const ok = async answer => { assert.ok([200, 201].includes(answer.status), `${answer.status} ${await answer.clone().text()}`); return answer.json(); };
  const signInByCode = async address => {
    await ok(await call('/email-otp/send-verification-otp', { body: { email: address, type: 'sign-in' } }));
    const code = sender.mail().filter(row => row.to === address && row.otp).at(-1).otp;
    const answer = await call('/sign-in/email-otp', { body: { email: address, otp: code } });
    const cookie = answer.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    return { cookie, user: (await ok(answer)).user };
  };
  const act = (who, kind, body, values = {}) => {
    const planned = teamRequest(kind, body, values, String(made * 1000 + caller).padStart(8, '0'));
    return call(planned.path, { body: planned.body, cookie: who.cookie });
  };
  // An owner with a team, and a member who joined it by invitation.
  const team = async (tag) => {
    const owner = await signInByCode(`owner-${tag}@example.test`);
    const organization = await ok(await act(owner, TEAM_ACTIONS.makeTeam, {}, { team_name: `Editors ${tag}` }));
    const full = await ok(await call(`/organization/get-full-organization?organizationId=${organization.id}`, { cookie: owner.cookie }));
    const teamId = full.teams[0].id;
    const invitation = await ok(await act(owner, TEAM_ACTIONS.invite, { organizationId: organization.id, teamId }, { email: `member-${tag}@example.test` }));
    const member = await signInByCode(`member-${tag}@example.test`);
    await ok(await act(member, TEAM_ACTIONS.accept, { invitationId: invitation.id }));
    return { owner, member, teamId, name: organization.name };
  };
  return { settings, call, ok, signInByCode, team };
}

test('a member asks, the owner sees it waiting and allows it, and the grant is kept at the owner\'s computer with the owner\'s own pass', async () => {
  const s = await scratch();
  const { owner, member, teamId, name } = await s.team('allow');
  const ask = { teamId, tool: 'tool:read-a-page', computer: 'owner-box' };
  const asked = await s.ok(await s.call(SHARE_REQUEST_PATHS.ask, { body: ask, cookie: member.cookie }));
  assert.equal(asked.status, 'waiting');
  assert.equal(asked.yours_to_decide, false);
  const again = await s.ok(await s.call(SHARE_REQUEST_PATHS.ask, { body: ask, cookie: member.cookie }));
  assert.equal(again.id, asked.id, 'asking again while one waits answers that one');

  const listed = (await s.ok(await s.call(SHARE_REQUEST_PATHS.list, { cookie: owner.cookie }))).requests;
  assert.deepEqual(listed.map(row => [row.id, row.status, row.yours_to_decide, row.tool, row.computer, row.team.name, row.asked_by.email]),
    [[asked.id, 'waiting', true, ask.tool, ask.computer, name, 'member-allow@example.test']]);
  assert.equal(door.calls.length, 0, 'nothing reaches the computer before the owner decides');

  door.calls = []; door.answer = 'kept';
  const allowed = await s.ok(await s.call(SHARE_REQUEST_PATHS.decide, { body: { id: asked.id, decision: 'allow' }, cookie: owner.cookie }));
  assert.equal(allowed.status, 'allowed');
  assert.equal(door.calls.length, 1);
  const [kept] = door.calls;
  assert.equal(kept.name, s.settings.grants.one_tool);
  assert.equal(kept.session, 'stand-in');
  assert.deepEqual(kept.arguments, keepCall(s.settings.grants, s.settings.issuer, { teamId, tool: ask.tool, computer: ask.computer }, `share-request-${asked.id}`));
  assert.deepEqual(kept.arguments.input.sharing.people, [{ principal: `team-${teamId}`, team: teamId, issuer: s.settings.issuer }]);
  assert.equal(kept.arguments.input.label, grantLabel(s.settings.grants, teamId, ask.tool));
  assert.deepEqual(kept.arguments.pins, ['owner-box']);
  const claims = JSON.parse(Buffer.from(kept.bearer.replace(/^Bearer /, '').split('.')[1], 'base64url').toString());
  assert.equal(claims.sub, owner.user.id, 'the keep goes with the owner\'s own pass');
  assert.equal(claims.aud, s.settings.audience);
  assert.equal(claims.iss, s.settings.issuer);

  const twice = await s.call(SHARE_REQUEST_PATHS.decide, { body: { id: asked.id, decision: 'allow' }, cookie: owner.cookie });
  assert.equal(twice.status, 400, 'a request is decided once');
  const theirs = (await s.ok(await s.call(SHARE_REQUEST_PATHS.list, { cookie: member.cookie }))).requests;
  assert.deepEqual(theirs.map(row => [row.id, row.status, row.yours_to_decide]), [[asked.id, 'allowed', false]]);
});

test('refuse keeps nothing; a door that refuses leaves the request waiting with its words; only the owner decides and only members ask', async () => {
  const s = await scratch();
  const { owner, member, teamId } = await s.team('refuse');
  const one = await s.ok(await s.call(SHARE_REQUEST_PATHS.ask, { body: { teamId, tool: 'tool:read-a-page', computer: 'owner-box' }, cookie: member.cookie }));
  door.calls = [];
  const refused = await s.ok(await s.call(SHARE_REQUEST_PATHS.decide, { body: { id: one.id, decision: 'refuse' }, cookie: owner.cookie }));
  assert.equal(refused.status, 'refused');
  assert.equal(door.calls.length, 0, 'a refusal reaches no computer');

  const two = await s.ok(await s.call(SHARE_REQUEST_PATHS.ask, { body: { teamId, tool: 'tool:read-a-page', computer: 'owner-box' }, cookie: member.cookie }));
  assert.notEqual(two.id, one.id, 'a decided request is not reused');
  const byMember = await s.call(SHARE_REQUEST_PATHS.decide, { body: { id: two.id, decision: 'allow' }, cookie: member.cookie });
  assert.equal(byMember.status, 404, 'the asker cannot decide their own request');
  door.answer = 'refused';
  const notKept = await s.call(SHARE_REQUEST_PATHS.decide, { body: { id: two.id, decision: 'allow' }, cookie: owner.cookie });
  assert.equal(notKept.status, 502);
  const said = await notKept.json();
  assert.equal(said.status, 'waiting');
  assert.match(said.said, /not reachable now/);
  door.answer = 'kept';
  assert.equal((await s.ok(await s.call(SHARE_REQUEST_PATHS.decide, { body: { id: two.id, decision: 'allow' }, cookie: owner.cookie }))).status, 'allowed', 'Allow again after the door answers');

  const stranger = await s.signInByCode('stranger-share@example.test');
  const outsider = await s.call(SHARE_REQUEST_PATHS.ask, { body: { teamId, tool: 'tool:read-a-page', computer: 'owner-box' }, cookie: stranger.cookie });
  assert.equal(outsider.status, 403);
  const ownAsk = await s.call(SHARE_REQUEST_PATHS.ask, { body: { teamId, tool: 'tool:read-a-page', computer: 'owner-box' }, cookie: owner.cookie });
  assert.equal(ownAsk.status, 400, 'the owner has nobody to ask');
  for (const body of [{ teamId, tool: 'read-a-page', computer: 'owner-box' }, { teamId, tool: 'tool:read-a-page', computer: 'Owner Box' }, { teamId: 'a b', tool: 'tool:read-a-page', computer: 'x' }]) {
    assert.equal((await s.call(SHARE_REQUEST_PATHS.ask, { body, cookie: member.cookie })).status, 400, JSON.stringify(body));
  }
  assert.equal((await s.call(SHARE_REQUEST_PATHS.list)).status, 401, 'nobody signed out sees a request');
});

test('/grants is a page of the sign-in that a person with no session is sent to sign in for, and back', async () => {
  const { pageAnswer, signInFirst } = await import('../pages.mjs');
  const page = pageAnswer('/grants');
  assert.equal(page.status, 200);
  const html = page.body.toString();
  assert.ok(html.includes('data-fill-list="grants-waiting"') && html.includes('action="/grants/ask"'));
  assert.equal(signInFirst('/grants'), `/sign-in?${new URLSearchParams({ next: '/grants' })}`);
  assert.equal(signInFirst('/grants?x=1'), `/sign-in?${new URLSearchParams({ next: '/grants?x=1' })}`);
  assert.equal(signInFirst('/teams'), null, 'a page that asks for no session is answered to anyone');
  assert.equal(signInFirst('/sign-in'), null);
});
