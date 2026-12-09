// tools/better-auth-official/web/teams-guide.ts
//
// PURPOSE
//   The Teams screen (tool:invite-people-to-a-team, whose card is tools/invite-people-to-a-space-by-link-email-address) as
//   one guide description (tools/ui/show/coss/guide.tsx draws it): the invitations waiting for the signed-in person, with
//   Join and Decline; making a team; and each team they are in, with who is in it and, for a team they own, inviting someone
//   by email and the invitations not yet accepted, each with its copyable link. Every fact is what this sign-in's own Better
//   Auth organization plugin answered (https://www.better-auth.com/docs/plugins/organization); nothing here keeps a team, a
//   member or an invitation. A team is one organization with its one team (the plugin makes that team when the
//   organization is made), so the team id an invitation names is the id every pass of its members carries
//   (settings.teams.claim) and the id a grant names.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Pure: what the sign-in answered in, a description out. Nothing here reads or sends. An action that changes something
//      names its kind in `send.path` (a TEAM_ACTIONS value) and its ids in `send.body`; teamRequest turns that into the
//      plugin's own route and body, and account-screen-mount.tsx sends it.
//   2. Only real facts: a person is drawn from the organization's members, an invitation only while the plugin says it is
//      pending. Invitations for the person are read only for a proven address (the plugin refuses an unproven one); the
//      screen then says how to prove it, never that there are none.
//   3. An invitation's link is this screen's address with `?invitation=<id>`, the address the sign-in's invitation email
//      names (settings.teams.invitation_url). The link carries no secret: only the person whose proven address the
//      invitation names can accept it.
//   4. Only the owner or an admin of a team is offered inviting and cancelling; the plugin still decides.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import type { GuideDescription, GuideRow, GuideSection, GuideValues } from './account-guide.ts';
import words from './teams-guide-words.json' with { type: 'json' };

export const TEAM_ACTIONS = {
  makeTeam: 'make-team',
  invite: 'invite',
  cancelInvitation: 'cancel-invitation',
  accept: 'accept-invitation',
  decline: 'decline-invitation',
} as const;

/** One person in a team, from the organization's members. */
export type TeamPerson = { userId: string; name?: string | null; email: string; role: string };
/** One invitation the plugin says is pending. */
export type PendingInvitation = { id: string; email: string; expiresAt: string };
/** One team the signed-in person is in: its organization, its one team, their role, who is in it and its open invitations. */
export type TeamRead = { organizationId: string; teamId: string; name: string; myRole: string; people: TeamPerson[]; invitations: PendingInvitation[] };
/** One invitation for the signed-in person (the plugin's list-user-invitations row). */
export type InvitationForMe = { id: string; organizationName: string; expiresAt: string };

export type TeamsGuideInput = {
  me: { id: string };
  teams: TeamRead[];
  /** The invitations for the person's own address; 'unproven' while their address is not proven. */
  invited: InvitationForMe[] | 'unproven';
  /** The invitation the person opened this screen from (`?invitation=`), drawn first and marked. */
  focus: string | null;
  /** The address of this screen: each invitation's link is this with `?invitation=<id>`. */
  screenUrl: string;
  /** The sign-in page that proves an address by code, coming back here. */
  signInUrl: string;
  /** Words to say under one section after its action was refused ({ section: its id, text }). */
  problem?: { section: string; text: string } | null;
};

export type TeamRequest = { path: string; body: Record<string, unknown> } | { problem: string };

const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
const when = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const roles = (role: string) => role.split(',').map(one => one.trim());
const manages = (role: string) => roles(role).some(one => one === 'owner' || one === 'admin');
const roleWord = (role: string) => (roles(role).includes('owner') ? words.owner : roles(role).includes('admin') ? words.admin : words.member);

/** The link that opens this screen on one invitation. */
export function invitationLink(screenUrl: string, invitationId: string): string {
  const url = new URL(screenUrl);
  url.search = '';
  url.hash = '';
  url.searchParams.set('invitation', invitationId);
  return url.href;
}

/** The section an action's refusal is said under. */
export function sectionOf(kind: string, body: Record<string, unknown>): string {
  if (kind === TEAM_ACTIONS.makeTeam) return 'make';
  if (kind === TEAM_ACTIONS.accept || kind === TEAM_ACTIONS.decline) return 'invited';
  return `team:${String(body.organizationId ?? '')}`;
}

/** The slug Better Auth's organization/create needs, unique by `end` (the caller's random hex): the name's words, then `end`. */
export function teamSlug(name: string, end: string): string {
  const named = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return named ? `${named}-${end}` : end;
}

/** The sign-in route and body an action goes to, or the words to say when a box it needs is empty. */
export function teamRequest(kind: string, body: Record<string, unknown>, values: GuideValues, slugEnd: string): TeamRequest {
  const typed = (name: string) => (typeof values[name] === 'string' ? (values[name] as string).trim() : '');
  switch (kind) {
    case TEAM_ACTIONS.makeTeam: {
      const name = typed('team_name');
      return name ? { path: '/organization/create', body: { name, slug: teamSlug(name, slugEnd) } } : { problem: words.name_needed };
    }
    case TEAM_ACTIONS.invite: {
      const email = typed('email');
      return email ? { path: '/organization/invite-member', body: { email, role: 'member', organizationId: body.organizationId, teamId: body.teamId } } : { problem: words.email_needed };
    }
    case TEAM_ACTIONS.cancelInvitation: return { path: '/organization/cancel-invitation', body: { invitationId: body.invitationId } };
    case TEAM_ACTIONS.accept: return { path: '/organization/accept-invitation', body: { invitationId: body.invitationId } };
    case TEAM_ACTIONS.decline: return { path: '/organization/reject-invitation', body: { invitationId: body.invitationId } };
    default: return { problem: words.failed };
  }
}

/** The words for a refused change: those for the plugin's error code (or 429, too many), else the general ones. */
export function refusedWords(code: string | undefined, status: number): string {
  const refused = words.refused as Record<string, string>;
  return (code && refused[code]) || (status === 429 ? refused.TOO_MANY_REQUESTS : words.failed);
}

function invitedSection({ invited, focus, signInUrl }: TeamsGuideInput): GuideSection | null {
  const base = { id: 'invited', heading: words.invited_heading, body: words.invited_body };
  if (invited === 'unproven') {
    return { ...base, rows: [{ id: 'unproven', title: words.unproven_title, detail: words.unproven_detail, actions: [{ label: words.unproven_action, tone: 'primary', href: signInUrl }] }] };
  }
  if (!invited.length) return null;
  const ordered = [...invited].sort((a, b) => Number(b.id === focus) - Number(a.id === focus));
  return {
    ...base,
    rows: ordered.map(invitation => ({
      id: `invited:${invitation.id}`, title: invitation.organizationName, detail: fill(words.invited_detail, { when: when(invitation.expiresAt) }),
      ...(invitation.id === focus ? { status: { label: words.invited_focus, tone: 'attention' } } : {}),
      actions: [
        { label: words.accept, tone: 'primary', busy_label: words.accept_busy, send: { path: TEAM_ACTIONS.accept, body: { invitationId: invitation.id } } },
        { label: words.decline, tone: 'quiet', send: { path: TEAM_ACTIONS.decline, body: { invitationId: invitation.id }, confirm: words.decline_confirm } },
      ],
    })),
  };
}

function makeSection(): GuideSection {
  return {
    id: 'make', heading: words.make_heading, body: words.make_body,
    rows: [{
      id: 'make', title: words.team_name, starts_open: true,
      fields: [{ name: 'team_name', label: words.team_name, placeholder: words.team_name_placeholder }],
      actions: [{ label: words.make_action, tone: 'primary', busy_label: words.make_busy, send: { path: TEAM_ACTIONS.makeTeam, with_fields: true } }],
    }],
  };
}

function teamSection(team: TeamRead, { me, screenUrl }: TeamsGuideInput): GuideSection {
  const owns = manages(team.myRole);
  const people: GuideRow[] = team.people.map(person => {
    const name = person.name?.trim() || person.email;
    return {
      id: `person:${person.userId}`, title: person.userId === me.id ? fill(words.you, { name }) : name, detail: person.email,
      status: { label: roleWord(person.role), tone: manages(person.role) ? 'good' : 'quiet' },
    };
  });
  const pending: GuideRow[] = owns ? team.invitations.map(invitation => ({
    id: `pending:${invitation.id}`, title: invitation.email, detail: fill(words.pending_detail, { when: when(invitation.expiresAt) }),
    status: { label: words.pending_status, tone: 'attention' },
    actions: [
      { label: words.copy_link, tone: 'quiet', copy: invitationLink(screenUrl, invitation.id) },
      { label: words.cancel, tone: 'plain-danger', send: { path: TEAM_ACTIONS.cancelInvitation, body: { invitationId: invitation.id, organizationId: team.organizationId }, confirm: words.cancel_confirm } },
    ],
  })) : [];
  const manage: GuideRow[] = owns ? [
    {
      id: `invite:${team.organizationId}`, title: words.invite_title, detail: words.invite_detail, starts_open: true,
      fields: [{ name: 'email', label: words.email_label, placeholder: words.email_placeholder }],
      actions: [{ label: words.invite_action, tone: 'primary', busy_label: words.invite_busy, send: { path: TEAM_ACTIONS.invite, body: { organizationId: team.organizationId, teamId: team.teamId }, with_fields: true } }],
    },
    {
      id: `team-id:${team.teamId}`, title: words.team_id_title, detail: words.team_id_detail,
      actions: [{ label: words.copy_team_id, tone: 'quiet', copy: team.teamId }, { label: words.open_grants, tone: 'quiet', href: '/grants' }],
    },
  ] : [];
  return { id: `team:${team.organizationId}`, heading: team.name, rows: [...people, ...pending, ...manage] };
}

/** The Teams screen's description: invitations for the person, making a team, and each of their teams. */
export function teamsGuide(input: TeamsGuideInput): GuideDescription {
  const invited = invitedSection(input);
  const teams: GuideSection[] = input.teams.length
    ? input.teams.map(team => teamSection(team, input))
    : [{ id: 'teams', empty: { icon: 'UsersRound', title: words.teams_empty } }];
  const sections = [...(invited ? [invited] : []), makeSection(), ...teams];
  const problem = input.problem;
  return {
    title: words.title, lead: words.lead,
    sections: problem ? sections.map(section => (problem.section === section.id ? { ...section, note: problem.text } : section)) : sections,
  };
}

export { words as teamsWords };
