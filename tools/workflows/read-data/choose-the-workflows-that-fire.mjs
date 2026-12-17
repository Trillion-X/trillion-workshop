// tools/workflows/read-data/choose-the-workflows-that-fire.mjs
//
// Every workflow is a candidate branch of the one tree. Each says when it fires on its own row (branches/fires-when.json):
// a list of conditions, each the {fields, tree} tool:filter-rows-by-rules takes, evaluated over one seed part. This takes
// the person's own workflow rows as values (`own`, read by the caller from wherever the person keeps them) beside
// published recipes explicitly supplied by that caller (`published`), the person's own row winning, and lets the formula engine (its Rust module, called directly) say which
// conditions keep which parts. Nothing here names a workflow, a branch or a tag: a workflow added, or a kit installed,
// is a candidate at once.
//
//   chooseTheWorkflowsThatFire({ parts: [{ ...typed fields, carry? }], own?: [{ id, value: { recipe?, title, fires_when, definition?, kept_in? } }], shadow_ids?: [id], operators?, within?, installed?, explain? })
//     -> { workflows, own, catalog_only, chosen: [{ workflow, part, condition, input, installed, score, rank, kept_in?, definition?, carry? }],
//          named: { unfinished, unconditioned, broad, unmatched_parts }, within: [{ workflow, part, condition }],
//          shadowed?: [{ workflow, kept_in, kept_by }] }
//   explain: true adds why: each choice's label, made_by, from, matched and weight, and the lists named counts:
//     unfinished: [{ workflow, condition, part?, incomplete }], unconditioned: [{ workflow, label }], broad: [{ workflow, condition, kept_parts, of }], unmatched_parts: [part]
//
// The answer without explain is what a run holds and carries in every later envelope (tool:run-a-workflow refuses a run past
// 32 KB): route-each-row-change binds only workflow, condition, input, installed and kept_in of each choice, and wf find
// ranks by score. On Nov 22 2026 the explained answer (156 unconditioned workflows by label, every part a condition could not
// read) took the router's runs to 43,056 bytes and every run failed from 6:29 AM CST. The lists depend only on the rows, the
// installed recipes and the parts, so whoever fixes them asks again with the same parts and explain: true.
//
// within names the workflows of the runs this choice is made inside (the run itself and every run above it). A workflow
// in that chain is never chosen again, so no workflow starts itself through its own parts, at any depth; its matches are
// named in within instead of being dropped unseen.
//
// installed: false leaves the installed recipes out: the candidates are only the person's own rows.
//
// A part's carry is never judged: it goes on with each choice made of that part, so whoever acts on a choice has what it
// needs of the part (a change's key, time and fact fields) without looking the part up again. Why (Dec 1 2026): the router
// reads a range of row changes a page of about a thousand at a time, and an engine step that picked each choice's change
// out of the page's list read the whole list for every choice: 400 changes took 51 s, 200 took 14 s.
// A chosen own row that carries its definition hands it on, so whoever starts the run starts it from the row.
//
// installed says an installed recipe holds the chosen id. kept_in is where an own row says its definition is kept (the
// caller's name for that store, given when the caller read only the row's conditions): every choice made by an own row
// names it, whether or not an installed recipe holds the same id, so the caller starts that workflow from the person's row
// (start-from-rows) and never through the installed workflow's own wakes; such a choice hands on no definition, since the
// starter reads it from where it is kept. The person's row is the workflow: its id shadows the installed copy.
// Why (Dec 1 2026): the choice named kept_in for an installed id only when the caller's hand-kept list over_installed named
// it. Of 477 own rows with a live condition in the person's workflows database, 429 shared an id with a shipped recipe and 4 were
// listed, so the other 425 went the installed road, where only a switched-on chosen-- wake starts them: 14 of 458 were on
// on Elestio. workflow:get-a-stalled-agent-moving-again was chosen for stopped chats and nothing heard it (heard_by 0).
//
// A condition that is Off, unfinished (a rule the engine cannot evaluate) or has no rule at all chooses nothing; the
// last two are counted (and named, with explain) so the run can fix them, and so is a part that lacks a field the condition
// reads (unfinished, with the field named), so no condition is dropped unseen. A workflow with no condition is counted in
// unconditioned (named with its label, with explain), so the run can judge it by its words and write the condition it
// judged back onto the workflow's row.

import { readFileSync } from 'node:fs';
import { initSync, filterRecords, compileRules, replaceRows, filterLoadedRows } from '../../formula-engine/built-stored-bytes/formula-engine/formula_engine.js';
import { conditionProblems, FIRES_WHEN } from './fires-when.mjs';
initSync({ module: readFileSync(new URL('../../formula-engine/built-stored-bytes/formula-engine/formula_engine_bg.wasm', import.meta.url)) });

const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const parsed = (value, where) => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { throw new Error(`${where} is not JSON.`); }
};

// Only the publication rows the caller chose to supply, by id. No implicit catalog or filesystem read.
function catalogRecipes(published) {
  if (!Array.isArray(published) || !published.every(row => object(row) && typeof row.id === 'string' && row.id)) throw new Error('published must be a list of recipe payloads, each with its id.');
  const byId = new Map();
  for (const payload of published) {
    if (payload.id && !byId.has(payload.id)) byId.set(payload.id, { label: payload.label, conditions: payload[FIRES_WHEN.field] });
  }
  return byId;
}

// The person's own workflow rows, as given, by recipe id. When rows of one id come from more than one store (a caller that
// reads several stores, as route-each-row-change does with own.credential_name then own.also_read), the first row given keeps
// the id and each later one is named in shadowed ({ workflow, kept_in: where the left-out row is kept, kept_by: where the
// kept one is }), so a pursuit's row never silently replaces another's.
function ownWorkflows(rows = []) {
  if (!Array.isArray(rows) || !rows.every(row => object(row) && typeof row.id === 'string')) throw new Error('own must be a list of the person\'s workflow rows, each { id, value }.');
  const byId = new Map(), shadowed = [];
  for (const row of [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const value = row.value ?? {};
    const id = typeof value.recipe === 'string' && value.recipe ? value.recipe : `workflow:${row.id}`;
    if (value.kept_in !== undefined && (typeof value.kept_in !== 'string' || !value.kept_in)) throw new Error(`${row.id} kept_in must name where the row is kept.`);
    if (byId.has(id)) { shadowed.push({ workflow: id, kept_in: value.kept_in ?? null, kept_by: byId.get(id).keptIn ?? null }); continue; }
    byId.set(id, { label: value.title, conditions: parsed(value[FIRES_WHEN.field], `${row.id} ${FIRES_WHEN.field}`), definition: parsed(value.definition, `${row.id} definition`), keptIn: value.kept_in });
  }
  return { byId, shadowed };
}

// The rules a condition holds, each as the key its rarity is counted under: a rule with a list of values gives one key
// per value (a tag), any other rule one key for itself; a field is named by its path, so two conditions that read the
// same place share keys.
function ruleLeaves(condition) {
  const pathOf = new Map(condition.fields.map(field => [field.id, JSON.stringify(field.path ?? [field.id])]));
  const leaves = [];
  const walk = node => {
    if (node?.kind === 'group') { if (!node.negate) node.rules.forEach(walk); return; }
    if (node?.kind !== 'rule') return;
    const at = pathOf.get(node.field);
    const values = Array.isArray(node.params?.values) ? node.params.values : null;
    leaves.push({ rule: node, keys: values ? values.map(value => `${at}|${node.operator}|${JSON.stringify(value)}`) : [`${at}|${node.operator}|${JSON.stringify(node.params ?? null)}`], values });
  };
  walk(condition.tree);
  return leaves;
}

// Each condition's rules compiled once (compileRules), kept by the condition's own content and its operators: a condition
// whose fires_when changed is another key, so a change takes effect on the next choice and nothing is ever invalidated by
// hand, and an unchanged one is never compiled again in this process. The parts of one choice are loaded into the engine
// once (replaceRows) and every condition is judged over that one loaded table (filterLoadedRows). Why (Dec 17 2026, the
// row-change router on Elestio, run 1797523212-30767937742000): filterRecords was called once per condition with every part,
// so each of the 588 live conditions copied the whole page of parts into the engine and back; 100 changes took 23,086 ms to
// choose. Compiled once and loaded once, the same 100 changes took 121 ms (compiling all 588: 9 ms), every match the same.
const compiled = new Map();
function bindingOf(condition, operators) {
  const key = JSON.stringify([condition.fields, condition.tree, operators ?? null]);
  if (!compiled.has(key)) compiled.set(key, compileRules({ tree: condition.tree, fields: condition.fields, ...(operators ? { operators } : {}) }).binding);
  return compiled.get(key);
}

const valueAt = (record, path) => path.reduce((value, key) => (value == null ? undefined : value[key]), record);

// The fields a condition's rules read that a part does not carry at all: such a rule cannot be evaluated for that part.
function fieldsMissingFrom(condition, part) {
  const missing = new Set();
  const walk = node => {
    if (node?.kind === 'group') return node.rules.forEach(walk);
    if (node?.kind !== 'rule') return;
    const field = condition.fields.find(item => item.id === node.field);
    if (field && valueAt(part, field.path ?? [field.id]) === undefined) missing.add(field.id);
  };
  walk(condition.tree);
  return [...missing];
}

// The keys of one condition that this part meets: a value rule by the values the part holds, any other rule when the
// formulas engine says it holds for the part alone.
function metKeys(condition, part, operators) {
  const met = [];
  for (const { rule, keys, values } of ruleLeaves(condition)) {
    if (!filterRecords({ records: [part], fields: condition.fields, tree: rule, ...(operators ? { operators } : {}) }).matches.length) continue;
    if (!values) { met.push(...keys); continue; }
    const field = condition.fields.find(item => item.id === rule.field);
    const held = [valueAt(part, field.path ?? [field.id])].flat();
    values.forEach((value, at) => { if (held.includes(value)) met.push(keys[at]); });
  }
  return met;
}

export async function chooseTheWorkflowsThatFire(input = {}) {
  let { parts } = input;
  const { own: ownRows = [], published = [], operators, within = [], installed = true, shadow_ids: shadowIds = [], explain = false } = input;
  if (typeof installed !== 'boolean') throw new Error('installed must be true or false.');
  if (typeof explain !== 'boolean') throw new Error('explain must be true or false.');
  if (!Array.isArray(within) || !within.every(id => typeof id === 'string')) throw new Error('within must be a list of workflow ids.');
  if (!Array.isArray(shadowIds) || !shadowIds.every(id => typeof id === 'string')) throw new Error('shadow_ids must be a list of workflow ids.');
  if (!Array.isArray(parts) || !parts.length || !parts.every(object)) throw new Error('parts must be a list of the seed\'s parts, each an object of its typed fields.');
  const carried = parts.map(part => part.carry);
  parts = parts.map(({ carry: _, ...judged }) => judged);
  const shipped = catalogRecipes(published);
  // Every id the person holds a row for shadows its installed copy, whether or not that row is among the rows handed in.
  const catalog = new Map(installed ? shipped : []);
  for (const id of shadowIds) catalog.delete(id);
  const { byId: own, shadowed } = ownWorkflows(ownRows);
  const ids = [...new Set([...own.keys(), ...catalog.keys()])].sort();
  const matches = [], unfinished = [], unconditioned = [];
  // How many workflows hold each rule key, over every live condition: the rarer a key, the more a match on it says.
  const holders = new Map();
  let conditioned = 0;
  replaceRows(parts);
  for (const workflow of ids) {
    const mine = own.get(workflow), shipped = catalog.get(workflow);
    const label = mine?.label ?? shipped?.label;
    // The person's own row for an id shadows the installed copy of that id, whatever its conditions: a row with none is unconditioned.
    const [conditions, from] = mine ? [mine.conditions, 'own'] : [shipped?.conditions, 'catalog'];
    const live = (Array.isArray(conditions) ? conditions : []).filter(item => !FIRES_WHEN.off_states.includes(item?.state));
    if (!live.length) { unconditioned.push({ workflow, label }); continue; }
    const keys = new Set();
    for (const item of live) {
      const wrong = conditionProblems([item], `${workflow} ${FIRES_WHEN.field}`);
      if (wrong.length) { unfinished.push({ workflow, condition: item?.label ?? null, incomplete: wrong }); continue; }
      ruleLeaves(item.condition).forEach(leaf => leaf.keys.forEach(key => keys.add(key)));
      const binding = bindingOf(item.condition, operators);
      const answer = binding ? filterLoadedRows(binding) : filterRecords({ records: parts, fields: item.condition.fields, tree: item.condition.tree, ...(operators ? { operators } : {}) });
      for (const part of answer.matches) matches.push({ workflow, label, part, item, from });
      // A part the condition kept nothing from, that lacks a field the condition reads, is named as unfinished, never dropped unseen.
      const kept = new Set(answer.matches);
      parts.forEach((part, at) => {
        if (kept.has(at)) return;
        const missing = fieldsMissingFrom(item.condition, part);
        if (missing.length) unfinished.push({ workflow, condition: item?.label ?? null, part: at, incomplete: missing.map(field => `part ${at} does not carry ${field}`) });
      });
    }
    if (keys.size) conditioned += 1;
    keys.forEach(key => holders.set(key, (holders.get(key) ?? 0) + 1));
  }
  // Specificity: the sum over the rule keys a part met of log(conditioned workflows / workflows holding that key), times the
  // condition's weight (its measured share of runs that ended done, written by learn-and-prune; 1 before any run).
  const chain = new Set(within);
  const inside = matches.filter(({ workflow }) => chain.has(workflow)).map(({ workflow, part, item }) => ({ workflow, part, condition: item.label }));
  // A condition that says `fold` (true, or { max_parts }) folds the parts it keeps for one workflow, one condition and one
  // input into one choice, up to max_parts of them (else the input's max_rows, else all): the choice names every part it
  // took in, as `folded`, and the next batch is the next choice. One run then does the work of a burst, never one run per
  // change. Why (Dec 3 2026): a bulk insert of N library rows told N facts and would have started N runs of the describer.
  const batches = new Map(), unfolded = [], batchOf = new Map();
  for (const match of [...matches].sort((a, b) => a.part - b.part)) {
    if (chain.has(match.workflow) || !match.item.fold) { unfolded.push(match); continue; }
    const handed = { ...(parts[match.part].store ? { store: parts[match.part].store } : {}), ...(match.item.input ?? {}) };
    const key = JSON.stringify([match.workflow, match.item.label, handed]);
    const asked = match.item.fold?.max_parts ?? handed.max_rows;
    const limit = Number.isInteger(asked) && asked > 0 ? asked : Infinity;
    const list = batches.get(key) ?? [];
    batches.set(key, list);
    const last = list.at(-1);
    if (last && last.parts.length < limit) last.parts.push(match.part);
    else { const batch = { parts: [match.part] }; list.push(batch); batchOf.set(match, batch); unfolded.push(match); }
  }
  const chosen = unfolded.filter(({ workflow }) => !chain.has(workflow)).map(match => {
    const { workflow, label, part, item, from } = match;
    const matched = metKeys(item.condition, parts[part], operators);
    const weight = typeof item.weight === 'number' ? item.weight : 1;
    const score = weight * matched.reduce((sum, key) => sum + Math.log(conditioned / (holders.get(key) ?? conditioned)), 0);
    const keptIn = from === 'own' ? own.get(workflow)?.keptIn : undefined;
    const definition = from === 'own' && !keptIn ? own.get(workflow)?.definition : undefined;
    const why = explain ? { label, made_by: item.made_by, from, matched, weight } : {};
    // A part's store (a row change's {credential_name}, the database it changed in) goes on in the input, so a workflow it
    // starts reads that database; the condition's own input wins. Never the part's where: for a message fact it names a vault entry.
    const input = { ...(parts[part].store ? { store: parts[part].store } : {}), ...(item.input ?? {}) };
    const folded = batchOf.get(match)?.parts;
    return { workflow, part, condition: item.label, input, installed: shipped.has(workflow), score: Number(score.toFixed(6)), ...why, ...(folded?.length > 1 ? { folded } : {}), ...(definition ? { definition } : {}), ...(keptIn ? { kept_in: keptIn } : {}), ...(carried[part] === undefined ? {} : { carry: carried[part] }) };
  }).sort((a, b) => a.part - b.part || b.score - a.score || (a.workflow < b.workflow ? -1 : 1));
  // A condition that keeps more than half of the parts it is shown says nothing about which work a part is: it is named in
  // broad so learn-and-prune rewrites it around the one situation its workflow is for.
  const kept = new Map();
  for (const { workflow, item, part } of matches) {
    const key = `${workflow}\u0000${item.label}`;
    if (!kept.has(key)) kept.set(key, { workflow, condition: item.label, parts: new Set() });
    kept.get(key).parts.add(part);
  }
  const broad = parts.length < 2 ? [] : [...kept.values()].filter(entry => entry.parts.size * 2 > parts.length)
    .map(entry => ({ workflow: entry.workflow, condition: entry.condition, kept_parts: entry.parts.size, of: parts.length }));
  const rankOf = new Map();
  for (const item of chosen) { item.rank = (rankOf.get(item.part) ?? 0) + 1; rankOf.set(item.part, item.rank); }
  for (const { folded } of chosen) for (const part of folded ?? []) if (!rankOf.has(part)) rankOf.set(part, 1);
  const lists = { unfinished, unconditioned, broad, unmatched_parts: parts.map((_, at) => at).filter(at => !rankOf.has(at)) };
  return {
    workflows: ids.length,
    own: own.size,
    catalog_only: ids.filter(id => !own.has(id)).length,
    chosen,
    named: Object.fromEntries(Object.entries(lists).map(([name, list]) => [name, list.length])),
    within: inside,
    ...(shadowed.length ? { shadowed } : {}),
    ...(explain ? lists : {}),
  };
}
