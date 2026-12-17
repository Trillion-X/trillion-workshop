#!/usr/bin/env node
/**
 * continue-an-existing-cut/do-work/replay-plans.mjs
 *
 * Purpose
 *   tool:merge-edits-by-replaying-their-plans. The merge of an edit that several branches changed at once: an edit is made by
 *   operations, so it is merged by replaying every branch's operations onto the edit they all started from, never by merging the
 *   edit's text (Dec 9 2026: a line merge of three edits of the Ethos forehand short conflicted where one branch replaced span 02
 *   and another span 03, two hunks that touch, though the changes did not clash). It is the `derive` unit of a merge_rule
 *   (merge-changes-from-branches ways.ts): after the merge settles every other unit, it computes the edit from the merged content.
 *
 * The plans
 *   An edit kept at <folder>/edit.json in a content's file map has its plans beside it, one per ref that changed it:
 *   <folder>/plans/<ref>.json, each an operations file (version 1, base.edl_identity, said, ops; each op cites the person's words in
 *   said that ask for its part, and a plan with an op they do not ask for does not apply: refuseWhatThePersonDidNotAsk). The plans replayed are those whose
 *   base is the edit the merge started from (the derive unit's value in the merged content is the base's, since a derived unit is
 *   never merged); a plan with another base was replayed before, and is history.
 *
 * Invariants
 *   1. Order never decides the result. Before anything is applied the plans are checked against each other: two plans naming the
 *      same span, narration row, overlay or field; a plan whose removal or split renumbers a narration row another plan names; two
 *      plans adding to the end of the same list; or a plan that changes the cut's length before a time another plan places
 *      something at (captions are timed to the whole cut) is a conflict, with that reason. Then the plans are applied in ref-name
 *      order and in the reverse order, and two different edits are a conflict naming the first place they differ.
 *   2. A conflict is answered, never resolved: {conflict: reason}. A refusal of continue-an-existing-cut is a conflict in its own
 *      words.
 *   3. The edit answered is the forward order's, laid by applyEditOperations and relayRoom (the one owner of each
 *      operation and of room), kept in Files, and answered by its identity: {value: "1f:..."}.
 *
 * Standard input: the derive call {kind, path, together, content}. path is the edit's place, `<field>["<file name>"]`.
 * Standard output: one JSON line {result: {value} | {conflict}}. Work (drawn captions, the receipt) goes in replayed/ under the
 * current folder, the folder the edit's relative files are read from.
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { keptBytesHere } from '../../live-namespace/do-work/kept-bytes-on-this-computer.mjs';
import { identityCacheHere, openIdentityCache } from '../../live-namespace/do-work/local-identity-cache.mjs';
import { applyEditOperations, workPlace, fileLengthOfRow, identityOfFile, refuseRemovedSpeechThePersonDidNotName, refuseWhatThePersonDidNotAsk, relayRoom, savedWords, timelineOfEdit } from './prepare-revision.mjs';
import { pathResolver } from '../../play-an-edit-from-its-recipe/do-work/recipe.mjs';

const EPS = 1e-6;
const byBytes = (a, b) => (Buffer.compare(Buffer.from(a), Buffer.from(b)));
// The operations that place something at a cut second (their `start`, or `from` for a range), and the ones that draw captions.
const PLACES_AT = { 'replace-narration': 'start', 'add-placement': 'start', 'add-overlay': 'start', 'replace-overlay': 'start', 'remove-narration-range': 'from' };

/** What one plan does to the base, measured by applying it alone (a dry run: nothing drawn, nothing written). */
export function factsOfPlan(base, plan) {
  // narration boundaries are held to the saved words of the plan's words_folder, as an apply holds them
  const { edl, changes } = applyEditOperations(base, plan.ops, { dryRun: true, words: savedWords(plan.words_folder),
    resolveFile: pathResolver(join(workPlace(), 'edit.json'), workPlace()) });
  // a merged plan changes the person's cut as much as an applied one: each operation is asked for by the person's own words
  refuseWhatThePersonDidNotAsk(plan.said, plan.ops, changes, { approved: plan.approved, checks: plan.checks, reviews: plan.reviews, base: plan.base });
  // and every word the person said that the plan takes out is named by their own cited words
  refuseRemovedSpeechThePersonDidNotName({ wordsFolder: plan.words_folder, base, edl, said: plan.said, ops: plan.ops, lengthOf: fileLengthOfRow(pathResolver(join(workPlace(), 'edit.json'), workPlace())) });
  const facts = { ref: plan.ref, names: new Map(), renumbersAfter: Infinity, overlaysRenumberAfter: Infinity, appendsTo: new Set(), movesTimeFrom: Infinity, placesAt: [] };
  const name = (what, key) => facts.names.set(`${what} ${key}`, what);
  const starts = new Map(timelineOfEdit(base).segments.map(row => [row.span, row.start]));
  for (const change of changes) {
    const { target } = change, op = plan.ops[change.index];
    if (target.span !== undefined) name('span', target.span);
    if (target.overlay !== undefined && !target.added) name('overlay', target.overlay);
    if (target.added) facts.appendsTo.add('overlays');
    if (target.removed) facts.overlaysRenumberAfter = Math.min(facts.overlaysRenumberAfter, target.overlay);
    if (target.field !== undefined) name('field', target.field);
    if (target.narration !== undefined && target.narration !== null) name('narration row', target.narration);
    if (target.narration_added !== undefined) facts.appendsTo.add('narration');
    for (const row of target.narration_removed ?? []) { name('narration row', row); facts.renumbersAfter = Math.min(facts.renumbersAfter, row); }
    for (const row of target.narration_shifted ?? []) name('narration row', row);
    if (op.op === 'remove-narration-range' && Array.isArray(change.after) && change.after.length === 2 && target.narration !== null) {
      facts.renumbersAfter = Math.min(facts.renumbersAfter, target.narration);
    }
    if (op.op === 'remove') facts.movesTimeFrom = Math.min(facts.movesTimeFrom, (starts.get(target.span) ?? 0) + (op.from ?? 0));
    if (PLACES_AT[op.op] && Number.isFinite(op[PLACES_AT[op.op]])) facts.placesAt.push({ at: op[PLACES_AT[op.op]], what: `ops[${change.index}] ${op.op}` });
    if (op.captions !== undefined) facts.placesAt.push({ at: 0, what: `ops[${change.index}] ${op.op}'s captions, timed to the whole cut` });
  }
  // A plan that changes the cut's length some other way than a remove moves time from its start.
  if (Math.abs(timelineOfEdit(edl).length_s - timelineOfEdit(base).length_s) > EPS && facts.movesTimeFrom === Infinity) facts.movesTimeFrom = 0;
  return facts;
}

/** Every reason two plans cannot be applied in an order that does not matter (invariant 1); [] when there is none. */
export function plansAgainstEachOther(base, plans) {
  const reasons = [], facts = [];
  for (const plan of plans) {
    try { facts.push(factsOfPlan(base, plan)); } catch (error) { reasons.push(`The plan of ${plan.ref} does not apply to the base edit: ${error.message}`); }
  }
  for (const [i, a] of facts.entries()) {
    for (const b of facts.slice(i + 1)) {
      for (const key of a.names.keys()) if (b.names.has(key)) reasons.push(`${a.ref} and ${b.ref} both name ${key}.`);
      for (const [x, y] of [[a, b], [b, a]]) {
        const renumbered = [...y.names.keys()].filter(key => key.startsWith('narration row ') && Number(key.slice(14)) > x.renumbersAfter);
        if (renumbered.length) reasons.push(`${x.ref} takes out or splits narration row ${x.renumbersAfter}, which renumbers ${renumbered.join(', ')} that ${y.ref} names.`);
        const shifted = [...y.names.keys()].filter(key => key.startsWith('overlay ') && Number(key.slice(8)) > x.overlaysRenumberAfter);
        if (shifted.length) reasons.push(`${x.ref} takes out overlay ${x.overlaysRenumberAfter}, which renumbers ${shifted.join(', ')} that ${y.ref} names.`);
        const moved = y.placesAt.filter(place => place.at >= x.movesTimeFrom - EPS);
        if (moved.length) reasons.push(`${x.ref} changes the cut's time from ${x.movesTimeFrom} s, and ${y.ref} places ${moved.map(place => `${place.what} at ${place.at} s`).join(', ')}.`);
      }
      for (const list of a.appendsTo) if (b.appendsTo.has(list)) reasons.push(`${a.ref} and ${b.ref} both add to the end of the ${list}, so the order would decide which comes first.`);
    }
  }
  return reasons;
}

/** The edit's JSON with each file drawn under `out` named by its identity, so two orders drawn into two folders compare. */
function comparable(value, out) {
  if (typeof value === 'string') return value.startsWith(out) ? identityOfFile(value) : value;
  if (Array.isArray(value)) return value.map(item => comparable(item, out));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, comparable(item, out)]));
  return value;
}

function firstDifference(a, b, path = '') {
  if (isDeepStrictEqual(a, b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const found = firstDifference(a[key], b[key], `${path}${Array.isArray(a) ? `[${key}]` : `.${key}`}`);
      if (found) return found;
    }
  }
  return path || '(the whole edit)';
}

/** Apply the plans' operations in the given order to the base, into `out`; then lay the room again (relayRoom), judged against the
 * saved words in `wordsFolder`. `drawings` holds the captions already drawn for the other order (prepare-revision.mjs); `geometryOf`,
 * when given, reads the edit's clip geometry a caption is placed by (prepare-revision.mjs reads it with clip_geometry.py otherwise). */
function applyInOrder(base, plans, out, wordsFolder, drawings, geometryOf) {
  mkdirSync(out, { recursive: true });
  const ops = plans.flatMap(plan => plan.ops);
  const { edl, changes } = applyEditOperations(base, ops, { out, drawings, words: savedWords(wordsFolder),
    resolveFile: pathResolver(join(workPlace(), 'edit.json'), workPlace()), ...(geometryOf ? { geometryOf } : {}) });
  const room_relaid = relayRoom(edl, { wordsFolder });
  return { edl, changes, room_relaid };
}

/** The replay (invariants 1 to 3) of plans [{ref, ops}] onto the base edit: {edl, changes} or {conflict}. */
export function replayPlans({ base, plans, out, wordsFolder, geometryOf }) {
  if (plans.length === 0) return { conflict: 'No plan names this edit as its base, so there is nothing to replay.' };
  const ordered = [...plans].sort((x, y) => byBytes(x.ref, y.ref));
  const reasons = plansAgainstEachOther(base, ordered);
  if (reasons.length) return { conflict: reasons.join(' ') };
  let forward, reverse;
  // The reverse order asks for the captions the forward order drew: a request drawn once is not drawn again (prepare-revision.mjs).
  const drawings = new Map();
  try {
    forward = applyInOrder(base, ordered, join(out, 'forward'), wordsFolder, drawings, geometryOf);
    reverse = applyInOrder(base, [...ordered].reverse(), join(out, 'reverse'), wordsFolder, drawings, geometryOf);
  } catch (error) {
    return { conflict: `continue-an-existing-cut refused the replay: ${error.message}` };
  }
  const [a, b] = [comparable(forward.edl, join(out, 'forward')), comparable(reverse.edl, join(out, 'reverse'))];
  const differs = firstDifference(a, b);
  if (differs) return { conflict: `The plans give a different edit in reverse order, first at ${differs}, so their order would decide the result.` };
  return { edl: forward.edl, changes: forward.changes, room_relaid: forward.room_relaid, refs: ordered.map(plan => plan.ref) };
}

/** `<field>["<file name>"]` -> [field, file name]. */
export function placeOf(path) {
  const found = /^([A-Za-z_][A-Za-z0-9_]*)\[("(?:[^"\\]|\\.)*")\]$/.exec(path ?? '');
  if (!found) throw new Error(`The edit's place must be a file of a file map, such as files["src/timeline/edit.json"]; it is ${path}.`);
  return [found[1], JSON.parse(found[2])];
}

/** Replay the plans and keep the edit. A rule that names a receipt path derives both identities together. */
export async function deriveEdit({ path, content, together = [] }, { readBytes, keepBytes } = keptBytesHere(), here = workPlace()) {
  const [field, file] = placeOf(path);
  const files = content?.[field];
  const baseIdentity = files?.[file];
  if (typeof baseIdentity !== 'string' || !baseIdentity.startsWith('1f:')) return { conflict: `${path} holds no kept edit to replay plans onto.` };
  const folder = `${dirname(file)}/plans/`;
  const receiptPaths = together.filter(place => place !== path);
  if (receiptPaths.length > 1) return { conflict: 'The edit derives at most one operations receipt alongside the edit.' };
  const [receiptPath] = receiptPaths;
  if (receiptPath !== undefined) {
    const [receiptField, name] = placeOf(receiptPath);
    if (receiptField !== field || !name.startsWith(folder) || !name.endsWith('.json') ||
        name.slice(folder.length, -'.json'.length).split('/').some(part => !part || part === '.' || part === '..')) {
      return { conflict: `The operations receipt must be a JSON file under ${folder} in the edit's file map.` };
    }
  }
  const read = async identity => {
    const bytes = await readBytes(identity);
    if (bytes === null) throw new Error(`Files holds no ${identity}.`);
    return JSON.parse(Buffer.from(bytes).toString('utf8'));
  };
  // Every plan and the base edit are read at the same time: none is needed to know which others to read.
  const names = Object.keys(files).filter(key => key.startsWith(folder) && key.endsWith('.json')).sort(byBytes);
  const [base, ...found] = await Promise.all([read(baseIdentity), ...names.map(name => read(files[name]))]);
  const plans = names.flatMap((name, at) => found[at]?.base?.edl_identity === baseIdentity
    ? [{ ref: name.slice(folder.length, -'.json'.length), identity: files[name], said: found[at].said, approved: found[at].approved, checks: found[at].checks, reviews: found[at].reviews, base: found[at].base, words_folder: found[at].words_folder, ops: found[at].ops }] : []);
  mkdirSync(join(here, 'replayed'), { recursive: true });
  const out = realpathSync(mkdtempSync(join(here, 'replayed', `${baseIdentity.slice(3, 11)}-`)));
  // the project's saved words (every <clip>.words.json its file map holds), so the replay judges room against them as an apply does
  const wordsFolder = join(out, 'words');
  mkdirSync(wordsFolder);
  for (const name of Object.keys(files).filter(key => key.endsWith('.words.json')).sort(byBytes)) {
    const bytes = await readBytes(files[name]);
    if (bytes === null) throw new Error(`Files holds no ${files[name]} (${name}).`);
    if (!existsSync(join(wordsFolder, basename(name)))) writeFileSync(join(wordsFolder, basename(name)), Buffer.from(bytes), { flag: 'wx' });
  }
  const replayed = replayPlans({ base, plans, out, wordsFolder });
  if (replayed.conflict) return { conflict: replayed.conflict };
  const bytes = Buffer.from(`${JSON.stringify(replayed.edl, null, 2)}\n`);
  const receipt = {
    protocol: 'replayed-plans/1', base: baseIdentity, plans: plans.map(({ ref, identity }) => ({ ref, identity })),
    order: replayed.refs, reverse_order_same: true, edl: { identity: makeHashCodeHexFromBytes(bytes) },
  };
  writeFileSync(join(out, 'edit.json'), bytes, { flag: 'wx' });
  writeFileSync(join(out, 'replay.json'), `${JSON.stringify({
    ...receipt, edl: { file: join(out, 'edit.json'), ...receipt.edl }, changes: replayed.changes,
    room_relaid: replayed.room_relaid,
  }, null, 2)}\n`, { flag: 'wx' });
  const value = await keepBytes(new Uint8Array(bytes));
  if (receiptPath === undefined) return { value };
  const receiptIdentity = await keepBytes(Buffer.from(`${JSON.stringify(receipt)}\n`));
  return { values: { [path]: value, [receiptPath]: receiptIdentity } };
}

const isProgram = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isProgram()) {
  let text = '';
  process.stdin.on('data', chunk => { text += chunk; }).on('end', async () => {
    try {
      const cache = openIdentityCache(identityCacheHere());
      process.stdout.write(`${JSON.stringify({ result: await deriveEdit(JSON.parse(text), keptBytesHere(null, undefined, cache)) })}\n`);
    } catch (error) {
      process.stderr.write(`replay-plans: ${error.message}\n`);
      process.exit(1);
    }
  });
}
