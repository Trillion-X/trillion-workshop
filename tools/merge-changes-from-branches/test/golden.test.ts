// Golden: every case of ../read-data/golden-cases.json.
//   File cases: three-way.ts classifyTool with real git merge-file settles to the tree land_paths.merged_tree made of the same
//   three trees (except where the table says this tool is stricter), and ways.ts mergeContent (k = 1, every path `lines`, files
//   held as 1f: identities) settles to the very same tree and conflicts on exactly the same cases (law L5).
//   Unit cases: mergeContent gives the merged content, conflicts, notes, renames, shard counts, tool calls and kept bytes the
//   table names; the same inputs give the same identity (law L2); every order of the sides gives the same answer (law L3); and a
//   merge of merges (a fan-in tree) gives the same content where the case says so (law L6).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { classifyTool, type Verdict } from '../read-data/three-way.ts';
import { mergeText } from '../read-data/merge-text.ts';
import { chooseRule, identityOf, isObject, type Json, type Rule, type Value } from '../read-data/units.ts';
import { mergeByFanIn, mergeContent, type Hooks, type Merged, type Side, type ToolAnswer } from '../read-data/ways.ts';

type Texts = Record<string, string>;
type FileCase = { name: string; base: Texts; project: Texts; upstream: Texts; files: Record<string, Verdict>; tool: string;
  land_paths: 'conflict' | Texts; differs_from_land_paths?: string };
type UnitCase = {
  name: string; kind?: string; rule?: Rule; rules?: Rule[][]; base?: Json; sides: { ref: string; value?: Json }[];
  virtual?: { base?: Json; sides: { ref: string; value?: Json }[] };
  bytes?: Texts; not_kept?: string[]; no_tools?: boolean;
  merged: Json; conflicts: string[]; notes?: Json[]; renames?: Json[]; shards?: { opened: number; skipped: number };
  tool_calls?: number; kept?: number; merge_of_merges?: boolean; max_parents?: number; fan_in_merges?: number;
};
const table = JSON.parse(readFileSync(new URL('../read-data/golden-cases.json', import.meta.url), 'utf8')) as { cases: FileCase[]; unit_cases: UnitCase[] };
const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);
const PROJECT_SIDE = new Set(['same', 'project-only', 'deleted-project', 'renamed-project']);

test('the table has the cases the plan names', () => {
  assert.ok(table.cases.length >= 15);
  assert.ok(table.unit_cases.length >= 40, `${table.unit_cases.length} unit cases`);
  const names = table.unit_cases.map(c => c.name).join('\n');
  for (const word of ['row', 'sequence', 'set', 'sum', 'precedence', 'derive', 'together', 'not kept', 'N = 3', 'N = 7', 'criss-cross', 'falls to the \\* rule']) {
    assert.match(names, new RegExp(word), word);
  }
  assert.equal(new Set(table.unit_cases.map(c => c.name)).size, table.unit_cases.length, 'case names are distinct');
});

/** The tree a file case settles to by classifyTool and git merge-file (as offer-changes does). */
function classifySettled(c: FileCase): 'conflict' | Texts {
  const digests = (texts: Texts) => Object.fromEntries(Object.entries(texts).map(([path, value]) => [path, makeHashCodeHexFromBytes(bytes(value)).slice(3)]));
  const merged = new Map<string, string>();
  const classified = classifyTool(digests(c.base) as never, digests(c.project) as never, digests(c.upstream) as never, path => {
    const [b, l, u] = [c.base[path], c.project[path], c.upstream[path]];
    if (b === undefined || l === undefined || u === undefined) return false;
    const merge = mergeText(bytes(l), bytes(b), bytes(u), path);
    if (merge.ok) merged.set(path, text(merge.bytes));
    return merge.ok;
  });
  assert.deepEqual(classified.files, c.files);
  assert.equal(classified.tool, c.tool);
  if (classified.tool === 'both-conflict') return 'conflict';
  return Object.fromEntries(Object.entries(classified.files)
    .map(([path, verdict]): [string, string | undefined] => [path, verdict === 'both-clean' ? merged.get(path) : PROJECT_SIDE.has(verdict) ? c.project[path] : c.upstream[path]])
    .filter((entry): entry is [string, string] => entry[1] !== undefined));
}

/** The tree a file case settles to by the N-way fold with k = 1: files as 1f: identities, bytes read and kept in memory. */
async function foldSettled(c: FileCase): Promise<'conflict' | Texts> {
  const store = new Map<string, Uint8Array>();
  const keep = (data: Uint8Array) => { const id = makeHashCodeHexFromBytes(data); store.set(id, data); return id; };
  const ids = (texts: Texts) => Object.fromEntries(Object.entries(texts).map(([path, value]) => [path, keep(bytes(value))]));
  const done = await mergeContent({
    base: ids(c.base), sides: [{ ref: 'project', value: ids(c.project) }, { ref: 'upstream', value: ids(c.upstream) }],
    rule: { units: { '*': 'lines' } }, hooks: { readBytes: id => store.get(id) ?? null, keepBytes: keep },
  });
  if (done.conflicts.length > 0) return 'conflict';
  return Object.fromEntries(Object.entries(done.content as Record<string, string>).map(([path, id]) => [path, text(store.get(id)!)]));
}

for (const c of table.cases) {
  test(`golden file case: ${c.name}`, async () => {
    const settled = classifySettled(c);
    if (c.differs_from_land_paths) {
      assert.notDeepEqual(settled, c.land_paths, 'a case marked as differing must differ');
      assert.equal(settled, 'conflict', 'where this tool differs from land_paths it is stricter: a conflict');
    } else {
      assert.deepEqual(settled, c.land_paths);
    }
    assert.deepEqual(await foldSettled(c), settled, 'law L5: the N-way fold at k = 1 settles exactly as classifyTool');
  });
}

/** The test's tools, by id: what a derive or tool way would ask a real tool. */
function testTools(calls: { count: number }): (tool: string, input: Json) => ToolAnswer {
  return (tool, input) => {
    calls.count += 1;
    const asked = input as { content?: { items?: Json[] }; sides?: { value: Json }[] };
    if (tool === 'tool:count-the-items') return { value: (asked.content?.items ?? []).length };
    if (tool === 'tool:join-the-titles') {
      const titles = (asked.content?.items ?? []).map(item => (item as { title: string }).title);
      return { values: { summary: titles.join(', '), summary_run: 'run:derive' } };
    }
    if (tool === 'tool:longer-text-wins') {
      const values = (asked.sides ?? []).map(side => side.value as string).sort((x, y) => y.length - x.length);
      return values.length > 1 && values[0].length === values[1].length ? { conflict: 'equal length' } : { value: values[0] };
    }
    if (tool === 'tool:refuse') return { conflict: 'this tool never merges' };
    throw new Error(`no test tool ${tool}`);
  };
}

/** Puts identities in place of "@bytes:NAME", and a conflict place as {"$conflict": its way}. */
function substitute(value: Value, names: Map<string, string>): Value {
  if (typeof value === 'string' && value.startsWith('@bytes:')) {
    const id = names.get(value.slice(7));
    assert.ok(id, `the case names bytes ${value} it does not hold`);
    return id;
  }
  if (Array.isArray(value)) return value.map(item => substitute(item, names) as Json);
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, names) as Json]));
  return value;
}
function shownConflicts(value: Value): Value {
  if (Array.isArray(value)) return value.map(item => shownConflicts(item) as Json);
  if (isObject(value)) {
    if ('$conflict' in value) return { $conflict: (value.$conflict as { on: string }).on };
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shownConflicts(item) as Json]));
  }
  return value;
}

type Run = { merged: Merged; calls: number; kept: number };
async function runUnitCase(c: UnitCase, order: (sides: Side[]) => Side[] = sides => sides): Promise<Run & { names: Map<string, string> }> {
  const names = new Map(Object.entries(c.bytes ?? {}).map(([name, value]) => [name, makeHashCodeHexFromBytes(bytes(value))]));
  const store = new Map(Object.entries(c.bytes ?? {}).filter(([name]) => !(c.not_kept ?? []).includes(name)).map(([, value]) => [makeHashCodeHexFromBytes(bytes(value)), bytes(value)]));
  const calls = { count: 0 };
  let kept = 0;
  const hooks: Hooks = {
    readBytes: id => store.get(id) ?? null,
    keepBytes: data => { kept += 1; const id = makeHashCodeHexFromBytes(data); store.set(id, data); return id; },
    callTool: c.no_tools ? undefined : testTools(calls),
  };
  const rule = c.rules ? chooseRule(c.kind ?? '', c.rules).rule : c.rule;
  const sidesOf = (list: { ref: string; value?: Json }[]): Side[] => list.map(side => ({ ref: side.ref, value: substitute(side.value, names) }));
  let base = substitute(c.base, names);
  if (c.virtual) base = (await mergeContent({ base: substitute(c.virtual.base, names), sides: sidesOf(c.virtual.sides), rule, kind: c.kind, hooks })).content;
  const merged = await mergeContent({ base, sides: order(sidesOf(c.sides)), rule, kind: c.kind, hooks });
  return { merged, calls: calls.count, kept, names };
}

for (const c of table.unit_cases) {
  test(`golden unit case: ${c.name}`, async () => {
    const { merged, calls, kept, names } = await runUnitCase(c);
    assert.deepEqual(shownConflicts(merged.content), substitute(c.merged, names));
    assert.deepEqual(merged.conflicts.map(conflict => conflict.path), [...c.conflicts].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y))));
    for (const conflict of merged.conflicts) assert.ok(conflict.why.length > 0, 'every conflict says why');
    if (c.notes) assert.deepEqual(merged.notes, c.notes);
    if (c.renames) assert.deepEqual(merged.renames, c.renames);
    if (c.shards) assert.deepEqual(merged.shards, c.shards);
    if (c.tool_calls !== undefined) assert.equal(calls, c.tool_calls, 'tool calls');
    if (c.kept !== undefined) assert.equal(kept, c.kept, 'bytes kept');

    // L2: the same inputs give the same identity; L3: any order of the sides gives the same answer.
    const again = await runUnitCase(c, sides => [...sides].reverse());
    assert.equal(identityOf(again.merged.content), identityOf(merged.content), 'law L2/L3: reversed sides, same content');
    assert.deepEqual(again.merged.conflicts, merged.conflicts, 'law L3: reversed sides, same conflicts');
    const rotated = await runUnitCase(c, sides => [...sides.slice(1), sides[0]]);
    assert.equal(identityOf(rotated.merged.content), identityOf(merged.content), 'law L3: rotated sides, same content');

    if (c.merge_of_merges) {
      const fanned = await mergeByFanIn({
        base: substitute(c.base, names), sides: c.sides.map(side => ({ ref: side.ref, value: substitute(side.value, names) })),
        rule: c.rules ? chooseRule(c.kind ?? '', c.rules).rule : c.rule, maxParents: c.max_parents ?? 2,
      });
      assert.deepEqual(fanned.content, merged.content, 'law L6: a merge of merges equals the N-way merge');
      assert.deepEqual(fanned.conflicts, [], 'law L6: the merge of merges is clean too');
      if (c.fan_in_merges !== undefined) assert.equal(fanned.merges, c.fan_in_merges, 'merges in the fan-in tree');
    }
  });
}
