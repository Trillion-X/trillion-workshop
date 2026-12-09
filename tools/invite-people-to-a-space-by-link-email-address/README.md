# tools/invite-people-to-a-space-by-link-email-address/

The Teams screen: a signed-in person makes a team, invites people to it by email, and joins a team they were invited to.
Its tool row is `tool:invite-people-to-a-team` (`what-this-tool-does-and-how-to-run-it.json`, so `tools:list` finds it) and
its screen card is `part.json` (route `/teams`).

## How it works

Teams, members and invitations are the sign-in's own [Better Auth organization plugin](https://www.better-auth.com/docs/plugins/organization)
with teams on (`tools/better-auth-official`, `settings.teams`). There is no invitation system here: nothing in this folder
keeps a team, a member or an invitation.

1. **Make a team.** The screen calls `POST /api/auth/organization/create`. The plugin makes the organization and its one team,
   with the maker as owner and in the team. A team on this screen is that pair.
2. **Invite by email.** The owner writes an address; the screen calls `POST /api/auth/organization/invite-member` with the
   team's id. When the sign-in's `settings.teams.invitation_url` names this screen, the plugin's `sendInvitationEmail` sends
   the invitation through the sign-in's own email sender (`email-words.json` kind `invitation`), with a link to this screen
   and `?invitation=<id>`. The screen always shows each open invitation with that same link to copy, so a link can be sent
   by hand when no email goes. An email the sender refused is said to the owner (`EMAIL_NOT_SENT`); the invitation stays.
3. **Join.** The invited person signs in with the invited address. The plugin shows and accepts invitations only for a
   proven address (`requireEmailVerificationOnInvitation`); a sign-in by email code proves it. Join the team calls
   `POST /api/auth/organization/accept-invitation`, which puts them in the team.
4. **What joining gives.** Every pass the sign-in signs afterwards carries the team's id in the claim `team_ids`
   (`teams-claim.mjs`). A computer that granted the team (the Grants screen, `/grants`) admits them to the granted tools.

## Where the code is

The screen talks only to the sign-in's own routes on the same address, so its code sits with the sign-in, beside the
Account & security screen it shares a module with:

- `tools/better-auth-official/web/teams-guide.ts`: what the sign-in answered in, the screen's description out
  (shared guide, `tools/ui/show/coss/guide.tsx`), and `teamRequest`, the route and body each action sends.
- `tools/better-auth-official/web/teams-guide-words.json`: the screen's words.
- `tools/better-auth-official/web/account-screen-mount.tsx`: draws Teams when the card's `screen.input.screen` is `teams`.
- `tools/better-auth-official/test/team-invitations.test.mjs`: an owner makes a team and invites a test address, the email
  links the screen, the test account proves its address by code and joins, and its next pass carries the team id; another
  address cannot take the invitation; a refused email leaves the invitation; no `invitation_url` sends no email.

`do-work/shown-name.mjs` (names fit to show on an invite, ported from the old source) is kept with its test.

## Replaced design

The held baseline `source-baselines/link-invitations.mjs.held` and its contract `ports/link-invitations.json` described a
port of the retired spaces invitation code (`b6ae0ebf81` `src/spaces.mjs:803-963`) onto account records. That port is
superseded by the sign-in's own organization invitations above (Dec 8 2026). Nothing loads either file; they stay
as the record of the old source until their removal goes through the repository's removal check.
