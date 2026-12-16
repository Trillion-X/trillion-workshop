// tools/merge-changes-from-branches/read-data/ways.ts
//
// PURPOSE
//   The N-way merge of one thing's content: a base and k + 1 sides (the ref merged into and the refs merged from), split into
//   units by the rule (units.ts), each unit merged by its way. It reads no row; bytes, kept bytes and tools are reached only
//   through the hooks the caller hands in, so the same walk runs in a test, on this Mac and behind the engine.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Per path, over the sides: changed = the sides whose identity differs from the base's. No changed side gives the base;
//      one distinct changed value gives that value (every side that made the same change agrees); more than one asks the
//      path's way. Absence is a value: a side that removed a place another side changed differs from it.
//   2. The sides are taken in ref-name order (byte order), whatever order they were handed in (law L3), and every way that
//      folds folds in that order, merging each side into the result of the ones before it against the same base, so a merge of
//      merges gives the N-way result wherever both are clean (law L6).
//   3. The ways: `map` merges each key (shape default for objects; a map wider than the rule's `shard_by` is compared shard by
//      shard first and only changed shards are opened); `sequence` merges elements by their key field as maps and the order as
//      lines over the key list (disjoint inserts merge, two different reorders conflict); `set` applies every side's adds and
//      removes by element identity and never conflicts; `lines` merges text with git merge-file, and a `1f:` identity through the
//      bytes the hooks read and keep (missing base bytes, or bytes git will not merge, conflict); `atomic` conflicts; `sum` is
//      base + the sum of each side's difference; `precedence` keeps the value whose `set_by` ranks highest and records the loser;
//      `derive` is never merged: after every other unit, its tool computes it from the merged content; `tool:<id>` asks the tool.
//   4. A conflict is never silent: the place holds `{"$conflict": {base, sides, on, why}}` and the answer lists it with its
//      printed path. Bytes are never merged except as text by `lines` through the hooks; a `1f:` identity is otherwise one
//      atomic value.
//   5. A `together` group is one unit: its members' values are classified as one composite, so two sides changing different
//      members conflict on the group's naming path. A group whose naming unit is `derive` is computed whole by the tool.
//   6. A map key whose `1f:` identity both sides moved to two different new keys conflicts on all three keys (the tree rule of
//      three-way.ts); a key one side moved is reported in `renames`.
//   7. For one side merged into another (k = 1) over a map of path -> text identity with every path `lines`, the result is the
//      tree three-way.ts's classifyTool settles to (held by test/golden.test.ts, law L5).
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { mergeText } from './merge-text.ts';
import {
  CompiledRule, DEFAULT_PRECEDENCE, RuleError, identityOf, isConflict, isIdentity, isObject, parsePattern, placesOf, printPath,
  putAt, sequenceKeys, shardDigits, shardOf, valueAt,
  type Json, type Path, type PSeg, type Rule, type UnitSpec, type Value,
} from './units.ts';

export type Side = { ref: string; value: Value };
export type Conflict = { path: string; on: string; why: string; base: Json; sides: { ref: string; value: Json }[] };
export type Note = { path: string; way: string; kept: string; lost: { ref: string; value: Json }[] };
export type Rename = { from: string; to: string; ref: string };
export type ToolAnswer = { value?: Json; values?: Record<string, Json>; conflict?: string };
export type LinesMerged = { ok: true; bytes: Uint8Array } | { ok: false };
export type Hooks = {
  /** Three-way merge of text bytes; defaults to git merge-file (merge-text.ts). */
  mergeLines?: (ours: Uint8Array, base: Uint8Array, theirs: Uint8Array, path: string) => LinesMerged;
  /** The bytes kept under a `1f:` identity (Files read_file_span raw:true), or null when they are not kept. */
  readBytes?: (identity: string) => Uint8Array | null | Promise<Uint8Array | null>;
  /** Keeps merged bytes by the keep road and answers their `1f:` identity. */
  keepBytes?: (bytes: Uint8Array) => string | Promise<string>;
  /** Runs a tool: `derive` gets {kind, path, together, content}; `tool:<id>` gets {kind, path, base, sides}. */
  callTool?: (tool: string, input: Json) => ToolAnswer | Promise<ToolAnswer>;
};
export type MergeInput = { base: Value; sides: Side[]; rule?: Rule | CompiledRule; kind?: string; hooks?: Hooks };
export type Merged = {
  content: Value;
  conflicts: Conflict[];
  notes: Note[];
  renames: Rename[];
  shards: { opened: number; skipped: number };
};

type Way = (walk: Walk, path: Path, base: Value, sides: Side[], changed: Side[], spec: UnitSpec) => Promise<Value>;

const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const absentAny = (values: Value[]): boolean => values.some(value => value === undefined);

function defaultMergeLines(ours: Uint8Array, base: Uint8Array, theirs: Uint8Array, path: string): LinesMerged {
  const merged = mergeText(ours, base, theirs, path);
  return merged.ok ? merged : { ok: false };
}

/** Why a structural way cannot merge the values it was handed. */
function shapeWhy(base: Value, changed: Side[]): string {
  if (base === undefined) return 'Each side added this place with different contents.';
  if (changed.some(side => side.value === undefined)) return 'One side removed this place and another side changed it.';
  return 'The sides hold different shapes here.';
}

class Walk {
  readonly conflicts: Conflict[] = [];
  readonly notes: Note[] = [];
  readonly renames: Rename[] = [];
  readonly shards = { opened: 0, skipped: 0 };

  readonly rule: CompiledRule;
  readonly hooks: Hooks;
  readonly kind: string | null;

  constructor(rule: CompiledRule, hooks: Hooks, kind: string | null) {
    this.rule = rule;
    this.hooks = hooks;
    this.kind = kind;
  }

  /** Records a conflict and answers the marker that stands in its place (invariant 4). */
  conflict(path: Path, base: Value, changed: Side[], on: string, why: string): Json {
    const entry: Conflict = { path: printPath(path), on, why, base: base ?? null, sides: changed.map(side => ({ ref: side.ref, value: side.value ?? null })) };
    this.conflicts.push(entry);
    return { $conflict: { base: entry.base, sides: entry.sides, on, why } };
  }

  /** One path (invariant 1). */
  async node(path: Path, base: Value, sides: Side[]): Promise<Value> {
    const baseId = identityOf(base);
    const changed = sides.filter(side => identityOf(side.value) !== baseId);
    const distinct = new Set(changed.map(side => identityOf(side.value)));
    if (distinct.size === 0) return base;
    if (distinct.size === 1) return changed[0].value;
    if (this.rule.roleOf(path)) return base; // settled after the walk (invariant 5, derive)
    const spec = this.rule.specAt(path, [base, ...changed.map(side => side.value)]);
    const way = spec.way.startsWith('tool:') ? toolWay : WAYS[spec.way];
    return way(this, path, base, sides, changed, spec);
  }
}

const atomic: Way = async (walk, path, base, _sides, changed) => walk.conflict(path, base, changed, 'atomic', 'The sides set different values.');

const map: Way = async (walk, path, base, sides, changed) => {
  if (![base, ...changed.map(side => side.value)].every(value => isObject(value) && !isConflict(value))) {
    return walk.conflict(path, base, changed, 'shape', shapeWhy(base, changed));
  }
  const objects = sides.map(side => side.value as { [key: string]: Json });
  const from = base as { [key: string]: Json };
  const keys = [...new Set([from, ...objects].flatMap(object => Object.keys(object)))].sort(byBytes);
  const out: { [key: string]: Json } = {};
  const one = async (key: string): Promise<void> => {
    const merged = await walk.node([...path, { key }], from[key], sides.map((side, index) => ({ ref: side.ref, value: objects[index][key] })));
    if (merged !== undefined) out[key] = merged;
  };
  const digits = shardDigits(keys.length, walk.rule.rule.shard_by ?? 0);
  if (digits === 0) {
    for (const key of keys) await one(key);
  } else {
    // Merkle skip: a shard whose members are the same on every changed side is taken whole and never opened.
    const shards = new Map<string, string[]>();
    for (const key of keys) {
      const shard = shardOf(key, digits);
      shards.set(shard, [...(shards.get(shard) ?? []), key]);
    }
    for (const shard of [...shards.keys()].sort()) {
      const members = shards.get(shard)!;
      const part = (object: { [key: string]: Json }): { [key: string]: Json } =>
        Object.fromEntries(members.filter(key => object[key] !== undefined).map(key => [key, object[key]]));
      const baseId = identityOf(part(from));
      const moved = new Set(objects.map(part).map(identityOf).filter(id => id !== baseId));
      if (moved.size <= 1) {
        walk.shards.skipped += 1;
        const taken = moved.size === 0 ? part(from) : objects.map(part).find(candidate => identityOf(candidate) !== baseId)!;
        Object.assign(out, taken);
        continue;
      }
      walk.shards.opened += 1;
      for (const key of members) await one(key);
    }
  }
  splitRenames(walk, path, from, sides, objects, out);
  return Object.fromEntries(Object.keys(out).sort(byBytes).map(key => [key, out[key]]));
};

/** Invariant 6: a base identity both sides moved to different new keys conflicts; one side's move is reported. */
function splitRenames(walk: Walk, path: Path, base: { [key: string]: Json }, sides: Side[], objects: { [key: string]: Json }[], out: { [key: string]: Json }): void {
  for (const key of Object.keys(base).sort(byBytes)) {
    if (!isIdentity(base[key]) || out[key] !== undefined) continue;
    const moves: { to: string; ref: string }[] = [];
    objects.forEach((object, index) => {
      if (object[key] !== undefined) return;
      const to = Object.keys(object).filter(candidate => base[candidate] === undefined && object[candidate] === base[key]);
      if (to.length === 1) moves.push({ to: to[0], ref: sides[index].ref });
    });
    const targets = [...new Set(moves.map(move => move.to))].sort(byBytes);
    if (targets.length < 2) {
      walk.renames.push(...moves.map(move => ({ from: printPath([...path, { key }]), to: printPath([...path, { key: move.to }]), ref: move.ref })));
      continue;
    }
    const why = 'The sides moved this to different places.';
    out[key] = walk.conflict([...path, { key }], base[key], sides.map(side => ({ ref: side.ref, value: undefined })), 'rename', why);
    for (const to of targets) {
      const holders = sides.map((side, index) => ({ ref: side.ref, value: objects[index][to] })).filter(side => side.value !== undefined);
      out[to] = walk.conflict([...path, { key: to }], undefined, holders, 'rename', why);
    }
  }
}

/** The pairs of matched indexes of a longest common subsequence of two key lists (common ends trimmed first). */
function commonRun(a: string[], b: string[]): Map<number, number> {
  const pairs = new Map<number, number>();
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) { pairs.set(start, start); start += 1; }
  let endA = a.length;
  let endB = b.length;
  const tail: [number, number][] = [];
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1; tail.push([endA, endB]); }
  const n = endA - start;
  const m = endB - start;
  const table: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i][j] = a[start + i] === b[start + j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[start + i] === b[start + j]) { pairs.set(start + i, start + j); i += 1; j += 1; }
    else if (table[i + 1][j] >= table[i][j + 1]) i += 1;
    else j += 1;
  }
  for (const [x, y] of tail) pairs.set(x, y);
  return pairs;
}

const sameList = (a: string[], b: string[]): boolean => a.length === b.length && a.every((item, index) => item === b[index]);

/** The three-way merge of key lists (diff3 over stable runs): null when both sides changed one stretch differently. */
export function mergeOrder(ours: string[], base: string[], theirs: string[]): string[] | null {
  const toOurs = commonRun(base, ours);
  const toTheirs = commonRun(base, theirs);
  const result: string[] = [];
  let [o, a, b] = [0, 0, 0];
  for (;;) {
    let stable = o;
    while (stable < base.length && !(toOurs.has(stable) && toTheirs.has(stable))) stable += 1;
    const [oe, ae, be] = stable < base.length ? [stable, toOurs.get(stable)!, toTheirs.get(stable)!] : [base.length, ours.length, theirs.length];
    const [oc, ac, bc] = [base.slice(o, oe), ours.slice(a, ae), theirs.slice(b, be)];
    if (sameList(ac, oc)) result.push(...bc);
    else if (sameList(bc, oc) || sameList(ac, bc)) result.push(...ac);
    else return null;
    if (stable >= base.length) break;
    result.push(base[stable]);
    [o, a, b] = [stable + 1, ae + 1, be + 1];
  }
  return new Set(result).size === result.length ? result : null;
}

const sequence: Way = async (walk, path, base, sides, changed, spec) => {
  const by = spec.key ?? 'id';
  const lists = [base, ...changed.map(side => side.value)];
  if (!lists.every(value => Array.isArray(value) && sequenceKeys(value, by) !== null)) {
    return walk.conflict(path, base, changed, 'shape', lists.some(value => Array.isArray(value) && sequenceKeys(value, by) === null)
      ? `Not every element holds a distinct "${by}", so the elements cannot be matched.` : shapeWhy(base, changed));
  }
  const keysOf = (list: Value): string[] => Array.isArray(list) ? sequenceKeys(list, by) ?? [] : [];
  const elementOf = (list: Value, key: string): Value => Array.isArray(list) ? list.find(element => isObject(element) && String(element[by]) === key) : undefined;
  const baseKeys = keysOf(base);
  const allKeys = [...new Set([base, ...sides.map(side => side.value)].flatMap(keysOf))].sort(byBytes);
  const elements = new Map<string, Value>();
  for (const key of allKeys) {
    elements.set(key, await walk.node([...path, { at: key, by }], elementOf(base, key), sides.map(side => ({ ref: side.ref, value: elementOf(side.value, key) }))));
  }
  let order: string[] | null = baseKeys;
  for (const side of changed) {
    order = mergeOrder(order, baseKeys, keysOf(side.value));
    if (order === null) return walk.conflict(path, base, changed, 'order', 'The sides put these elements in different orders.');
  }
  const result = order.filter(key => elements.get(key) !== undefined);
  // An element one side removed from the order while another changed it stays, in conflict, where the base had it.
  const placed = new Set(result);
  const orphans = allKeys.filter(key => elements.get(key) !== undefined && !placed.has(key))
    .sort((x, y) => (baseKeys.indexOf(x) < 0 ? Infinity : baseKeys.indexOf(x)) - (baseKeys.indexOf(y) < 0 ? Infinity : baseKeys.indexOf(y)) || byBytes(x, y));
  for (const key of orphans) {
    const at = baseKeys.indexOf(key);
    let after = -1;
    for (let i = at - 1; i >= 0 && after < 0; i -= 1) after = result.indexOf(baseKeys[i]);
    if (at < 0) result.push(key);
    else result.splice(after + 1, 0, key);
  }
  return result.map(key => elements.get(key) as Json);
};

const set: Way = async (walk, path, base, sides, changed) => {
  const present = [base, ...changed.map(side => side.value)].filter(value => value !== undefined);
  if (!present.every(Array.isArray)) return walk.conflict(path, base, changed, 'shape', 'A set is a list; a side holds something else here.');
  const listOf = (value: Value): Json[] => (Array.isArray(value) ? value : []);
  const baseIds = new Set(listOf(base).map(identityOf));
  const removed = new Set<string>();
  const added = new Map<string, Json>();
  for (const side of sides) {
    const ids = new Set(listOf(side.value).map(identityOf));
    for (const id of baseIds) if (!ids.has(id)) removed.add(id);
    for (const element of listOf(side.value)) if (!baseIds.has(identityOf(element))) added.set(identityOf(element), element);
  }
  const kept = new Map<string, Json>();
  for (const element of listOf(base)) if (!removed.has(identityOf(element))) kept.set(identityOf(element), element);
  return [...kept.values(), ...[...added.keys()].sort().map(id => added.get(id) as Json)];
};

const lines: Way = async (walk, path, base, _sides, changed) => {
  const values = [base, ...changed.map(side => side.value)];
  if (absentAny(values)) return walk.conflict(path, base, changed, 'lines', shapeWhy(base, changed));
  if (!values.every(value => typeof value === 'string')) return walk.conflict(path, base, changed, 'shape', 'Lines merge text; a side holds something else here.');
  const asBytes = values.every(isIdentity);
  if (!asBytes && values.some(isIdentity)) return walk.conflict(path, base, changed, 'shape', 'One side holds kept bytes and another plain text.');
  const mergeLines = walk.hooks.mergeLines ?? defaultMergeLines;
  let read: Uint8Array[];
  if (asBytes) {
    const { readBytes } = walk.hooks;
    if (!readBytes) return walk.conflict(path, base, changed, 'bytes', 'No reader of kept bytes was given, so these bytes cannot be merged by lines.');
    read = [];
    for (const value of values) {
      const bytes = await readBytes(value as string);
      if (!bytes) return walk.conflict(path, base, changed, 'bytes', `The bytes of ${value as string} are not kept, so the sides cannot be merged by lines.`);
      read.push(bytes);
    }
  } else {
    read = (values as string[]).map(encode);
  }
  const [baseBytes, ...sideBytes] = read;
  let acc = sideBytes[0];
  for (const next of sideBytes.slice(1)) {
    const merged = mergeLines(acc, baseBytes, next, printPath(path) || 'content');
    if (!merged.ok) return walk.conflict(path, base, changed, 'lines', 'The sides changed the same lines, or the bytes are not text.');
    acc = merged.bytes;
  }
  if (!asBytes) return decode(acc);
  if (!walk.hooks.keepBytes) return walk.conflict(path, base, changed, 'bytes', 'No keeper of merged bytes was given, so the merged bytes would be lost.');
  return walk.hooks.keepBytes(acc);
};

const sum: Way = async (walk, path, base, _sides, changed) => {
  const values = [base, ...changed.map(side => side.value)];
  if (!values.every(value => typeof value === 'number')) return walk.conflict(path, base, changed, 'sum', absentAny(values) ? shapeWhy(base, changed) : 'A sum adds numbers; a side holds something else here.');
  return changed.reduce((total, side) => total + ((side.value as number) - (base as number)), base as number);
};

const precedence: Way = async (walk, path, base, _sides, changed, spec) => {
  const order = spec.precedence ?? DEFAULT_PRECEDENCE;
  const rank = (value: Value): number | null => {
    if (!isObject(value) || typeof value.set_by !== 'string') return null;
    const at = order.indexOf(value.set_by);
    return at < 0 ? order.length : at;
  };
  const ranks = changed.map(side => rank(side.value));
  if (ranks.some(value => value === null)) return walk.conflict(path, base, changed, 'precedence', 'A side\'s value names no setter (set_by), so none can be preferred.');
  const best = Math.min(...(ranks as number[]));
  const winners = changed.filter((_side, index) => ranks[index] === best);
  if (new Set(winners.map(side => identityOf(side.value))).size > 1) {
    return walk.conflict(path, base, changed, 'precedence', 'Setters of equal standing set different values.');
  }
  const keptId = identityOf(winners[0].value);
  walk.notes.push({
    path: printPath(path), way: 'precedence', kept: winners[0].ref,
    lost: changed.filter(side => identityOf(side.value) !== keptId).map(side => ({ ref: side.ref, value: side.value ?? null })),
  });
  return winners[0].value;
};

// A derived unit is settled after the walk; the walk never reaches it (roleOf), and if it did it would keep the base.
const derive: Way = async (_walk, _path, base) => base;

const toolWay: Way = async (walk, path, base, _sides, changed, spec) => {
  if (!walk.hooks.callTool) return walk.conflict(path, base, changed, 'tool', `No tool runner was given for ${spec.way}.`);
  const answer = await walk.hooks.callTool(spec.way, {
    kind: walk.kind, path: printPath(path), base: base ?? null, sides: changed.map(side => ({ ref: side.ref, value: side.value ?? null })),
  });
  if (answer.conflict !== undefined) return walk.conflict(path, base, changed, 'tool', `${spec.way}: ${answer.conflict}`);
  if (answer.value === undefined) return walk.conflict(path, base, changed, 'tool', `${spec.way} answered neither a value nor a conflict.`);
  return answer.value;
};

/** The registry of ways (Pattern 81); a rule chooses among them by name (DATA). */
export const WAYS: Readonly<Record<string, Way>> = { map, sequence, set, lines, atomic, sum, precedence, derive };

function commonPrefix(lists: PSeg[][]): PSeg[] {
  const same = (x: PSeg, y: PSeg): boolean => ('lit' in x && 'lit' in y && x.lit === y.lit) || ('any' in x && 'any' in y && x.any === y.any);
  const prefix: PSeg[] = [];
  for (let i = 0; lists.every(list => i < list.length - 1 && same(list[i], lists[0][i])); i += 1) prefix.push(lists[0][i]);
  return prefix;
}

function literalPath(segs: PSeg[], text: string): Path {
  return segs.map(seg => {
    if (!('lit' in seg)) throw new RuleError(`The together path "${text}" goes on past its group's shared place with * or []; name it exactly.`);
    return { key: seg.lit };
  });
}

/** Invariant 5 for groups whose naming unit is not derived. */
function settleTogether(walk: Walk, merged: { [key: string]: Json }, base: Value, sides: Side[]): void {
  for (const group of walk.rule.groups) {
    if (group.owner.spec.way === 'derive') continue;
    const prefix = commonPrefix(group.members);
    const tails = group.members.map((member, index) => literalPath(member.slice(prefix.length), group.texts[index]));
    const places = new Map<string, Path>();
    for (const source of [base, ...sides.map(side => side.value)]) {
      for (const place of placesOf(prefix, source, walk.rule)) places.set(printPath(place), place);
    }
    for (const place of places.values()) {
      if (place.length > 0 && (valueAt(merged, place) === undefined || isConflict(valueAt(merged, place)))) continue;
      const paths = tails.map(tail => [...place, ...tail]);
      const composite = (source: Value): Value => {
        const found = Object.fromEntries(paths.map(path => [printPath(path), valueAt(source, path)]).filter(([, value]) => value !== undefined));
        return Object.keys(found).length > 0 ? (found as Json) : undefined;
      };
      const baseComposite = composite(base);
      const changed = sides.map(side => ({ ref: side.ref, value: composite(side.value) })).filter(side => identityOf(side.value) !== identityOf(baseComposite));
      const distinct = new Set(changed.map(side => identityOf(side.value)));
      const from = distinct.size === 1 ? sides.find(side => side.ref === changed[0].ref)!.value : base;
      paths.forEach(path => putAt(merged, path, valueAt(from, path)));
      if (distinct.size > 1) {
        putAt(merged, paths[0], walk.conflict(paths[0], baseComposite, changed, 'together', `These move together (${group.texts.join(', ')}); the sides changed them differently.`));
      }
    }
  }
}

/** Invariant 3, derive: compute from merged content when the merge equals no side. Stateful units may opt in to recomputing only on a change to the unit. */
async function settleDerived(walk: Walk, merged: { [key: string]: Json }, base: Value, sides: Side[]): Promise<void> {
  const derived = walk.rule.patterns.filter(pattern => pattern.spec.way === 'derive').sort((x, y) => byBytes(x.text, y.text));
  if (derived.length === 0) return;
  const mergedMatchesSide = sides.some(side => identityOf(side.value) === identityOf(merged));
  for (const pattern of derived) {
    const group = walk.rule.groups.find(group => group.owner === pattern);
    const retainBaseGroup = pattern.spec.derive_when === 'unit_changes' && group !== undefined;
    if (mergedMatchesSide && !retainBaseGroup) continue;
    const together = [...new Set([pattern.text, ...(pattern.spec.together ?? [])])];
    const places = pattern.segs.every(seg => 'lit' in seg) ? [literalPath(pattern.segs, pattern.text)] : placesOf(pattern.segs, merged, walk.rule);
    for (const place of places) {
      const changed = sides.filter(side => identityOf(valueAt(side.value, place)) !== identityOf(valueAt(base, place)))
        .map(side => ({ ref: side.ref, value: valueAt(side.value, place) }));
      if (pattern.spec.derive_when === 'unit_changes' && changed.length === 0) {
        if (group) {
          const prefixLength = commonPrefix(group.members).length;
          for (const [index, member] of group.members.entries()) {
            const path = [...place.slice(0, prefixLength), ...literalPath(member.slice(prefixLength), group.texts[index])];
            putAt(merged, path, structuredClone(valueAt(base, path)));
          }
        }
        continue;
      }
      if (mergedMatchesSide) continue;
      if (!walk.hooks.callTool) {
        putAt(merged, place, walk.conflict(place, valueAt(base, place), changed, 'derive', `No tool runner was given to compute this with ${pattern.spec.tool}.`));
        continue;
      }
      const answer = await walk.hooks.callTool(pattern.spec.tool!, { kind: walk.kind, path: printPath(place), together, content: structuredClone(merged) });
      if (answer.conflict !== undefined) {
        putAt(merged, place, walk.conflict(place, valueAt(base, place), changed, 'derive', `${pattern.spec.tool}: ${answer.conflict}`));
      } else if (answer.values !== undefined) {
        for (const [text, value] of Object.entries(answer.values)) {
          if (!together.includes(text)) throw new RuleError(`${pattern.spec.tool} computed "${text}", which is not one of ${together.join(', ')}.`);
          putAt(merged, literalPath(parsePattern(text), text), value);
        }
      } else if (answer.value !== undefined) {
        putAt(merged, place, answer.value);
      } else {
        putAt(merged, place, walk.conflict(place, valueAt(base, place), changed, 'derive', `${pattern.spec.tool} answered neither a value nor a conflict.`));
      }
    }
  }
}

/** The N-way merge of one thing's content (invariants 1 to 7). */
export async function mergeContent(input: MergeInput): Promise<Merged> {
  const rule = input.rule instanceof CompiledRule ? input.rule : new CompiledRule(input.rule ?? {});
  const refs = input.sides.map(side => side.ref);
  if (refs.length === 0) throw new RangeError('A merge needs at least one side.');
  if (new Set(refs).size !== refs.length) throw new RangeError(`A ref is named twice among the sides: ${refs.join(', ')}.`);
  const sides = [...input.sides].sort((x, y) => byBytes(x.ref, y.ref));
  const walk = new Walk(rule, input.hooks ?? {}, input.kind ?? null);
  let content = await walk.node([], input.base, sides);
  if (isObject(content) && (rule.groups.length > 0 || rule.patterns.some(pattern => pattern.spec.way === 'derive'))) {
    const owned = structuredClone(content) as { [key: string]: Json };
    settleTogether(walk, owned, input.base, sides);
    await settleDerived(walk, owned, input.base, sides);
    content = owned;
  }
  walk.conflicts.sort((x, y) => byBytes(x.path, y.path));
  return { content, conflicts: walk.conflicts, notes: walk.notes, renames: walk.renames, shards: walk.shards };
}

export type FanIn = { rounds: { name: string; parents: string[] }[][]; last: string };

/**
 * The merge tree that joins many refs with no merge holding more than `maxParents` parents (the rule's `max_parents`): the
 * refs in byte order, split into groups of at most `maxParents`, each group merged into `fan-in/<round>/<n>`, round after round.
 */
export function fanIn(refs: string[], maxParents: number): FanIn {
  if (!Number.isInteger(maxParents) || maxParents < 2) throw new RangeError('A merge joins at least two parents, so max_parents is at least 2.');
  if (refs.length === 0) throw new RangeError('There is nothing to merge.');
  let current = [...refs].sort(byBytes);
  const rounds: FanIn['rounds'] = [];
  for (let round = 1; current.length > 1; round += 1) {
    const merges: { name: string; parents: string[] }[] = [];
    const next: string[] = [];
    for (let i = 0; i < current.length; i += maxParents) {
      const group = current.slice(i, i + maxParents);
      if (group.length === 1) { next.push(group[0]); continue; }
      const name = `fan-in/${round}/${merges.length}`;
      merges.push({ name, parents: group });
      next.push(name);
    }
    rounds.push(merges);
    current = next;
  }
  return { rounds, last: current[0] };
}

/** The N-way merge done as a fan-in tree over one base (each merge at most `max_parents` sides; law L6 makes it equal mergeContent when clean). */
export async function mergeByFanIn(input: MergeInput & { maxParents?: number }): Promise<Merged & { merges: number }> {
  const rule = input.rule instanceof CompiledRule ? input.rule : new CompiledRule(input.rule ?? {});
  const maxParents = input.maxParents ?? rule.rule.max_parents ?? 64;
  if (input.sides.length <= maxParents) return { ...(await mergeContent({ ...input, rule })), merges: 1 };
  const held = new Map(input.sides.map(side => [side.ref, side.value]));
  const tree = fanIn(input.sides.map(side => side.ref), maxParents);
  const all: Merged = { content: undefined, conflicts: [], notes: [], renames: [], shards: { opened: 0, skipped: 0 } };
  let merges = 0;
  for (const round of tree.rounds) {
    for (const merge of round) {
      const done = await mergeContent({ ...input, rule, sides: merge.parents.map(ref => ({ ref, value: held.get(ref) })) });
      merges += 1;
      held.set(merge.name, done.content);
      all.conflicts.push(...done.conflicts);
      all.notes.push(...done.notes);
      all.renames.push(...done.renames);
      all.shards.opened += done.shards.opened;
      all.shards.skipped += done.shards.skipped;
    }
  }
  return { ...all, content: held.get(tree.last), merges };
}
