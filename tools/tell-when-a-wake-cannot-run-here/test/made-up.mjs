// tools/tell-when-a-wake-cannot-run-here/test/made-up.mjs
//
// The made-up engine door and findings table the tests of tool:tell-when-a-wake-cannot-run-here share.
import assert from 'node:assert/strict';

export const MAC = 'f596fa0076f6c620';
export const ELESTIO = 'jibran-rents-himself';
export const INPUT = {
  here: MAC,
  others: [ELESTIO],
  owners: { [ELESTIO]: 'main dude sign in and other stuff', '*': 'person' },
  credential_name: 'made-up-findings-connection',
  findings: { table: 'public.calendar_tasks', pursuit: 'example_pursuit', placed_by: 'runs-here-alarm' },
  time_zone: 'America/Chicago',
  why: 'every 10 minutes',
};
export const DOOR = { url: 'http://127.0.0.1:9/mcp', capability: 'made-up-capability', tools_resource: '@tools-made-up' };
export const NOW = () => new Date('2026-12-04T03:41:00Z');

/** A made-up engine door: `pages` are the wake:list answers in order (or a refusal {status, body}); `reach` answers each
 *  pinned answer check by its pin ({status, body}; a computer that lists one tool when none is given). Every call is kept
 *  in `calls`. `run(sent)` answers each tools:run ({status?, body}). */
export function madeUpDoor({ pages = [{ wakes: [], next: null }], reach = {}, run = null } = {}) {
  const calls = [];
  const reply = (status, body) => ({ ok: status === 200, status, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, { body, headers }) => {
    assert.equal(url, 'http://127.0.0.1:9/call', 'the plain call route');
    assert.equal(headers.authorization, 'Bearer made-up-capability');
    const sent = JSON.parse(body);
    calls.push(sent);
    if (sent.method === 'wake:list') {
      assert.equal(sent.address, '@own-records');
      const page = pages[calls.filter(one => one.method === 'wake:list').length - 1];
      return page.status ? reply(page.status, page.body) : reply(200, page);
    }
    if (sent.method === 'tools:list') {
      assert.equal(sent.address, '@tools-made-up');
      assert.deepEqual(sent.input, { limit: 1, fields: ['id'] }, 'exactly the engine\'s answer check (run_route.json answer_check.input)');
      assert.equal(sent.pins?.length, 1, 'pinned to the one computer asked');
      const answer = reach[sent.pins[0]] ?? { status: 200, body: { tools: [{ id: 'tool:accept-or-pass-on-a-ranked-record' }], next: 'workshop/tool:accept-or-pass-on-a-ranked-record' } };
      return reply(answer.status, answer.body);
    }
    if (sent.method === 'tools:run' && run) {
      assert.equal(sent.address, '@tools-made-up');
      const answer = await run(sent);
      return reply(answer.status ?? 200, answer.body);
    }
    throw new Error(`no such method ${sent.method}`);
  };
  return { fetchImpl, calls };
}

/** A made-up findings table: rows by id, answering the four statements tell.mjs sends. */
export function madeUpStore(rows = new Map()) {
  const said = [];
  const query = async (sql, params) => {
    said.push(sql.split(' ')[0]);
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return { rows: [] };
    if (sql.startsWith('INSERT INTO public.calendar_tasks')) {
      const [id, title, description, pursuit, placedBy, assignee, plainTitle, plainDetail] = params;
      const kept = rows.get(id);
      if (!kept || kept.status !== 'To do') {
        rows.set(id, { id, title, description, status: 'To do', pursuit, placed_by: placedBy, assignee, plain_title: plainTitle, plain_detail: plainDetail });
      }
      return { rows: [] };
    }
    if (sql.startsWith('SELECT id FROM public.calendar_tasks')) {
      const [placedBy, like] = params;
      const start = like.slice(0, -1);
      return { rows: [...rows.values()].filter(row => row.placed_by === placedBy && row.status === 'To do' && row.id.startsWith(start)).map(({ id }) => ({ id })) };
    }
    if (sql.startsWith('UPDATE public.calendar_tasks')) {
      const [words, id, placedBy] = params;
      const row = rows.get(id);
      if (!row || row.placed_by !== placedBy || row.status !== 'To do') return { rows: [] };
      Object.assign(row, { status: 'Done', description: row.description + words });
      return { rows: [{ id }] };
    }
    throw new Error(`a statement the made-up store does not take: ${sql}`);
  };
  return { rows, said, connect: async connection => {
    assert.equal(connection, 'postgres://made-up');
    return { query, end: async () => {} };
  } };
}

