// tools/better-auth-official/test/team-invitations.test.mjs
//
// The Teams screen's whole path on the sign-in's own organization plugin (tool:invite-people-to-a-team; the screen is
// web/teams-guide.ts drawn by web/account-screen-mount.tsx): an owner makes a team and invites a test address by email with
// the very requests the screen plans (teamRequest); the sign-in's sender delivers the invitation email linking the Teams
// screen with the invitation's id, the same link the screen offers to copy; the invited test account proves its address by
// an email code, sees the invitation and joins; and its next pass (the session JWT) carries the team's id as the claim
// settings.teams names, which is what a computer that granted the team admits. A person at another address cannot take the
// invitation; an email the sender refused leaves the invitation made, said as not sent, with its link on the screen; and a
// sign-in that names no invitation_url sends no email at all. Test addresses only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStore } from '../test-fixtures/embedded-store.mjs';
import { startStandInSender } from '../test-fixtures/stand-in-sender.mjs';
import { invitationLink, teamRequest, teamsGuide, TEAM_ACTIONS } from '../web/teams-guide.ts';

const shipped = JSON.parse(readFileSync(new URL('../settings.json', import.meta.url), 'utf8'));
process.env.BETTER_AUTH_SECRET = 'a-scratch-secret-for-this-test-only-0123456789';
const { getMigrations } = await import('better-auth/db/migration');
const store = await startStore();
const sender = await startStandInSender();
const refusing = await startStandInSender({ refuse: true });
process.env.CREDENTIALS_DIRECTORY = sender.credentials;
test.after(() => { store.stop(); sender.stop(); refusing.stop(); });
let made = 0;
let caller = 0;
const SCREEN = `${shipped.base_url}/teams`;

// A scratch sign-in on the shipped settings (on a fresh store, or on `connection` to share one), its passes readable (/token on), its mail going to `email`.
async function scratch({ email = sender.email, invitationUrl = SCREEN, connection } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'team-invitations-'));
  const settings = { ...shipped, disabled_paths: [], email, teams: { ...shipped.teams, invitation_url: invitationUrl } };
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings));
  process.env.BETTER_AUTH_SETTINGS = join(dir, 'settings.json');
  process.env.BETTER_AUTH_STORE_CONNECTION = connection ?? await store.database();
  const { auth, pool } = await import(`../auth.mjs?team-invitations-${made++}`);
  store.hold(pool);
  await (await getMigrations(auth.options)).runMigrations();
  const origin = settings.base_url;
  const call = (path, { body, cookie } = {}) => auth.handler(new Request(`${origin}${settings.base_path}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { origin, 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${(caller++ % 250) + 1}`, ...(cookie ? { cookie } : {}) },
    body: body && JSON.stringify(body),
  }));
  const ok = async answer => { assert.ok([200, 201].includes(answer.status), `${answer.status} ${await answer.clone().text()}`); return answer.json(); };
  // A test account signs in by a code sent to its address, which proves the address.
  const signInByCode = async address => {
    await ok(await call('/email-otp/send-verification-otp', { body: { email: address, type: 'sign-in' } }));
    const code = sender.mail().filter(row => row.to === address && row.otp).at(-1).otp;
    const answer = await call('/sign-in/email-otp', { body: { email: address, otp: code } });
    const cookie = answer.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    return { cookie, user: (await ok(answer)).user };
  };
  // What the screen sends for an action, through the route teamRequest plans.
  const act = (who, kind, body, values = {}) => {
    const planned = teamRequest(kind, body, values, String(made * 1000 + caller).padStart(8, '0'));
    assert.ok(!('problem' in planned), JSON.stringify(planned));
    return call(planned.path, { body: planned.body, cookie: who.cookie });
  };
  const teamOf = async (who, organizationId) => {
    const full = await ok(await call(`/organization/get-full-organization?organizationId=${organizationId}`, { cookie: who.cookie }));
    return { full, teamId: full.teams[0].id };
  };
  const passClaims = async who => JSON.parse(Buffer.from((await ok(await call('/token', { cookie: who.cookie }))).token.split('.')[1], 'base64url').toString());
  return { call, ok, signInByCode, act, teamOf, passClaims, connection: process.env.BETTER_AUTH_STORE_CONNECTION };
}

test('an owner makes a team and invites a test address; the invitee proves it, joins, and its next pass carries the team', async () => {
  const s = await scratch();
  const owner = await s.signInByCode('owner-f2@example.test');
  const organization = await s.ok(await s.act(owner, TEAM_ACTIONS.makeTeam, {}, { team_name: 'Editors' }));
  assert.equal(organization.name, 'Editors');
  assert.match(organization.slug, /^editors-[0-9]+$/);
  const { teamId } = await s.teamOf(owner, organization.id);

  const invitation = await s.ok(await s.act(owner, TEAM_ACTIONS.invite, { organizationId: organization.id, teamId }, { email: 'invitee-f2@example.test' }));
  assert.equal(invitation.teamId, teamId, 'the invitation names the team, so joining puts the invitee in it');
  const link = invitationLink(SCREEN, invitation.id);
  const sent = sender.mail().filter(row => row.to === 'invitee-f2@example.test');
  assert.equal(sent.length, 1, 'one invitation email');
  assert.match(sent[0].subject, /invited you to the team Editors/);
  assert.ok(sent[0].text.includes(link), 'the email links the Teams screen on this invitation, the link the screen copies');

  // The owner's screen shows the pending invitation with that link to copy, and a box to invite more.
  const before = (await s.teamOf(owner, organization.id)).full;
  const ownerView = teamsGuide({
    me: { id: owner.user.id }, focus: null, screenUrl: SCREEN, signInUrl: '/sign-in', invited: [],
    teams: [{ organizationId: organization.id, teamId, name: before.name, myRole: 'owner', people: before.members.map(m => ({ userId: m.userId, name: m.user.name, email: m.user.email, role: m.role })),
      invitations: before.invitations.filter(i => i.status === 'pending').map(i => ({ id: i.id, email: i.email, expiresAt: i.expiresAt })) }],
  });
  const teamSection = ownerView.sections.find(section => section.id === `team:${organization.id}`);
  const pendingRow = teamSection.rows.find(row => row.id === `pending:${invitation.id}`);
  assert.equal(pendingRow.actions[0].copy, link);
  assert.ok(teamSection.rows.some(row => row.id === `invite:${organization.id}`));

  // Someone at another address, even proven, cannot take it.
  const stranger = await s.signInByCode('stranger-f2@example.test');
  const taken = await s.act(stranger, TEAM_ACTIONS.accept, { invitationId: invitation.id });
  assert.equal(taken.status, 403);
  assert.equal((await taken.json()).code, 'YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION');

  // The invitee signs in by a code to the invited address, sees the invitation and joins.
  const invitee = await s.signInByCode('invitee-f2@example.test');
  assert.deepEqual((await s.passClaims(invitee)).team_ids, [], 'in no team before joining');
  const mine = await s.ok(await s.call('/organization/list-user-invitations', { cookie: invitee.cookie }));
  assert.deepEqual(mine.map(row => [row.id, row.organizationName]), [[invitation.id, 'Editors']]);
  const inviteeView = teamsGuide({ me: { id: invitee.user.id }, teams: [], invited: mine, focus: invitation.id, screenUrl: SCREEN, signInUrl: '/sign-in' });
  const joinAction = inviteeView.sections.find(section => section.id === 'invited').rows[0].actions[0];
  assert.deepEqual(joinAction.send, { path: TEAM_ACTIONS.accept, body: { invitationId: invitation.id } });
  await s.ok(await s.act(invitee, joinAction.send.path, joinAction.send.body));

  assert.deepEqual((await s.passClaims(invitee)).team_ids, [teamId], 'the next pass carries the team id');
  const after = (await s.teamOf(owner, organization.id)).full;
  assert.ok(after.members.some(member => member.user.email === 'invitee-f2@example.test'));
  assert.equal(after.invitations.find(i => i.id === invitation.id).status, 'accepted');
  const members = await s.ok(await s.call(`/organization/list-team-members?teamId=${teamId}`, { cookie: owner.cookie }));
  assert.ok(members.some(row => row.userId === invitee.user.id), 'the invitee is in the team, not only the organization');
});

test('an email the sender refused leaves the invitation made and says it was not sent; no invitation_url sends no email', async () => {
  const working = await scratch();
  const owner = await working.signInByCode('owner-two-f2@example.test');
  const failing = await scratch({ email: refusing.email, connection: working.connection });
  const organization = await failing.ok(await failing.act(owner, TEAM_ACTIONS.makeTeam, {}, { team_name: 'Crew' }));
  const { teamId } = await failing.teamOf(owner, organization.id);
  const refused = await failing.act(owner, TEAM_ACTIONS.invite, { organizationId: organization.id, teamId }, { email: 'Someone-F2@example.test' });
  assert.equal(refused.status, 500);
  assert.equal((await refused.json()).code, 'EMAIL_NOT_SENT');
  const { full } = await failing.teamOf(owner, organization.id);
  assert.deepEqual(full.invitations.map(i => [i.email, i.status]), [['someone-f2@example.test', 'pending']], 'the invitation stays, its link copyable on the screen');

  const quiet = await scratch({ invitationUrl: null, connection: working.connection });
  const before = sender.mail().length;
  const second = await quiet.ok(await quiet.act(owner, TEAM_ACTIONS.makeTeam, {}, { team_name: 'Quiet' }));
  const quietTeam = await quiet.teamOf(owner, second.id);
  await quiet.ok(await quiet.act(owner, TEAM_ACTIONS.invite, { organizationId: second.id, teamId: quietTeam.teamId }, { email: 'quiet-f2@example.test' }));
  assert.equal(sender.mail().length, before, 'no invitation email without invitation_url');
});

test('the sign-in answers /teams, the address the invitation email links, with its forms to make, invite, join and decline', async () => {
  const { pageAnswer } = await import('../pages.mjs');
  const page = pageAnswer('/teams?invitation=abc');
  assert.equal(page.status, 200);
  const body = page.body.toString();
  for (const action of ['/teams/make', '/teams/invite', '/teams/join', '/teams/decline']) assert.ok(body.includes(`action="${action}"`), action);
  const { route } = await import('../on-a-computer/caddy-route-better-auth-pages.mjs');
  assert.match(route(), / \/teams /, 'the front door sends /teams to the sign-in');
});

test('the screen asks for a name and an address before sending, and an unproven address is told how to prove it', () => {
  assert.deepEqual(teamRequest(TEAM_ACTIONS.makeTeam, {}, { team_name: '  ' }, 'abcd1234'), { problem: 'Write a name for the team.' });
  assert.deepEqual(teamRequest(TEAM_ACTIONS.invite, { organizationId: 'o', teamId: 't' }, {}, 'abcd1234'), { problem: 'Write the email address of the person to invite.' });
  const view = teamsGuide({ me: { id: 'u' }, teams: [], invited: 'unproven', focus: null, screenUrl: SCREEN, signInUrl: '/sign-in?next=%2Fteams' });
  const unproven = view.sections.find(section => section.id === 'invited').rows[0];
  assert.equal(unproven.actions[0].href, '/sign-in?next=%2Fteams');
  assert.ok(view.sections.some(section => section.id === 'teams' && section.empty), 'no team yet says so');
  assert.equal(invitationLink(`${SCREEN}?invitation=old#x`, 'new'), `${SCREEN}?invitation=new`);
});
