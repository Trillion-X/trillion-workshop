// The teams a person belongs to, carried in every pass this tool signs (https://www.better-auth.com/docs/plugins/organization, teams).
// settings.teams names the claim (`claim`: the array of team ids a pass carries) and how many ids one pass may carry (`most`: a
// pass is read whole by every computer, which refuses one past its token size, so a person in more teams than that carries the
// newest `most` of them, never a pass the computer would refuse). Which teams a person is in is the organization plugin's `teamMember`
// rows; nothing else keeps it. A person taken out of a team is still in the pass they already hold until it expires
// (settings.mcp.access_token_seconds for an AI's access token), and in no pass signed after.
//
// `owners_claim` (absent: none) names a second claim: the user ids of the owners of the organizations those teams are in (members
// whose role holds `owner`), the people who shared with the team. A meeting point reads it to carry the member's calls to those
// people's computers as well as their own (the engine's meeting point, src/native_entry/meeting.rs), and each of those
// computers admits the member only by a grant it keeps for one of the teams. It is read when the pass is signed, from the same rows.
//
// `everyone` (absent: none) names team ids every person this tool signs in is in, with no row: a computer that grants such a team
// admits each person this sign-in vouches for (a school's own students, say), and what each may then do is the granted tools' own
// check. They come first and count toward `most`. They are in no organization, so they name no owner.

/** The ids of the teams `userId` is in, newest first, at most `named.most` of them, as the organization plugin's own adapter reads them. */
export async function teamIdsOf(named, adapterOf, userId) {
  const adapter = await adapterOf();
  const rows = await adapter.findMany({
    model: 'teamMember', where: [{ field: 'userId', value: userId }], sortBy: { field: 'createdAt', direction: 'desc' }, limit: named.most,
  });
  return rows.map(row => row.teamId);
}

/** Whether a member row's role (one role, or several joined by commas) holds `owner`. */
const owns = member => String(member.role ?? '').split(',').some(role => role.trim() === 'owner');

/** The user ids of the owners of the organizations `teamIds` are in, sorted, each once, as the organization plugin's own adapter reads them. */
export async function teamOwnersOf(adapterOf, teamIds) {
  if (teamIds.length === 0) return [];
  const adapter = await adapterOf();
  const teams = await adapter.findMany({ model: 'team', where: [{ field: 'id', operator: 'in', value: teamIds }] });
  const organizations = [...new Set(teams.map(team => team.organizationId))];
  if (organizations.length === 0) return [];
  const members = await adapter.findMany({ model: 'member', where: [{ field: 'organizationId', operator: 'in', value: organizations }] });
  return [...new Set(members.filter(owns).map(member => member.userId))].sort();
}

/** The claims a pass carries for `userId`: `{[claim]: [team ids]}`, `named.everyone` first, always present and empty for a person
 *  in no team; with `named.owners_claim`, also `{[owners_claim]: [owner user ids]}` of those teams (`ownersOf`). */
export async function teamClaim(named, teamIds, userId, ownersOf) {
  const everyone = named.everyone ?? [];
  const own = (await teamIds(userId)).filter(id => !everyone.includes(id));
  const carried = [...everyone, ...own].slice(0, named.most);
  return { [named.claim]: carried, ...(named.owners_claim ? { [named.owners_claim]: await ownersOf(carried) } : {}) };
}
