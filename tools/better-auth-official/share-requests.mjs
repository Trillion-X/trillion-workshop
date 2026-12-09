// tools/better-auth-official/share-requests.mjs
//
// Share requests and the owner's decision on them (the screen at /grants, pages/sections/grants.html). A member of a team asks the
// person who owns the team to let the team run one of that person's tools on one of their computers; the owner sees the request
// waiting at /grants and presses Allow or Refuse. Nothing is shared until the owner presses Allow.
//
// The decision is the owner's own act, so it is made with the owner's own pass: Allow signs the owner's session pass here (the jwt
// plugin's getJwtToken, the pass this sign-in signs for the person; no pass leaves the server, /token stays off) and keeps the grant
// at the owner's computer through the one MCP tool of the door this sign-in signs passes for (settings.mcp.resource), pinned to the
// computer the request names. The engine there keeps it in the owner's vault (the engine's share grants, `sharing.keep`) with a team
// people entry {principal, team, issuer}: every member's pass that carries the team (settings.teams.claim) is then admitted for exactly
// the granted tool, and a member taken out of the team is refused once their pass ends. The label is settings.grants.label filled with
// the team and tool, so withdrawing that label ends it.
//
// Who may do what is read from the organization plugin's own rows at each call, never from the request: only a member of the team
// asks, only the owner of the team's organization (a member whose role holds `owner`) sees and decides a request, and a request is
// decided once. A keep the engine refuses leaves the request waiting and says why, so the owner can press Allow again.
//
// Rows: `shareRequest` (made by this plugin's schema, migrated with the store at start, store.mjs): the team, its organization, the
// owner, the person who asked, the tool, the computer, `status` waiting | allowed | refused, what the engine last said, and when it was
// asked and decided.
import { APIError, createAuthEndpoint, sessionMiddleware } from 'better-auth/api';
import { getJwtToken } from 'better-auth/plugins';
import { randomUUID } from 'node:crypto';
import { SHARE_REQUEST_PATHS, STATUS } from './share-request-paths.mjs';

export { SHARE_REQUEST_PATHS, STATUS };

const TOOL = /^tool:[a-z0-9][a-z0-9-]{0,199}$/;
const COMPUTER = /^[a-z0-9][a-z0-9-]{0,99}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;

const owns = member => String(member.role ?? '').split(',').some(role => role.trim() === 'owner');
const filled = (template, values) => template.replace(/\{(\w+)\}/g, (gap, key) => values[key] ?? gap);

/** The label a team's grant of one tool is kept under, and the team's principal (A-Z a-z 0-9 _ - only), from settings.grants. */
export const grantLabel = (grants, teamId, tool) => filled(grants.label, { team: teamId, tool: tool.replace(/^tool:/, '') });
export const teamPrincipal = (grants, teamId) => filled(grants.principal, { team: teamId });

/** The input of the one MCP tool that keeps the grant a request asks for at the owner's computer. */
export function keepCall(grants, issuer, request, requestKey) {
  return {
    method: grants.keep_method,
    input: {
      label: grantLabel(grants, request.teamId, request.tool), on: true,
      sharing: {
        grant: { tools: [request.tool], identity: grants.identity, journal: grants.journal },
        people: [{ principal: teamPrincipal(grants, request.teamId), team: request.teamId, issuer }],
      },
    },
    request_key: requestKey,
    pins: [request.computer],
  };
}

/** One call of the door's one MCP tool with `pass`: initialize, initialized, then tools/call. Answers {ok, said}. */
export async function callTheDoor(door, grants, pass, args, send = fetch) {
  let session;
  const post = async message => {
    const answer = await send(door, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${pass}`,
        'mcp-protocol-version': grants.protocol_version, ...(session ? { 'mcp-session-id': session } : {}) },
      body: JSON.stringify(message),
    });
    session = answer.headers.get('mcp-session-id') ?? session;
    const text = await answer.text();
    const data = text.trim().startsWith('{') ? text : text.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('');
    return { status: answer.status, body: data ? JSON.parse(data) : null };
  };
  const opened = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: grants.protocol_version, capabilities: {}, clientInfo: { name: grants.client_name, version: '1' } } });
  if (opened.status !== 200 || opened.body?.error) return { ok: false, said: opened.body?.error?.message ?? `the door answered ${opened.status}` };
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const called = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: grants.one_tool, arguments: args } });
  const result = called.body?.result;
  if (called.status !== 200 || called.body?.error || !result || result.isError) {
    const words = result?.content?.map(part => part.text).filter(Boolean).join(' ') || called.body?.error?.message || `the door answered ${called.status}`;
    return { ok: false, said: words.slice(0, 600) };
  }
  return { ok: true, said: result.structuredContent ?? null };
}

/** The plugin, on `settings` (its `grants`, `mcp.resource` and `issuer`) and the jwt plugin's options. `send` is the door's transport. */
export const shareRequests = (settings, jwtOptions, send = fetch) => {
  const grants = settings.grants;
  const refused = (status, message) => new APIError(status, { message });
  // The team and the owners of its organization, as the organization plugin keeps them.
  const teamOf = async (adapter, teamId) => {
    const team = await adapter.findOne({ model: 'team', where: [{ field: 'id', value: teamId }] });
    if (!team) return null;
    const members = await adapter.findMany({ model: 'member', where: [{ field: 'organizationId', value: team.organizationId }] });
    return { team, owners: members.filter(owns).map(member => member.userId).sort() };
  };
  const personOf = async (adapter, id) => {
    const user = await adapter.findOne({ model: 'user', where: [{ field: 'id', value: id }] });
    return user ? { id: user.id, name: user.name?.trim() || null, email: user.email } : { id, name: null, email: null };
  };
  const shown = async (adapter, row, me) => ({
    id: row.id, tool: row.tool, computer: row.computer, status: row.status,
    asked_at: new Date(row.createdAt).toISOString(), decided_at: row.decidedAt ? new Date(row.decidedAt).toISOString() : null,
    team: { id: row.teamId, name: (await adapter.findOne({ model: 'organization', where: [{ field: 'id', value: row.organizationId }] }))?.name ?? null },
    asked_by: await personOf(adapter, row.askedBy), yours_to_decide: row.ownerId === me, label: grantLabel(grants, row.teamId, row.tool),
    said: row.said ?? null,
  });
  const update = (adapter, id, fields) => adapter.update({ model: 'shareRequest', where: [{ field: 'id', value: id }], update: fields });
  return {
    id: 'share-requests',
    schema: {
      shareRequest: {
        fields: {
          teamId: { type: 'string', required: true, references: { model: 'team', field: 'id', onDelete: 'cascade' } },
          organizationId: { type: 'string', required: true, references: { model: 'organization', field: 'id', onDelete: 'cascade' } },
          ownerId: { type: 'string', required: true, references: { model: 'user', field: 'id', onDelete: 'cascade' } },
          askedBy: { type: 'string', required: true, references: { model: 'user', field: 'id', onDelete: 'cascade' } },
          tool: { type: 'string', required: true },
          computer: { type: 'string', required: true },
          status: { type: 'string', required: true },
          said: { type: 'string', required: false },
          createdAt: { type: 'date', required: true },
          decidedAt: { type: 'date', required: false },
        },
      },
    },
    endpoints: {
      // A member of a team asks its owner to let the team run `tool` on `computer`. Asking again while one waits answers that one.
      askToShare: createAuthEndpoint(SHARE_REQUEST_PATHS.ask, { method: 'POST', use: [sessionMiddleware] }, async ctx => {
        const me = ctx.context.session.user.id;
        const { teamId, tool, computer } = ctx.body ?? {};
        if (typeof teamId !== 'string' || !ID.test(teamId)) throw refused('BAD_REQUEST', 'teamId names the team you ask as.');
        if (typeof tool !== 'string' || !TOOL.test(tool)) throw refused('BAD_REQUEST', 'tool is a tool id, tool: and its name.');
        if (typeof computer !== 'string' || !COMPUTER.test(computer)) throw refused('BAD_REQUEST', 'computer names the owner\'s computer the tool runs on.');
        const adapter = ctx.context.adapter;
        const inTeam = await adapter.findOne({ model: 'teamMember', where: [{ field: 'teamId', value: teamId }, { field: 'userId', value: me }] });
        const found = inTeam ? await teamOf(adapter, teamId) : null;
        if (!found) throw refused('FORBIDDEN', 'Only a member of the team may ask its owner to share with it.');
        if (found.owners.includes(me)) throw refused('BAD_REQUEST', 'You own this team, so there is nobody to ask.');
        if (!found.owners.length) throw refused('BAD_REQUEST', 'This team has no owner to ask.');
        const same = [{ field: 'teamId', value: teamId }, { field: 'askedBy', value: me }, { field: 'tool', value: tool }, { field: 'computer', value: computer }, { field: 'status', value: STATUS.waiting }];
        const row = await adapter.findOne({ model: 'shareRequest', where: same }) ?? await adapter.create({ model: 'shareRequest', forceAllowId: true, data: {
          id: randomUUID(), teamId, organizationId: found.team.organizationId, ownerId: found.owners[0], askedBy: me, tool, computer,
          status: STATUS.waiting, createdAt: new Date(),
        } });
        return ctx.json(await shown(adapter, row, me));
      }),
      // The requests waiting for this person's decision, then the ones they decided, then the ones they asked; newest first in each.
      listShareRequests: createAuthEndpoint(SHARE_REQUEST_PATHS.list, { method: 'GET', use: [sessionMiddleware] }, async ctx => {
        const me = ctx.context.session.user.id;
        const adapter = ctx.context.adapter;
        const newest = { field: 'createdAt', direction: 'desc' };
        const mine = await adapter.findMany({ model: 'shareRequest', where: [{ field: 'ownerId', value: me }], sortBy: newest, limit: grants.most_listed });
        const asked = await adapter.findMany({ model: 'shareRequest', where: [{ field: 'askedBy', value: me }], sortBy: newest, limit: grants.most_listed });
        const rows = [...mine.filter(row => row.status === STATUS.waiting), ...mine.filter(row => row.status !== STATUS.waiting), ...asked];
        return ctx.json({ requests: await Promise.all(rows.map(row => shown(adapter, row, me))) });
      }),
      // The owner's decision on one waiting request: refuse keeps nothing; allow keeps the grant at the owner's computer with the
      // owner's own pass and marks the request allowed only when the engine kept it.
      decideShareRequest: createAuthEndpoint(SHARE_REQUEST_PATHS.decide, { method: 'POST', use: [sessionMiddleware] }, async ctx => {
        const me = ctx.context.session.user.id;
        const { id, decision } = ctx.body ?? {};
        if (typeof id !== 'string' || !ID.test(id) || !['allow', 'refuse'].includes(decision)) throw refused('BAD_REQUEST', 'id names a request and decision is allow or refuse.');
        const adapter = ctx.context.adapter;
        const row = await adapter.findOne({ model: 'shareRequest', where: [{ field: 'id', value: id }] });
        if (!row || row.ownerId !== me) throw refused('NOT_FOUND', 'No request of yours has that id.');
        if (row.status !== STATUS.waiting) throw refused('BAD_REQUEST', `This request was ${row.status} already.`);
        const found = await teamOf(adapter, row.teamId);
        if (!found?.owners.includes(me)) throw refused('FORBIDDEN', 'Only the team\'s owner decides its requests.');
        if (decision === 'refuse') return ctx.json(await shown(adapter, await update(adapter, id, { status: STATUS.refused, decidedAt: new Date(), said: null }), me));
        const pass = await getJwtToken(ctx, jwtOptions);
        const kept = await callTheDoor(settings.mcp.resource, grants, pass, keepCall(grants, settings.issuer, row, `share-request-${row.id}`), send)
          .catch(error => ({ ok: false, said: `the door could not be reached: ${error.message}` }));
        const done = await update(adapter, id, kept.ok ? { status: STATUS.allowed, decidedAt: new Date(), said: null } : { said: kept.said });
        if (!kept.ok) ctx.setStatus(502);
        return ctx.json(await shown(adapter, done, me));
      }),
    },
  };
};
