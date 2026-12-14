// tools/better-auth-official/web/account-screen-mount.tsx
//
// PURPOSE
//   The person's account as a Workshop screen module: the one file a screen row names (`screen.module.entry`), whose
//   `mount(element, props)` is the module contract (web/src/workspace/tool-screen.tsx). It reads the account from the
//   sign-in's own Better Auth routes (the same ones the sign-in's /account page reads: get-session, list-accounts, the
//   passkey list and list-sessions), draws it with the shared guide from the description web/account-guide.ts builds, and
//   answers the guide's actions with the sign-in's own routes: remove a passkey, sign out of one other browser or of every
//   other one, and delete the account. No page of the sign-in is embedded.
//   The same module draws the Teams screen when its row's input says `screen: "teams"` (tool:invite-people-to-a-team): the
//   person's teams and the invitations for them, read from the sign-in's organization routes (organization/list,
//   get-full-organization, list-team-members and list-user-invitations), drawn from web/teams-guide.ts, and answered with
//   the plugin's own routes: make a team, invite by email, cancel an invitation, join and decline.
//
// NON-NEGOTIABLE INVARIANTS
//   1. The account and the teams are read from the sign-in's routes on each draw and after each change; nothing about them
//      is kept here.
//   2. Deleting asks in place, and for the password when the account has one. A wrong password keeps the account and says
//      so; any other failure keeps the account and says that it could not be deleted.
//   3. A refused change leaves the account as the sign-in says it is and says so under the part it was made in.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import React from 'react';
import { ErrorBoundary, mountReactSurface } from '../../ui';
import { ScreenState } from '../../ui/show/screen-state';
import { Guide, type GuideAction, type GuideValues } from '../../ui/show/coss/guide';
import { ACCOUNT_ACTIONS, accountGuide, signInWords as words, screenWords, type AccountGuideInput, type Passkey, type SignInAccount, type SignedInSession, type AccountUser } from './account-guide';
import { invitationLink, refusedWords, sectionOf, teamRequest, teamsGuide, teamsWords, TEAM_ACTIONS, type InvitationForMe, type TeamRead, type TeamsGuideInput } from './teams-guide';

const AUTH = '/api/auth';

type Session = { user: AccountUser; session?: { token?: string } } | null;
type Read = Omit<AccountGuideInput, 'problem' | 'here'>;
type State = { status: 'loading' } | { status: 'failed' } | { status: 'ready'; read: Read };

async function read<T>(path: string): Promise<T> {
  const answer = await fetch(`${AUTH}${path}`, { cache: 'no-store' });
  if (!answer.ok) throw new Error(`The sign-in answered ${answer.status}.`);
  return answer.json() as Promise<T>;
}

/** The sessions list, or why it is not shown: Better Auth shows it only to a sign-in made within its fresh window (403). */
async function readSessions(): Promise<AccountGuideInput['sessions']> {
  const answer = await fetch(`${AUTH}/list-sessions`, { cache: 'no-store' }).catch(() => null);
  if (answer?.status === 403) return 'not-fresh';
  if (!answer?.ok) return 'failed';
  return answer.json() as Promise<SignedInSession[]>;
}

async function loadAccount(): Promise<Read | null> {
  const session = await read<Session>('/get-session');
  if (!session) return null;
  const [passkeys, accounts, sessions, listed] = await Promise.all([read<Passkey[]>('/passkey/list-user-passkeys'), read<SignInAccount[]>('/list-accounts'), readSessions(), read<{ apiKeys: Passkey[] }>('/api-key/list').catch(() => null)]);
  return { user: session.user, accounts, passkeys, sessions, keys: listed?.apiKeys ?? null, currentToken: session.session?.token ?? null };
}

async function post(path: string, body: Record<string, unknown>, confirmedAccount?: string): Promise<{ ok: boolean; status: number; code?: string; id?: string }> {
  const answer = await fetch(`${AUTH}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(confirmedAccount ? { 'X-Confirmed-Account': encodeURIComponent(confirmedAccount) } : {}) }, body: JSON.stringify(body) });
  const said = (await answer.json().catch(() => ({}))) as { code?: string; id?: string };
  return { ok: answer.ok, status: answer.status, code: said.code, id: said.id };
}

/** Which sign-in route each kind of action goes to, with the body it sends there. */
const ROUTES: Record<string, (body: Record<string, unknown>, values: GuideValues) => [string, Record<string, unknown>]> = {
  [ACCOUNT_ACTIONS.turnOffKey]: body => ['/api-key/delete', { keyId: body.keyId }],
  [ACCOUNT_ACTIONS.signOut]: () => ['/sign-out', {}],
  [ACCOUNT_ACTIONS.removePasskey]: body => ['/passkey/delete-passkey', { id: body.id }],
  [ACCOUNT_ACTIONS.endSession]: body => ['/revoke-session', { token: body.token }],
  [ACCOUNT_ACTIONS.endOtherSessions]: () => ['/revoke-other-sessions', {}],
  [ACCOUNT_ACTIONS.deleteAccount]: (_body, values) => ['/delete-user', typeof values.password === 'string' && values.password ? { password: values.password } : {}],
};
const SECTION_OF: Record<string, string> = { [ACCOUNT_ACTIONS.turnOffKey]: 'keys', [ACCOUNT_ACTIONS.signOut]: 'profile', [ACCOUNT_ACTIONS.removePasskey]: 'passkeys', [ACCOUNT_ACTIONS.endSession]: 'sessions', [ACCOUNT_ACTIONS.endOtherSessions]: 'sessions', [ACCOUNT_ACTIONS.deleteAccount]: 'delete' };

function AccountScreen() {
  const [state, setState] = React.useState<State>({ status: 'loading' });
  const [problem, setProblem] = React.useState<AccountGuideInput['problem']>(null);

  const reload = React.useCallback(() => loadAccount().then(
    found => setState(found ? { status: 'ready', read: found } : { status: 'failed' }),
    () => setState({ status: 'failed' }),
  ), []);
  React.useEffect(() => { void reload(); }, [reload]);

  const onAction = React.useCallback(async (action: GuideAction, values: GuideValues) => {
    const kind = action.send?.path ?? '';
    const route = ROUTES[kind];
    if (!route) return;
    const deleting = kind === ACCOUNT_ACTIONS.deleteAccount;
    if (deleting && (state.status !== 'ready' || String(values.confirm_email ?? '').trim() !== state.read.user.email)) {
      setProblem({ section: 'delete', text: words.account_email_mismatch });
      throw new Error(words.account_email_mismatch);
    }
    if (deleting && state.status === 'ready' && state.read.accounts.some(a => a.providerId === 'credential') && !values.password) { setProblem({ section: 'delete', text: words.account_password_needed }); return; }
    const [path, body] = route(action.send?.body ?? {}, values);
    const confirmed = deleting && state.status === 'ready' ? state.read.user.id : undefined;
    if (deleting && !confirmed) throw new Error(words.account_delete_failed);
    const done = await post(path, body, confirmed);
    if (done.code === 'ACCOUNT_CHANGED') { location.reload(); return; }
    if (!done.ok) {
      const text = deleting ? (done.code === 'INVALID_PASSWORD' ? words.account_wrong_password : words.account_delete_failed) : screenWords.failed;
      setProblem({ section: SECTION_OF[kind], text });
      throw new Error(text);
    }
    setProblem(null);
    if (kind === ACCOUNT_ACTIONS.signOut) { location.replace('/sign-in'); return; }
    if (deleting) { location.assign('/'); return; }
    await reload();
  }, [reload, state]);

  if (state.status === 'loading') return <ScreenState state={{ status: 'loading', label: words.account_loading }} />;
  if (state.status === 'failed') return <ScreenState state={{ status: 'failed', title: words.account_failed, retry: { label: screenWords.try_again, run: () => { setState({ status: 'loading' }); void reload(); } } }} />;
  const description = accountGuide({ ...state.read, problem, here: location.pathname + location.search });
  return (
    <ErrorBoundary zoneName="account">
      <Guide key={state.read.user.id} description={description} onAction={onAction} />
    </ErrorBoundary>
  );
}

type Organization = { id: string; name: string };
type FullOrganization = Organization & {
  members: { userId: string; role: string; user: { name?: string | null; email: string } }[];
  invitations: { id: string; email: string; status: string; expiresAt: string; teamId?: string | null }[];
  teams: { id: string; createdAt: string }[];
};
type TeamsRead = Omit<TeamsGuideInput, 'problem'>;
type TeamsState = { status: 'loading' } | { status: 'failed' } | { status: 'ready'; read: TeamsRead };

/** One team as the sign-in answers it: the organization, its first team (the one the plugin made with it), who is in that team and its pending invitations. */
async function readTeam(organization: Organization, myId: string): Promise<TeamRead | null> {
  const full = await read<FullOrganization>(`/organization/get-full-organization?${new URLSearchParams({ organizationId: organization.id })}`);
  const team = [...full.teams].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0];
  if (!team) return null;
  const inTeam = new Set((await read<{ userId: string }[]>(`/organization/list-team-members?${new URLSearchParams({ teamId: team.id })}`)).map(row => row.userId));
  return {
    organizationId: full.id, teamId: team.id, name: full.name,
    myRole: full.members.find(member => member.userId === myId)?.role ?? 'member',
    people: full.members.filter(member => inTeam.has(member.userId)).map(member => ({ userId: member.userId, name: member.user.name, email: member.user.email, role: member.role })),
    invitations: full.invitations.filter(invitation => invitation.status === 'pending' && String(invitation.teamId ?? '').split(',').includes(team.id))
      .map(invitation => ({ id: invitation.id, email: invitation.email, expiresAt: invitation.expiresAt })),
  };
}

async function loadTeams(): Promise<TeamsRead | null> {
  const session = await read<Session>('/get-session');
  if (!session) return null;
  const me = session.user as AccountUser & { id: string };
  const [organizations, invited] = await Promise.all([
    read<Organization[]>('/organization/list'),
    me.emailVerified ? read<InvitationForMe[]>('/organization/list-user-invitations') : Promise.resolve('unproven' as const),
  ]);
  const teams = (await Promise.all(organizations.map(organization => readTeam(organization, me.id)))).filter((team): team is TeamRead => team !== null);
  const screenUrl = `${location.origin}${location.pathname}`;
  return {
    me: { id: me.id }, teams, invited,
    focus: new URLSearchParams(location.search).get('invitation'),
    screenUrl, signInUrl: `/sign-in?${new URLSearchParams({ next: location.pathname + location.search })}`,
  };
}

/** A random hex end for a new team's slug, so two teams of one name never clash. */
const slugEnd = () => Array.from(crypto.getRandomValues(new Uint8Array(4)), byte => byte.toString(16).padStart(2, '0')).join('');

function TeamsScreen() {
  const [state, setState] = React.useState<TeamsState>({ status: 'loading' });
  const [problem, setProblem] = React.useState<TeamsGuideInput['problem']>(null);

  const reload = React.useCallback(() => loadTeams().then(
    found => setState(found ? { status: 'ready', read: found } : { status: 'failed' }),
    () => setState({ status: 'failed' }),
  ), []);
  React.useEffect(() => { void reload(); }, [reload]);

  const onAction = React.useCallback(async (action: GuideAction, values: GuideValues) => {
    const kind = action.send?.path ?? '';
    const body = action.send?.body ?? {};
    const section = sectionOf(kind, body);
    const planned = teamRequest(kind, body, values, slugEnd());
    if ('problem' in planned) { setProblem({ section, text: planned.problem }); throw new Error(planned.problem); }
    const done = await post(planned.path, planned.body);
    // A refused invitation may still have been made (its email could not be sent): the teams are read again either way.
    await reload();
    if (!done.ok) {
      const text = refusedWords(done.code, done.status);
      setProblem({ section, text });
      throw new Error(text);
    }
    setProblem(null);
    if (kind === TEAM_ACTIONS.invite && done.id && state.status === 'ready') {
      return { label: teamsWords.invited_reveal.replace('{email}', String(planned.body.email)), text: invitationLink(state.read.screenUrl, done.id) };
    }
  }, [reload, state]);

  if (state.status === 'loading') return <ScreenState state={{ status: 'loading', label: teamsWords.loading }} />;
  if (state.status === 'failed') return <ScreenState state={{ status: 'failed', title: teamsWords.load_failed, retry: { label: teamsWords.try_again, run: () => { setState({ status: 'loading' }); void reload(); } } }} />;
  return (
    <ErrorBoundary zoneName="teams">
      <Guide description={teamsGuide({ ...state.read, problem })} onAction={onAction} />
    </ErrorBoundary>
  );
}

/** The module contract: the Teams screen when the row's input names it, else the account. */
export function mount(element: HTMLElement, props: { surfaceInput?: Record<string, unknown> } = {}) {
  return mountReactSurface(element, props.surfaceInput?.screen === 'teams' ? <TeamsScreen /> : <AccountScreen />);
}
