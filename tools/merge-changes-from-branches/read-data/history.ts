// tools/merge-changes-from-branches/read-data/history.ts
//
// PURPOSE
//   The pure parts of the merge tool's operations: a version's identity, the version graph (ancestors, best common ancestors),
//   ref names (sources, globs, the conflict ref's name), a printed path read back into segments, and a resolution applied to a
//   conflict place. It reads no row: do-work/merge.ts reads the rows and hands them in.
//
// NON-NEGOTIABLE INVARIANTS
//   1. A version's id is `1f:` and the BLAKE3 of the canonical JSON of {thing, kind, content, parents}, the parents sorted and
//      without repeats, so the same inputs always give the same id (law L2) and the order the parents were named in never matters.
//   2. A ref's history is kept as statements of the source `ref:<thing>#<ref>`; its key is the ref's name and its told numbers,
//      written as 20 digits so text order is number order, are the ref's sequence.
//   3. The best common ancestors of some heads are the versions every head descends from (a head counts as its own descendant)
//      that are not an ancestor of another such version. None means the heads share no history.
//   4. A resolution names a conflict place by its printed path (`facts.cues[c-14].text`) and one verb: keep (the base), take
//      (one side's value, by ref), replace or merge (the value given). A path that holds no conflict is refused, never guessed.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { CompiledRule, isConflict, isObject, pathTokens, putAt, valueAt, type Json, type Path, type Value } from './units.ts';

export type Node = { id: string; parents: string[]; generation: number };
export type Graph = Map<string, Node>;

/** Invariant 1. */
export function versionId(thing: string, kind: string, content: Json, parents: string[]): string {
  return makeHashCodeHexFromJson({ thing, kind, content, parents: sortedParents(parents) });
}
export const sortedParents = (parents: string[]): string[] => [...new Set(parents)].sort();

/** Invariant 2. */
export const sourceOf = (thing: string, ref: string): string => `ref:${thing}#${ref}`;
export const toldOf = (sequence: number): string => String(sequence).padStart(20, '0');

/** A ref glob (`release/*`, `track/*`, `*`): `*` stands for any text, slashes included. */
export function refMatches(glob: string, ref: string): boolean {
  const pattern = glob.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${pattern}$`).test(ref);
}

/** Every version a head descends from, itself included. */
export function ancestorsOf(graph: Graph, head: string): Set<string> {
  const seen = new Set<string>();
  const stack = [head];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const parent of graph.get(id)?.parents ?? []) stack.push(parent);
  }
  return seen;
}

export const isAncestor = (graph: Graph, older: string, newer: string): boolean => ancestorsOf(graph, newer).has(older);

/** Invariant 3, sorted by id. */
export function bestCommonAncestors(graph: Graph, heads: string[]): string[] {
  if (heads.length === 0) return [];
  const sets = heads.map(head => ancestorsOf(graph, head));
  const common = [...sets[0]].filter(id => sets.every(set => set.has(id)));
  return common.filter(id => !common.some(other => other !== id && ancestorsOf(graph, other).has(id))).sort();
}

/**
 * The best common ancestors found by walking down from the heads in descending generation (git's paint-down-to-common):
 * each version is marked with the heads that reach it; one reached by every head is a base, and everything below it is marked
 * stale; the walk ends when only stale versions are left, so history below the deepest common generation is never read.
 * `needsMore` says the walk reached a version whose parents the graph was not given (read deeper and walk again).
 */
export function paintDownToCommon(graph: Graph, heads: string[]): { bases: string[]; needsMore: boolean; visited: number } {
  const unique = [...new Set(heads)];
  if (unique.length === 0) return { bases: [], needsMore: false, visited: 0 };
  const all = (1n << BigInt(unique.length)) - 1n;
  const stale = 1n << BigInt(unique.length);
  const flags = new Map<string, bigint>();
  const queued = new Set<string>();
  const generationOf = (id: string): number => {
    const node = graph.get(id);
    if (!node) throw new Error(`The graph does not hold ${id}.`);
    return node.generation;
  };
  unique.forEach((head, index) => { flags.set(head, (flags.get(head) ?? 0n) | (1n << BigInt(index))); queued.add(head); });
  const found: string[] = [];
  let visited = 0;
  while ([...queued].some(id => (flags.get(id)! & stale) === 0n)) {
    let id = '';
    for (const candidate of queued) {
      if (id === '' || generationOf(candidate) > generationOf(id) || (generationOf(candidate) === generationOf(id) && candidate < id)) id = candidate;
    }
    queued.delete(id);
    visited += 1;
    let mark = flags.get(id)!;
    if ((mark & all) === all && (mark & stale) === 0n) {
      found.push(id);
      mark |= stale;
      flags.set(id, mark);
    }
    for (const parent of graph.get(id)!.parents) {
      if (!graph.has(parent)) {
        if ((mark & stale) === 0n) return { bases: [], needsMore: true, visited };
        continue;
      }
      const before = flags.get(parent) ?? 0n;
      if ((before | mark) !== before) { flags.set(parent, before | mark); queued.add(parent); }
    }
  }
  const bases = found.filter(id => !found.some(other => other !== id && ancestorsOf(graph, other).has(id))).sort();
  return { bases, needsMore: false, visited };
}

/** The heads that are not an ancestor of another head (the ones a merge must join), in the order given. */
export function tips(graph: Graph, heads: string[]): string[] {
  const unique = [...new Set(heads)];
  return unique.filter(head => !unique.some(other => other !== head && ancestorsOf(graph, other).has(head)));
}

/** The name of the ref that holds a merge's conflicts until they are resolved. */
export const conflictRefOf = (prefix: string, into: string, version: string): string => `${prefix}${into}/${version.slice(3, 11)}`;

/** A printed path back into segments; an element's key field is the one the rule holds that list by (default `id`). */
export function parsePrinted(text: string, content: Value, rule: CompiledRule): Path {
  const path: Path = [];
  for (const token of pathTokens(text)) {
    if ('list' in token) throw new Error(`${text} names every element ([]); a place names one.`);
    if ('at' in token) {
      const list = valueAt(content, path);
      const spec = rule.specAt(path, [list]);
      path.push({ at: token.at, by: spec.way === 'sequence' ? spec.key ?? 'id' : 'id' });
    } else {
      path.push({ key: 'key' in token ? token.key : token.name });
    }
  }
  return path;
}

export type Resolution = { path: string; verb: 'keep' | 'take' | 'replace' | 'merge'; side?: string; value?: Json };

/** Invariant 4: the content with each named conflict place settled; throws in plain words when a resolution cannot apply. */
export function applyResolutions(content: Json, resolutions: Resolution[], rule: CompiledRule): Json {
  if (!isObject(content)) throw new Error('Only an object content can be resolved place by place.');
  const out = structuredClone(content) as { [key: string]: Json };
  for (const resolution of resolutions) {
    const path = parsePrinted(resolution.path, out, rule);
    const place = valueAt(out, path);
    if (!isConflict(place)) throw new Error(`${resolution.path} holds no conflict to resolve.`);
    const conflict = (place as { $conflict: { base: Json; sides: { ref: string; value: Json }[] } }).$conflict;
    let value: Value;
    if (resolution.verb === 'keep') value = conflict.base;
    else if (resolution.verb === 'take') {
      const side = conflict.sides.find(candidate => candidate.ref === resolution.side);
      if (!side) throw new Error(`${resolution.path}: no side ${resolution.side ?? '(none named)'}; the sides are ${conflict.sides.map(candidate => candidate.ref).join(', ')}.`);
      value = side.value;
    } else if (resolution.verb === 'replace' || resolution.verb === 'merge') {
      if (resolution.value === undefined) throw new Error(`${resolution.path}: ${resolution.verb} needs the value to put there.`);
      value = resolution.value;
    } else {
      throw new Error(`${resolution.path}: the verb ${String(resolution.verb)} is none of keep, take, replace, merge.`);
    }
    // A conflict's base or side shown as null for an absent place puts the place back to absent.
    if (!putAt(out, path, value === null && conflict.base === null && resolution.verb === 'keep' ? undefined : value)) {
      throw new Error(`${resolution.path} could not be written.`);
    }
  }
  return out;
}

/** The units that differ between two contents: added, removed and changed printed paths. */
export function unitDiff(a: Map<string, Json>, b: Map<string, Json>): { added: string[]; removed: string[]; changed: string[] } {
  const same = (x: Json, y: Json) => makeHashCodeHexFromJson(x) === makeHashCodeHexFromJson(y);
  return {
    added: [...b.keys()].filter(path => !a.has(path)).sort(),
    removed: [...a.keys()].filter(path => !b.has(path)).sort(),
    changed: [...a.keys()].filter(path => b.has(path) && !same(a.get(path)!, b.get(path)!)).sort(),
  };
}
