// A keep with no links (workflow:keep-a-thing's record step, Dec 10 2026 12:06 AM CST: a render of the Ethos forehand short,
// content {facts, identity, set_by: {}, state, title}, no set, no parent) records a first version of a new thing of a kind that
// has no merge rule, and answers done: never "Cannot convert undefined or null to object".
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { runOp } from '../do-work/merge.ts';
import { startThrowaway, type Throwaway } from './database.ts';

const OWNER = 'owner_for_who_runs_it';
let db: Throwaway;
before(async () => { db = await startThrowaway([OWNER]); });
after(async () => { await db?.stop(); });

const content = {
  facts: { accepted_by: 'brian', duration_s: 31.233, file_identity: '1f:' + 'f'.repeat(64), fps: 30, role: 'final' },
  identity: '1f:' + 'f'.repeat(64), set_by: {}, state: 'working', title: 'Effortless forehands, part 1: v32 final',
};

// The owner's own rule rows, as read from ethos_for_who_runs_it on Dec 10 2026: main takes no variant (a sql check), and a frozen ref.
const MAIN_RULE = { refs: 'main', movers: ['*'], for_kind: '*', checks: [{ check: 'never-takes-a-variant', runner: 'sql', why: 'A delivery variant is its own line.',
  spec: "select $merged::text as merged where exists (select 1 from public.ref_heads h where h.thing = $thing::text and h.ref like 'variant/%' and h.head = $merged::text)" }] };

// workflow:keep-a-thing binds optional inputs (set, parent, ref, run, expected, note) with omit_if_missing; a binding that reaches
// the tool as null means "not given", never a value to walk (Dec 10 2026: Object.entries(null) answers "Cannot convert undefined
// or null to object" and the record refuses).
test('optional inputs that arrive as null are not given', async () => {
  const done = await runOp({ op: 'record', database: OWNER, by: 'actor:tester', thing: 'thing:ethos:render:v33-final', kind: 'render', content,
    set: null, parent: null, ref: null, run: null, expected: null, note: null, rules_from: null, why: 'kept by workflow:keep-a-thing' } as never, db.io);
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.equal(done.ref, 'main');
});

// A step that fills content from an earlier step's answer and finds none hands in nothing or null: refused by name, not a JS TypeError.
test('a record with no content, null content or a list is refused with its reason', async () => {
  const ask = (more: Record<string, unknown>) => runOp({ op: 'record', database: OWNER, by: 'actor:tester', thing: 'thing:ethos:render:v34-final', kind: 'render', ...more } as never, db.io);
  await assert.rejects(ask({}), /record needs content or set: a step that fills content/);
  await assert.rejects(ask({ content: null }), /content must be an object .*it is null/);
  await assert.rejects(ask({ content: [] }), /content must be an object .*it is a list/);
  await assert.rejects(ask({ content: 'text' }), /content must be an object .*it is string/);
});

// The same id kept twice with its facts changed the second time (the lead's case, Dec 10 2026): the second keep is a version on top of the first.
// workflow:keep-a-thing names the head it read as the parent of every replacement (a replacement with neither parent nor
// expected is refused since Dec 12 2026); an identical retry needs neither.
test('the same thing recorded twice, with facts changed the second time, makes a second version whose parent is the first', async () => {
  const again = (facts: Record<string, unknown>, parent?: string | null) => runOp({ op: 'record', database: OWNER, by: 'actor:tester', thing: 'thing:ethos:render:twice', kind: 'render',
    content: { ...content, facts }, why: 'kept by workflow:keep-a-thing', ...(parent === undefined ? {} : { parent }) } as never, db.io);
  const first = await again({ role: 'final', full_render_count: 1 });
  const second = await again({ role: 'final', full_render_count: 2 }, first.version);
  assert.equal(first.status, 'done', JSON.stringify(first));
  assert.equal(second.status, 'done', JSON.stringify(second));
  assert.notEqual(second.version, first.version);
  assert.deepEqual(second.parents, [first.version]);
  assert.equal((await again({ role: 'final', full_render_count: 2 })).status, 'same');
});

test('a keep that passes no links, no set and no parent records its first version', async () => {
  await db.plain(OWNER, `insert into public.things (id, kind, title, facts, made_by) values ('ref_rule:*:main-never-takes-a-variant', 'ref_rule', 'rule', $1::jsonb, 'actor:tester')`, [JSON.stringify(MAIN_RULE)]);
  const done = await runOp({ op: 'record', database: OWNER, by: 'actor:tester', thing: 'thing:ethos:render:v32-final', kind: 'render', content, why: 'kept by workflow:keep-a-thing' } as never, db.io);
  assert.equal(done.status, 'done', JSON.stringify(done));
  const [row] = await db.plain(OWNER, 'select head from public.things where id = $1', ['thing:ethos:render:v32-final']);
  assert.equal(row?.head ?? done.version, done.version);
});
