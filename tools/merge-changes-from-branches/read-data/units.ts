// tools/merge-changes-from-branches/read-data/units.ts
//
// PURPOSE
//   How a thing's content is split into units, and which way merges each unit. A thing's content is any JSON value; a rule
//   (a merge_rule row's `facts`, read by the caller and handed in) names ways for path patterns; every path no pattern names
//   takes the shape default. This file reads no row, file or program: the caller hands in the rules and the content.
//
// NON-NEGOTIABLE INVARIANTS
//   1. A path is a list of segments: an object key, or a sequence element named by its key field's value (printed
//      `facts.cues[c-14].text`; a key holding a dot, bracket or quote is printed quoted, `files["clip.mp4"]`, and an
//      element key the same way, `[#"a]b"]`). A pattern is the same text where `*` is one key, `**` any number of
//      segments, `[]` each element of a list, and anything else (bare or quoted) a literal key; the empty pattern is the
//      whole content.
//   2. The most specific matching pattern wins: the longest run of leading literal segments (`[]` counts as literal), then the
//      most literal segments, then the fewest `**`, then the longest pattern, then text order. No match, or the way `shape`,
//      gives the shape default: an object is `map`; a list whose elements are all objects holding a distinct `id` is
//      `sequence` by `id`; anything else is `atomic`. JSON has only these shapes (Physics), so this is not a list of kinds.
//   3. The rule for a kind is the first rule, layer by layer (owner, then agency, ...), whose `for_kind` is the kind, else the
//      first whose `for_kind` is `*`, else the empty rule (shape default everywhere). The source names no kind (law L1).
//   4. An identity is `1f:` and the BLAKE3 of the value's canonical JSON, from the one owner (content-identity); absence has
//      its own identity, distinct from JSON null.
//   5. A rule that names an unknown way, a `derive` without its tool, or a `together` path holding `**` is refused with a
//      RuleError in plain words, never guessed.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { makeHashCodeHexFromBytes, makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
/** A value that may be absent (a path no side holds). */
export type Value = Json | undefined;
export type Seg = { key: string } | { at: string; by: string };
export type Path = Seg[];
export type UnitSpec = { way: string; key?: string; tool?: string; together?: string[]; precedence?: string[]; derive_when?: 'unit_changes' };
export type Rule = {
  for_kind?: string;
  units?: Record<string, string | UnitSpec>;
  shard_by?: number;
  max_parents?: number;
  resolver?: string;
  versioned?: boolean;
  [more: string]: unknown;
};

export class RuleError extends Error {}

/** The ways a rule may name; `tool:<id>` is open (any tool). */
export const WAY_NAMES: ReadonlySet<string> = new Set(['map', 'sequence', 'set', 'lines', 'atomic', 'sum', 'precedence', 'derive', 'shape']);
export const DEFAULT_PRECEDENCE: readonly string[] = ['person', 'standing_rule', 'ai', 'import'];
const ABSENT = 'absent';
const IDENTITY = /^1f:[0-9a-f]{64}$/;

const identities = new WeakMap<object, string>();
/** The identity of a value (invariant 4); objects are remembered so a subtree is hashed once per merge. */
export function identityOf(value: Value): string {
  if (value === undefined) return ABSENT;
  if (value === null || typeof value !== 'object') return makeHashCodeHexFromJson(value);
  const known = identities.get(value);
  if (known) return known;
  const made = makeHashCodeHexFromJson(value);
  identities.set(value, made);
  return made;
}

export const isIdentity = (value: Value): value is string => typeof value === 'string' && IDENTITY.test(value);
export const isObject = (value: Value): value is { [key: string]: Json } => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isConflict = (value: Value): boolean => isObject(value) && Object.prototype.hasOwnProperty.call(value, '$conflict');

/** `facts.cues[c-14].text`; the whole content is the empty text. */
export function printPath(path: Path): string {
  let text = '';
  for (const seg of path) {
    if ('key' in seg) text += PLAIN_KEY.test(seg.key) ? (text === '' ? seg.key : `.${seg.key}`) : `[${JSON.stringify(seg.key)}]`;
    else text += PLAIN_AT.test(seg.at) ? `[${seg.at}]` : `[#${JSON.stringify(seg.at)}]`;
  }
  return text;
}

/** A key printed bare: no dot, bracket or quote, not empty, and not a pattern word (`*`, `**`). Any other key is quoted. */
const PLAIN_KEY = /^(?!\*{1,2}$)[^.[\]"]+$/;
/** An element key printed bare in brackets: no closing bracket, not starting with a quote or #. Any other is quoted. */
const PLAIN_AT = /^[^\]"#][^\]]*$/;

export type PathToken = { name: string } | { key: string } | { at: string } | { list: true };

/**
 * The tokens of a printed path or a pattern (invariant 1): `a.b` bare keys, `["a.b"]` a quoted key (JSON string: any key,
 * dots included), `[x]` an element by its key, `[#"x"]` a quoted element key, `[]` each element. The old dotted form reads
 * as before; a quoted key is what lets a key hold a dot (`files["clip.mp4"]`).
 */
export function pathTokens(text: string): PathToken[] {
  const tokens: PathToken[] = [];
  const quoted = (from: number): { value: string; end: number } => {
    let at = from + 1;
    while (at < text.length && text[at] !== '"') at += text[at] === '\\' ? 2 : 1;
    if (at >= text.length) throw new RuleError(`The path "${text}" opens a quoted key it never closes.`);
    return { value: JSON.parse(text.slice(from, at + 1)), end: at + 1 };
  };
  let i = 0;
  let expectName = true;
  while (i < text.length) {
    const c = text[i];
    if (c === '.') {
      if (expectName || i === text.length - 1) throw new RuleError(`The path "${text}" holds an empty key.`);
      expectName = true;
      i += 1;
      continue;
    }
    if (c === '[') {
      if (text[i + 1] === ']') { tokens.push({ list: true }); i += 2; }
      else if (text[i + 1] === '"' || (text[i + 1] === '#' && text[i + 2] === '"')) {
        const element = text[i + 1] === '#';
        const { value, end } = quoted(i + (element ? 2 : 1));
        if (text[end] !== ']') throw new RuleError(`The path "${text}" has no ] after a quoted key.`);
        tokens.push(element ? { at: value } : { key: value });
        i = end + 1;
      } else {
        const end = text.indexOf(']', i);
        if (end < 0) throw new RuleError(`The path "${text}" opens [ and never closes it.`);
        tokens.push({ at: text.slice(i + 1, end) });
        i = end + 1;
      }
      expectName = false;
      continue;
    }
    let end = i;
    while (end < text.length && text[end] !== '.' && text[end] !== '[') end += 1;
    tokens.push({ name: text.slice(i, end) });
    i = end;
    expectName = false;
  }
  if (expectName && text !== '') throw new RuleError(`The path "${text}" holds an empty key.`);
  return tokens;
}

export type PSeg = { lit: string } | { any: '*' | '**' | '[]' };
type Pattern = { text: string; segs: PSeg[]; spec: UnitSpec };

/** A pattern's segments (invariant 1). */
export function parsePattern(text: string): PSeg[] {
  return pathTokens(text).map((token): PSeg => {
    if ('list' in token) return { any: '[]' };
    if ('key' in token) return { lit: token.key };
    if ('at' in token) throw new RuleError(`The path pattern "${text}" names one element ([${token.at}]); a pattern names every element with [].`);
    return token.name === '*' || token.name === '**' ? { any: token.name } : { lit: token.name };
  });
}

function matches(segs: PSeg[], path: Path, si = 0, pi = 0): boolean {
  if (si === segs.length) return pi === path.length;
  const seg = segs[si];
  if ('any' in seg && seg.any === '**') {
    for (let next = pi; next <= path.length; next += 1) if (matches(segs, path, si + 1, next)) return true;
    return false;
  }
  if (pi === path.length) return false;
  const at = path[pi];
  if ('lit' in seg) return 'key' in at && at.key === seg.lit && matches(segs, path, si + 1, pi + 1);
  if (seg.any === '*') return 'key' in at && matches(segs, path, si + 1, pi + 1);
  return 'at' in at && matches(segs, path, si + 1, pi + 1);
}

const literal = (seg: PSeg): boolean => 'lit' in seg || seg.any === '[]';
function specificity(pattern: Pattern): number[] {
  let lead = 0;
  while (lead < pattern.segs.length && literal(pattern.segs[lead])) lead += 1;
  return [lead, pattern.segs.filter(literal).length, -pattern.segs.filter(seg => 'any' in seg && seg.any === '**').length, pattern.segs.length];
}
function moreSpecific(a: Pattern, b: Pattern): number {
  const [x, y] = [specificity(a), specificity(b)];
  for (let i = 0; i < x.length; i += 1) if (x[i] !== y[i]) return y[i] - x[i];
  return a.text < b.text ? -1 : a.text > b.text ? 1 : 0;
}

function normalSpec(text: string, given: string | UnitSpec): UnitSpec {
  const spec: UnitSpec = typeof given === 'string' ? { way: given } : { ...given };
  if (typeof spec.way !== 'string') throw new RuleError(`The rule's unit "${text}" names no way.`);
  if (!WAY_NAMES.has(spec.way) && !spec.way.startsWith('tool:')) {
    throw new RuleError(`The rule's unit "${text}" names the way "${spec.way}", which is none of ${[...WAY_NAMES].join(', ')} or tool:<id>.`);
  }
  if (spec.way === 'derive' && !(typeof spec.tool === 'string' && spec.tool.length > 0)) {
    throw new RuleError(`The rule's unit "${text}" is derived but names no tool to compute it.`);
  }
  if ('derive_when' in spec && (spec.way !== 'derive' || spec.derive_when !== 'unit_changes')) {
    throw new RuleError(`The rule's unit "${text}" can use derive_when: unit_changes only with the derive way.`);
  }
  for (const member of spec.together ?? []) {
    if (parsePattern(member).some(seg => 'any' in seg && seg.any === '**')) {
      throw new RuleError(`The rule's unit "${text}" moves together with "${member}", which holds **; a together path names its place exactly.`);
    }
  }
  return spec;
}

/** One rule made ready to answer "which way merges this path" (invariants 2 and 5). */
export class CompiledRule {
  readonly rule: Rule;
  readonly patterns: Pattern[];
  /** Each `together` group: the unit that names it and every member pattern (the naming unit first). */
  readonly groups: { owner: Pattern; members: PSeg[][]; texts: string[] }[];

  constructor(rule: Rule = {}) {
    this.rule = rule;
    this.patterns = Object.entries(rule.units ?? {}).map(([text, given]) => ({ text, segs: parsePattern(text), spec: normalSpec(text, given) }))
      .sort(moreSpecific);
    this.groups = this.patterns.filter(pattern => (pattern.spec.together ?? []).length > 0).map(owner => {
      const texts = [...new Set([owner.text, ...owner.spec.together!])];
      return { owner, members: texts.map(parsePattern), texts };
    });
  }

  /** The way for a path, given the values found there (the shape default needs them). */
  specAt(path: Path, values: Value[]): UnitSpec {
    const found = this.patterns.find(pattern => matches(pattern.segs, path));
    if (found && found.spec.way !== 'shape') return found.spec;
    return shapeDefault(values);
  }

  /** Whether the path is a member of a `together` group or a derived unit: such paths are settled after the walk. */
  roleOf(path: Path): 'derive' | 'together' | null {
    let role: 'derive' | 'together' | null = null;
    for (const group of this.groups) {
      if (!group.members.some(member => matches(member, path))) continue;
      if (group.owner.spec.way === 'derive') return 'derive';
      role = 'together';
    }
    if (role) return role;
    const spec = this.patterns.find(pattern => matches(pattern.segs, path))?.spec;
    return spec?.way === 'derive' ? 'derive' : null;
  }
}

/** The shape default (invariant 2) over the values present at one path. */
export function shapeDefault(values: Value[]): UnitSpec {
  const present = values.filter((value): value is Json => value !== undefined);
  if (present.length === 0) return { way: 'atomic' };
  if (present.every(isObject)) return { way: 'map' };
  if (present.every(value => Array.isArray(value) && sequenceKeys(value, 'id') !== null)) return { way: 'sequence', key: 'id' };
  return { way: 'atomic' };
}

/** The element keys of a list held as a sequence by `key`, or null when it is not one (an element without the key, a repeat). */
export function sequenceKeys(list: Json[], key: string): string[] | null {
  const keys: string[] = [];
  for (const element of list) {
    if (!isObject(element)) return null;
    const value = element[key];
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    keys.push(String(value));
  }
  return new Set(keys).size === keys.length ? keys : null;
}

/** The rule for a kind (invariant 3): layers in order (owner first), exact kind first, then `*`, then the empty rule. */
export function chooseRule(kind: string, layers: Rule[][]): { rule: Rule; layer: number | null } {
  for (const wanted of [kind, '*']) {
    for (let layer = 0; layer < layers.length; layer += 1) {
      const rule = layers[layer].find(candidate => candidate.for_kind === wanted);
      if (rule) return { rule, layer };
    }
  }
  return { rule: {}, layer: null };
}

/** The value at a path, or undefined. */
export function valueAt(root: Value, path: Path): Value {
  let here: Value = root;
  for (const seg of path) {
    if ('key' in seg) here = isObject(here) && !isConflict(here) && Object.prototype.hasOwnProperty.call(here, seg.key) ? here[seg.key] : undefined;
    else here = Array.isArray(here) ? here.find(element => isObject(element) && String(element[seg.by]) === seg.at) : undefined;
    if (here === undefined) return undefined;
  }
  return here;
}

/** Sets (or, with undefined, removes) the value at a path inside `root`, which the caller owns; false when the place is gone. */
export function putAt(root: { [key: string]: Json }, path: Path, value: Value): boolean {
  if (path.length === 0) return false;
  let here: Json = root;
  for (let i = 0; i < path.length - 1; i += 1) {
    const seg = path[i];
    if ('key' in seg) {
      if (!isObject(here) || isConflict(here)) return false;
      if (here[seg.key] === undefined) {
        if (value === undefined) return true;
        here[seg.key] = {};
      }
      here = here[seg.key];
    } else {
      const next: Json | undefined = Array.isArray(here) ? here.find(element => isObject(element) && String(element[seg.by]) === seg.at) : undefined;
      if (next === undefined) return false;
      here = next;
    }
  }
  const last = path[path.length - 1];
  if ('key' in last) {
    if (!isObject(here) || isConflict(here)) return false;
    if (value === undefined) delete here[last.key];
    else here[last.key] = value;
    return true;
  }
  if (!Array.isArray(here)) return false;
  const index = here.findIndex(element => isObject(element) && String(element[last.by]) === last.at);
  if (index < 0) return false;
  if (value === undefined) here.splice(index, 1);
  else here[index] = value;
  return true;
}

/**
 * Every concrete path the segments reach inside `root` (no `**`; a `[]` reaches each element of a list the rule holds as a
 * sequence, by its key field; a list held any other way has no addressable elements).
 */
export function placesOf(segs: PSeg[], root: Value, rule: CompiledRule, from: Path = []): Path[] {
  if (segs.length === 0) return root === undefined ? [] : [from];
  const [seg, ...rest] = segs;
  if ('lit' in seg) {
    const next = valueAt(root, [{ key: seg.lit }]);
    return next === undefined ? [] : placesOf(rest, next, rule, [...from, { key: seg.lit }]);
  }
  if (seg.any === '*') {
    if (!isObject(root) || isConflict(root)) return [];
    return Object.keys(root).sort().flatMap(key => placesOf(rest, root[key], rule, [...from, { key }]));
  }
  if (seg.any === '[]') {
    if (!Array.isArray(root)) return [];
    const spec = rule.specAt(from, [root]);
    if (spec.way !== 'sequence') return [];
    const by = spec.key ?? 'id';
    const keys = sequenceKeys(root, by);
    if (!keys) return [];
    return keys.flatMap((at, index) => placesOf(rest, root[index], rule, [...from, { at, by }]));
  }
  throw new RuleError('A place is named with **; name it exactly.');
}

/**
 * The units of a content under a rule, as printed path -> value: objects (way `map`) open into their keys, sequences into
 * their elements plus one order unit `<path>[]` holding the key list, every other way is one unit. An empty object is a unit
 * of its own, so absence and emptiness stay distinct.
 */
export function units(content: Value, rule: Rule | CompiledRule = {}): Map<string, Json> {
  const compiled = rule instanceof CompiledRule ? rule : new CompiledRule(rule);
  const found = new Map<string, Json>();
  const walk = (path: Path, value: Value): void => {
    if (value === undefined) return;
    const spec = compiled.specAt(path, [value]);
    if (spec.way === 'map' && isObject(value) && !isConflict(value) && Object.keys(value).length > 0) {
      for (const key of Object.keys(value).sort()) walk([...path, { key }], value[key]);
      return;
    }
    if (spec.way === 'sequence' && Array.isArray(value)) {
      const by = spec.key ?? 'id';
      const keys = sequenceKeys(value, by);
      if (keys) {
        found.set(`${printPath(path)}[]`, keys);
        keys.forEach((at, index) => walk([...path, { at, by }], value[index]));
        return;
      }
    }
    found.set(printPath(path), value);
  };
  walk([], content);
  return found;
}

/** The number of hex digits of a key's identity that name its shard, for a map of `count` keys and shards of `shardBy`. */
export function shardDigits(count: number, shardBy: number): number {
  if (!(shardBy > 0) || count <= shardBy) return 0;
  let digits = 1;
  while (16 ** digits * shardBy < count && digits < 64) digits += 1;
  return digits;
}

/** The shard a key falls in: the first `digits` hex digits of the BLAKE3 identity of the key's UTF-8 bytes. */
export function shardOf(key: string, digits: number): string {
  return digits === 0 ? '' : makeHashCodeHexFromBytes(new TextEncoder().encode(key)).slice(3, 3 + digits);
}
