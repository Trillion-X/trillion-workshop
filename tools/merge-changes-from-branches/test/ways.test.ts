// Adversarial: the edges the golden table does not show one by one. Bytes are never merged except as text by `lines`; a kind
// with no rule falls to `*`; a broken rule is refused, never guessed; the most specific pattern wins; an ordered sequence does
// not commute where fields do; a merge of merges equals the N-way merge; sharding never changes an answer; the fan-in tree
// never exceeds max_parents.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { CompiledRule, RuleError, chooseRule, identityOf, pathTokens, printPath, units, type Json, type Rule } from '../read-data/units.ts';
import { fanIn, mergeByFanIn, mergeContent, mergeOrder, type Hooks, type Side } from '../read-data/ways.ts';

const bytes = (text: string) => new TextEncoder().encode(text);
const idOf = (text: string) => makeHashCodeHexFromBytes(bytes(text));

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest]));
}

test('bytes are never merged: an identity is one atomic value, and nothing is read or kept', async () => {
  let reads = 0;
  let keeps = 0;
  const hooks: Hooks = { readBytes: () => { reads += 1; return bytes('x\n'); }, keepBytes: () => { keeps += 1; return idOf('kept'); } };
  const done = await mergeContent({
    base: { picture: idOf('a') }, sides: [{ ref: 'main', value: { picture: idOf('b') } }, { ref: 'track/b', value: { picture: idOf('c') } }], hooks,
  });
  assert.deepEqual(done.conflicts.map(conflict => [conflict.path, conflict.on]), [['picture', 'atomic']]);
  assert.equal(reads, 0);
  assert.equal(keeps, 0);
  // Even a `set` or `sum` rule never opens bytes: a set of identities keeps and drops whole identities.
  const asSet = await mergeContent({
    base: { shots: [idOf('a')] }, sides: [{ ref: 'main', value: { shots: [idOf('a'), idOf('b')] } }, { ref: 'track/b', value: { shots: [] } }],
    rule: { units: { shots: 'set' } }, hooks,
  });
  assert.deepEqual(asSet.content, { shots: [idOf('b')] });
  assert.equal(reads + keeps, 0);
});

test('lines over bytes with no keeper conflicts rather than answer bytes nobody kept', async () => {
  const store = new Map([[idOf('a\nb\nc\nd\n'), bytes('a\nb\nc\nd\n')], [idOf('A\nb\nc\nd\n'), bytes('A\nb\nc\nd\n')], [idOf('a\nb\nc\nD\n'), bytes('a\nb\nc\nD\n')]]);
  const done = await mergeContent({
    base: { body: idOf('a\nb\nc\nd\n') }, sides: [{ ref: 'main', value: { body: idOf('A\nb\nc\nd\n') } }, { ref: 'track/b', value: { body: idOf('a\nb\nc\nD\n') } }],
    rule: { units: { body: 'lines' } }, hooks: { readBytes: id => store.get(id) ?? null },
  });
  assert.deepEqual(done.conflicts.map(conflict => conflict.on), ['bytes']);
  // One side holding bytes and the other plain text is never merged.
  const mixed = await mergeContent({
    base: { body: 'a\n' }, sides: [{ ref: 'main', value: { body: idOf('A\n') } }, { ref: 'track/b', value: { body: 'b\n' } }], rule: { units: { body: 'lines' } },
  });
  assert.deepEqual(mixed.conflicts.map(conflict => conflict.on), ['shape']);
});

test('a kind with no rule falls to *, and with no * to the shape default', () => {
  const owner: Rule[] = [{ for_kind: 'kind-a', units: { tags: 'set' } }];
  const agency: Rule[] = [{ for_kind: '*', units: { '**': 'shape' }, max_parents: 64 }, { for_kind: 'kind-b', units: { tags: 'atomic' } }];
  assert.deepEqual(chooseRule('kind-a', [owner, agency]), { rule: owner[0], layer: 0 });
  assert.deepEqual(chooseRule('kind-b', [owner, agency]), { rule: agency[1], layer: 1 });
  assert.deepEqual(chooseRule('kind-never-named', [owner, agency]), { rule: agency[0], layer: 1 });
  assert.deepEqual(chooseRule('kind-never-named', [owner]), { rule: {}, layer: null });
  assert.equal(new CompiledRule(chooseRule('kind-never-named', [owner]).rule).specAt([{ key: 'tags' }], [['a']]).way, 'atomic');
});

test('a broken rule is refused in plain words, never guessed', () => {
  assert.throws(() => new CompiledRule({ units: { title: 'newest-wins' } }), (error: Error) => error instanceof RuleError && /newest-wins/.test(error.message));
  assert.throws(() => new CompiledRule({ units: { identity: { way: 'derive' } } }), RuleError);
  assert.throws(() => new CompiledRule({ units: { a: { way: 'atomic', together: ['a', '**.b'] } } }), RuleError);
  assert.throws(() => new CompiledRule({ units: { 'a..b': 'atomic' } }), RuleError);
  assert.throws(() => new CompiledRule({ units: { a: { way: 'atomic', derive_when: 'unit_changes' } } }), RuleError);
  assert.throws(() => new CompiledRule(JSON.parse('{"units":{"a":{"way":"derive","tool":"replay","derive_when":"always"}}}')), RuleError);
});

test('derive can keep its edit and receipt when branches only change metadata', async () => {
  const base = { edit: 'edit-1', receipt: 'receipt-1', title: 'first', tags: ['sport'] };
  const sides = [
    { ref: 'title', value: { ...base, title: 'updated' } },
    { ref: 'tags', value: { ...base, tags: ['coaching'] } },
  ];
  const edit = { way: 'derive', tool: 'replay', together: ['receipt'] };
  const rule: Rule = { units: { edit: { ...edit, derive_when: 'unit_changes' } } };

  const unchanged = await mergeContent({ base, sides, rule });
  assert.deepEqual(unchanged.conflicts, []);
  assert.deepEqual(unchanged.content, { ...base, title: 'updated', tags: ['coaching'] });

  let calls = 0;
  const hooks: Hooks = { callTool: () => {
    calls += 1;
    return { values: { edit: 'edit-2', receipt: 'receipt-2' } };
  } };
  const changed = await mergeContent({ base, sides: [sides[0], { ...sides[1], value: { ...sides[1].value, edit: 'new' } }], rule, hooks });
  assert.deepEqual(changed.conflicts, []);
  assert.deepEqual(changed.content, { edit: 'edit-2', receipt: 'receipt-2', title: 'updated', tags: ['coaching'] });
  assert.equal(calls, 1);

  const defaults = await mergeContent({ base, sides, rule: { units: { edit } }, hooks });
  assert.deepEqual(defaults.content, changed.content);
  assert.equal(calls, 2);
});

test('derive retains the complete base group when its edit is unchanged', async () => {
  const edit = { way: 'derive', tool: 'replay', derive_when: 'unit_changes' } as const;
  const rule: Rule = { units: { edit: { ...edit, together: ['receipt'] } } };
  const base = { edit: 'edit-1', receipt: 'receipt-1', title: 'first' };
  const sides = [
    { ref: 'a', value: { ...base, receipt: 'other', title: 'updated' } },
    { ref: 'b', value: { ...base, title: 'updated' } },
  ];
  for (const order of permutations(sides)) {
    const merged = await mergeContent({ base, sides: order, rule });
    assert.deepEqual(merged.conflicts, []);
    assert.deepEqual(merged.content, { ...base, title: 'updated' });
  }

  const historical = { edit: 'edit-1', title: 'first' };
  const addedReceipt = await mergeContent({ base: historical, sides: [
    { ref: 'a', value: { ...historical, receipt: 'other' } },
    { ref: 'b', value: { ...historical, title: 'updated' } },
  ], rule });
  assert.deepEqual(addedReceipt.content, { ...historical, title: 'updated' });

  const first = { id: 'a', edit: 'edit-a', receipt: 'receipt-a', title: 'a' };
  const second = { id: 'b', edit: 'edit-b', receipt: 'receipt-b', title: 'b' };
  const items = await mergeContent({ base: { items: [first, second] }, sides: [
    { ref: 'a', value: { items: [{ ...first, receipt: 'other', title: 'updated a' }, second] } },
    { ref: 'b', value: { items: [first, { ...second, title: 'updated b' }] } },
  ], rule: { units: { items: { way: 'sequence', key: 'id' }, 'items[].edit': { ...edit, together: ['items[].receipt'] } } } });
  assert.deepEqual(items.conflicts, []);
  assert.deepEqual(items.content, { items: [{ ...first, title: 'updated a' }, { ...second, title: 'updated b' }] });
});

test('the most specific pattern wins, then the shape default', () => {
  const rule = new CompiledRule({ units: { '**': 'shape', 'facts.**': 'atomic', 'facts.cues': { way: 'sequence', key: 'cue_id' }, 'facts.cues[].text': 'lines', 'facts.*': 'sum' } });
  const at = (...segs: ({ key: string } | { at: string; by: string })[]) => rule.specAt(segs, [{}]).way;
  assert.equal(at({ key: 'facts' }, { key: 'cues' }, { at: 'c1', by: 'cue_id' }, { key: 'text' }), 'lines');
  assert.equal(at({ key: 'facts' }, { key: 'cues' }), 'sequence');
  assert.equal(at({ key: 'facts' }, { key: 'views' }), 'sum');
  assert.equal(at({ key: 'facts' }, { key: 'a' }, { key: 'b' }), 'atomic');
  assert.equal(at({ key: 'title' }), 'map', 'the shape way with an object value is map');
  assert.equal(rule.specAt([{ key: 'title' }], ['text']).way, 'atomic');
});

test('paths: a key holding a dot is quoted when printed and read back the same way; the old form still reads', () => {
  const rule = new CompiledRule({ units: { 'files["clip.mp4"]': 'lines', 'facts.cues': { way: 'sequence', key: 'cue_id' } } });
  assert.equal(rule.specAt([{ key: 'files' }, { key: 'clip.mp4' }], ['x']).way, 'lines');
  assert.equal(rule.specAt([{ key: 'files' }, { key: 'clip' }, { key: 'mp4' }], ['x']).way, 'atomic', 'a quoted key is one key, never two');
  assert.equal(printPath([{ key: 'files' }, { key: 'clip.mp4' }]), 'files["clip.mp4"]');
  assert.equal(printPath([{ key: 'facts' }, { key: 'cues' }, { at: 'c-14', by: 'cue_id' }, { key: 'text' }]), 'facts.cues[c-14].text');
  assert.equal(printPath([{ key: 'a"b' }, { key: '*' }, { at: '#x', by: 'id' }]), '["a\\"b"]["*"][#"#x"]');
  for (const text of ['files["clip.mp4"]', 'facts.cues[c-14].text', '["a\\"b"]["*"][#"#x"]', 'files["x"].y["z.w"][]']) {
    assert.ok(pathTokens(text).length > 0, text);
  }
  assert.deepEqual(pathTokens('files["clip.mp4"].size'), [{ name: 'files' }, { key: 'clip.mp4' }, { name: 'size' }]);
  assert.throws(() => pathTokens('files["clip.mp4'), RuleError);
  assert.throws(() => pathTokens('a.'), RuleError);
});

test('units: a row opens into its fields, a sequence into its elements and one order unit', () => {
  const found = units({ title: 'T', facts: { cues: [{ cue_id: 'c1', text: 'a' }, { cue_id: 'c2', text: 'b' }], empty: {} }, tags: ['x'] },
    { units: { 'facts.cues': { way: 'sequence', key: 'cue_id' } } });
  assert.deepEqual([...found], [
    ['facts.cues[]', ['c1', 'c2']], ['facts.cues[c1].cue_id', 'c1'], ['facts.cues[c1].text', 'a'], ['facts.cues[c2].cue_id', 'c2'], ['facts.cues[c2].text', 'b'],
    ['facts.empty', {}], ['tags', ['x']], ['title', 'T'],
  ]);
});

test('an ordered sequence does not commute where fields do', async () => {
  const base = { steps: [{ id: 's1' }, { id: 's2' }], views: 0, tags: ['a'], title: 't' };
  const sides: Side[] = [
    { ref: 'r1', value: { steps: [{ id: 's1' }, { id: 'x' }, { id: 's2' }], views: 1, tags: ['a', 'b'], title: 't' } },
    { ref: 'r2', value: { steps: [{ id: 's1' }, { id: 's2' }, { id: 'y' }], views: 2, tags: [], title: 't' } },
    { ref: 'r3', value: { steps: [{ id: 's1' }, { id: 's2' }], views: 3, tags: ['a', 'c'], title: 'u' } },
    { ref: 'r4', value: { steps: [{ id: 's1' }, { id: 's2' }], views: 4, tags: ['a', 'd'], title: 't' } },
  ];
  const rule = { units: { views: 'sum', tags: 'set' } };
  const first = await mergeContent({ base, sides, rule });
  assert.deepEqual(first.conflicts, []);
  assert.deepEqual((first.content as { steps: Json }).steps, [{ id: 's1' }, { id: 'x' }, { id: 's2' }, { id: 'y' }]);
  assert.equal((first.content as { views: number }).views, 10);
  for (const order of permutations(sides)) {
    assert.equal(identityOf((await mergeContent({ base, sides: order, rule })).content), identityOf(first.content), order.map(side => side.ref).join(','));
  }
  // The same two inserts at one place: a conflict on the order whichever side comes first, while the fields still merge.
  const clash: Side[] = [
    { ref: 'r1', value: { ...base, steps: [{ id: 's1' }, { id: 'x' }, { id: 's2' }], views: 1 } },
    { ref: 'r2', value: { ...base, steps: [{ id: 's1' }, { id: 'y' }, { id: 's2' }], views: 2 } },
  ];
  for (const order of [clash, [...clash].reverse()]) {
    const done = await mergeContent({ base, sides: order, rule });
    assert.deepEqual(done.conflicts.map(conflict => [conflict.path, conflict.on]), [['steps', 'order']]);
    assert.deepEqual(done.conflicts[0].sides.map(side => side.ref), ['r1', 'r2'], 'conflict sides are in ref-name order');
    assert.equal((done.content as { views: number }).views, 3);
  }
});

test('a merge of merges equals the N-way merge (law L6)', async () => {
  const base = { body: 'one\ntwo\nthree\nfour\nfive\nsix\n', steps: [{ id: 's1' }, { id: 's2' }, { id: 's3' }], n: 1, tags: ['a'], facts: { x: 0, y: 0, z: 0 } };
  const rule = { units: { body: 'lines', n: 'sum', tags: 'set' } };
  const a = { ...base, body: 'ONE\ntwo\nthree\nfour\nfive\nsix\n', steps: [{ id: 's1' }, { id: 'a1' }, { id: 's2' }, { id: 's3' }], n: 2, facts: { x: 1, y: 0, z: 0 } };
  const b = { ...base, body: 'one\ntwo\nTHREE\nfour\nfive\nsix\n', steps: [{ id: 's1' }, { id: 's2' }, { id: 'b1' }, { id: 's3' }], tags: ['a', 'b'], facts: { x: 0, y: 1, z: 0 } };
  const c = { ...base, body: 'one\ntwo\nthree\nfour\nfive\nSIX\n', steps: [{ id: 's1' }, { id: 's2' }, { id: 's3' }, { id: 'c1' }], n: 5, tags: [], facts: { x: 0, y: 0, z: 1 } };
  const all = await mergeContent({ base, sides: [{ ref: 'a', value: a }, { ref: 'b', value: b }, { ref: 'c', value: c }], rule });
  assert.deepEqual(all.conflicts, []);
  const ab = await mergeContent({ base, sides: [{ ref: 'a', value: a }, { ref: 'b', value: b }], rule });
  const abc = await mergeContent({ base, sides: [{ ref: 'ab', value: ab.content }, { ref: 'c', value: c }], rule });
  const bc = await mergeContent({ base, sides: [{ ref: 'b', value: b }, { ref: 'c', value: c }], rule });
  const abc2 = await mergeContent({ base, sides: [{ ref: 'a', value: a }, { ref: 'bc', value: bc.content }], rule });
  assert.deepEqual(abc.content, all.content);
  assert.deepEqual(abc2.content, all.content);
  assert.deepEqual(all.content, {
    body: 'ONE\ntwo\nTHREE\nfour\nfive\nSIX\n', facts: { x: 1, y: 1, z: 1 }, n: 6,
    steps: [{ id: 's1' }, { id: 'a1' }, { id: 's2' }, { id: 'b1' }, { id: 's3' }, { id: 'c1' }], tags: ['b'],
  });
  // A conflict in the first merge stays in the content of the merge of merges (the place still holds its $conflict, which the
  // versions table counts as open), and the second merge adds no conflict of its own: nothing is lost by merging in steps.
  const x = { ...base, n: 1, facts: { x: 9, y: 0, z: 0 } };
  const y = { ...base, facts: { x: 8, y: 0, z: 0 } };
  const xy = await mergeContent({ base, sides: [{ ref: 'x', value: x }, { ref: 'y', value: y }] });
  assert.deepEqual(xy.conflicts.map(conflict => conflict.path), ['facts.x']);
  const xyc = await mergeContent({ base, sides: [{ ref: 'xy', value: xy.content }, { ref: 'c', value: c }], rule });
  assert.deepEqual(xyc.conflicts, []);
  const facts = (xyc.content as { facts: Record<string, Json> }).facts;
  assert.deepEqual(facts.x, (xy.content as { facts: Record<string, Json> }).facts.x);
  assert.ok(Object.prototype.hasOwnProperty.call(facts.x, '$conflict'));
  assert.equal(facts.z, 1);
});

test('sharding never changes the answer, only how much is opened', async () => {
  const wide = (change: Record<string, number>) => Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`row-${i}`, change[`row-${i}`] ?? 0]));
  const base = { rows: wide({}) };
  const sides: Side[] = [
    { ref: 'main', value: { rows: wide({ 'row-1': 1, 'row-50': 1, 'row-77': 5 }) } },
    { ref: 'track/b', value: { rows: wide({ 'row-2': 2, 'row-77': 6 }) } },
  ];
  const plain = await mergeContent({ base, sides, rule: {} });
  const sharded = await mergeContent({ base, sides, rule: { shard_by: 16 } });
  assert.deepEqual(sharded.content, plain.content);
  assert.deepEqual(sharded.conflicts, plain.conflicts);
  assert.deepEqual(plain.conflicts.map(conflict => conflict.path), ['rows.row-77']);
  assert.equal(plain.shards.opened + plain.shards.skipped, 0);
  assert.ok(sharded.shards.opened <= 3 && sharded.shards.opened >= 1, `opened ${sharded.shards.opened}`);
  assert.ok(sharded.shards.skipped >= 10, `skipped ${sharded.shards.skipped}`);
});

test('the fan-in tree never gives a merge more than max_parents parents and uses every ref once', () => {
  const refs = Array.from({ length: 1000 }, (_, i) => `draft/${i}`);
  const tree = fanIn(refs, 64);
  const leaves = tree.rounds.flat().flatMap(merge => merge.parents).filter(parent => !parent.startsWith('fan-in/'));
  assert.deepEqual([...leaves].sort(), [...refs].sort());
  for (const merge of tree.rounds.flat()) assert.ok(merge.parents.length >= 2 && merge.parents.length <= 64);
  assert.equal(tree.rounds.length, 2);
  assert.equal(tree.last, 'fan-in/2/0');
  assert.deepEqual(fanIn(['only'], 64), { rounds: [], last: 'only' });
  assert.throws(() => fanIn(refs, 1), RangeError);
});

test('a fan-in merge of seven sides equals the seven-way merge', async () => {
  const base = { members: {} as Record<string, string>, views: 0 };
  const sides: Side[] = Array.from({ length: 7 }, (_, i) => ({ ref: `track/${i}`, value: { members: { [`m${i}`]: `v${i}` }, views: i } }));
  const rule = { units: { views: 'sum' }, max_parents: 3 };
  const whole = await mergeContent({ base, sides, rule });
  const tree = await mergeByFanIn({ base, sides, rule });
  assert.equal(tree.merges, 3);
  assert.deepEqual(tree.content, whole.content);
  assert.equal((whole.content as { views: number }).views, 21);
});

test('the order of keys: disjoint inserts merge, a crossing move conflicts', () => {
  assert.deepEqual(mergeOrder(['a', 'x', 'b', 'c'], ['a', 'b', 'c'], ['a', 'b', 'y', 'c']), ['a', 'x', 'b', 'y', 'c']);
  assert.deepEqual(mergeOrder(['c', 'a', 'b'], ['a', 'b', 'c'], ['a', 'b', 'c']), ['c', 'a', 'b']);
  assert.deepEqual(mergeOrder(['b', 'c'], ['a', 'b', 'c'], ['a', 'b']), ['b']);
  assert.equal(mergeOrder(['e', 'a', 'b', 'c', 'd'], ['a', 'b', 'c', 'd', 'e'], ['c', 'a', 'b', 'd', 'e']), null);
  assert.equal(mergeOrder(['x', 'a'], ['a'], ['a', 'x']), null, 'one key placed twice is a conflict, not a duplicate');
});

test('sides are named once; a merge needs a side', async () => {
  await assert.rejects(mergeContent({ base: {}, sides: [{ ref: 'main', value: {} }, { ref: 'main', value: { a: 1 } }] }), RangeError);
  await assert.rejects(mergeContent({ base: {}, sides: [] }), RangeError);
});

test('a conflict place carries its base, each changed side by ref, its way and why', async () => {
  const done = await mergeContent({ base: { title: 'A' }, sides: [{ ref: 'track/b', value: { title: 'C' } }, { ref: 'main', value: { title: 'B' } }] });
  assert.deepEqual(done.content, { title: { $conflict: { base: 'A', sides: [{ ref: 'main', value: 'B' }, { ref: 'track/b', value: 'C' }], on: 'atomic', why: 'The sides set different values.' } } });
});
