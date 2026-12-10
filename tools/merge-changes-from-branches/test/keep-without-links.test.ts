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
const MAIN_RULE = { refs: 'main', undo: 'retract', movers: ['*'], for_kind: '*', checks: [{ check: 'never-takes-a-variant', runner: 'sql', why: 'A delivery variant is its own line.',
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

test('a keep that passes no links, no set and no parent records its first version', async () => {
  await db.plain(OWNER, `insert into public.things (id, kind, title, facts, made_by) values ('ref_rule:*:main-never-takes-a-variant', 'ref_rule', 'rule', $1::jsonb, 'actor:tester')`, [JSON.stringify(MAIN_RULE)]);
  const done = await runOp({ op: 'record', database: OWNER, by: 'actor:tester', thing: 'thing:ethos:render:v32-final', kind: 'render', content, why: 'kept by workflow:keep-a-thing' } as never, db.io);
  assert.equal(done.status, 'done', JSON.stringify(done));
  const [row] = await db.plain(OWNER, 'select head from public.things where id = $1', ['thing:ethos:render:v32-final']);
  assert.equal(row?.head ?? done.version, done.version);
});
