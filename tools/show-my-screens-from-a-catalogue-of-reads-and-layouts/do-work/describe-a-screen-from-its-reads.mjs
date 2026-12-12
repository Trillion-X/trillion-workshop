// tools/show-my-screens-from-a-catalogue-of-reads-and-layouts/do-work/describe-a-screen-from-its-reads.mjs
//
// PURPOSE
//   tool:describe-a-screen-from-its-reads, the one generic screen host: a page asks for one catalogue screen by its name
//   through tools:run (decision dec8-d6-screen-reads-20261210: a page reads its screen description through tools:run as
//   the signed-in person, never a page route), and this answers the screen's description. The screen is the catalogue row
//   `tool:<name>` of the catalogue file whose screen is { kind: "reads", reads: [{ id, tool, input }],
//   shown_when?, layout }: each read runs as a nested tools:run of its own owner's tool (the row declares them in
//   invoke.records.runs), its input drawn from the page's query, browser, the caller's account and the earlier reads'
//   answers; the layout is drawn from
//   what the reads answered and narrowed to what the query asks for (show_section, show_row).
//
//   Ported one to one from the older version's screen host (describe), layout walker (drawLayout) and narrowed screen
//   (narrowedTo, with its words in this tool's settings file, `narrowed`), the files moved-from.json names
//   under from-an-older-version. What changed:
//     - the reads run one after another as nested tools:run calls of this run (host.run), keyed by tool and input, instead
//       of the old account actions;
//     - the account is the run's signed-in caller (the row fills it from the task's context.account_id), never input;
//     - the backing automations are not carried: the automations they read have no owner here;
//     - a screen that is not a reads screen of the catalogue, or whose shown_when is not true, is refused with code
//       `not_found` instead of answering 404, since a tool answers a result or an error, not a status.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Nothing here names a screen, a read or a field: the catalogue rows and this tool's settings file are DATA.
//   2. Every computed value is a formula-engine binding evaluated by the one compiled evaluator; the
//      walker only adds the four structural nodes each, choose, join and apply.
//   3. A field whose value is null is left out of a description; a list leaves out its null items.
//   4. A read's input comes only from the page's query, its browser facts, the caller's account and what the reads
//      listed before it answered (`reads`), so one owner's answer is handed to the next owner as that owner's own
//      input; a read that fails fails the screen with that read's own words.

import { readFileSync } from 'node:fs';
import { initSync, evaluate as evaluateRequest } from '../../formula-engine/built-stored-bytes/formula-engine/formula_engine.js';
import catalogue from '../records/marketplace-screens.json' with { type: 'json' };
import settings from './describe-a-screen-from-its-reads.json' with { type: 'json' };

let ready = false;
/** The compiled formula evaluator's value of one binding over `input`. */
export function evaluateBinding(binding, input) {
  if (!ready) {
    initSync({ module: readFileSync(new URL('../../formula-engine/built-stored-bytes/formula-engine/formula_engine_bg.wasm', import.meta.url)) });
    ready = true;
  }
  return evaluateRequest({ binding, input }).value;
}

const object =value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isBinding = value => object(value) && value.$kind === 'binding';
const STRUCTURAL = new Set(['each', 'choose', 'join', 'apply']);

/** Every binding and structural node inside a transform's arguments replaced by its value in `context`. */
function resolvedArgs(value, context, evaluate) {
  if (isBinding(value)) return evaluateOne(value, context, evaluate);
  if (object(value) && STRUCTURAL.has(value.$kind)) return drawLayout(value, context, evaluate);
  if (Array.isArray(value)) return value.map(item => resolvedArgs(item, context, evaluate));
  if (object(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolvedArgs(item, context, evaluate)]));
  return value;
}

function evaluateOne(binding, context, evaluate) {
  const transform = Array.isArray(binding.transform)
    ? binding.transform.map(step => (step.args === undefined ? step : { ...step, args: resolvedArgs(step.args, context, evaluate) }))
    : binding.transform;
  return evaluate({ ...binding, ...(transform ? { transform } : {}) }, context) ?? null;
}

/** `layout` with every binding evaluated against `context` by `evaluate(binding, input)`. */
export function drawLayout(layout, context, evaluate = evaluateBinding) {
  if (isBinding(layout)) return evaluateOne(layout, context, evaluate);
  if (Array.isArray(layout)) return layout.map(item => drawLayout(item, context, evaluate)).filter(item => item !== null && item !== undefined);
  if (!object(layout)) return layout;
  if (layout.$kind === 'each') {
    const items = evaluateOne(layout.of, context, evaluate);
    if (items === null) return [];
    if (!Array.isArray(items)) throw new TypeError(settings.not_a_list);
    return items.map((item, index) => drawLayout(layout.as, { ...context, item, index }, evaluate)).filter(item => item !== null && item !== undefined);
  }
  if (layout.$kind === 'choose') {
    const chosen = evaluateOne(layout.when, context, evaluate) === true ? layout.then : layout.else;
    return chosen === undefined ? null : drawLayout(chosen, context, evaluate);
  }
  if (layout.$kind === 'apply') return evaluateOne({ $kind: 'binding', select: { from: 'self', path: ['value'] }, transform: layout.transform },
    { ...context, value: drawLayout(layout.to, context, evaluate) }, evaluate);
  if (layout.$kind === 'join') return layout.of.flatMap(part => {
    const drawn = drawLayout(part, context, evaluate);
    return drawn === null ? [] : Array.isArray(drawn) ? drawn : [drawn];
  });
  const drawn = {};
  for (const [key, value] of Object.entries(layout)) {
    const placed = drawLayout(value, context, evaluate);
    if (placed !== null && placed !== undefined) drawn[key] = placed;
  }
  return drawn;
}

const unquoted = text => String(text ?? '').trim().replace(/^[\s"'`“”‘’]+|[\s"'`“”‘’]+$/g, '').toLowerCase();
const askedFor = value => [...new Set([unquoted(value), ...String(value ?? '').split(',').map(unquoted)])].filter(Boolean);
const hostOfSite = site => { try { return new URL(/^[a-z][a-z0-9+.-]*:/i.test(site) ? site : `https://${site}`).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };
function rowNames(row) {
  const login = typeof row.id === 'string' && row.id.startsWith('login:');
  return [row.title, row.id, ...(login ? [row.pick, row.facts?.user, row.facts?.site, hostOfSite(row.facts?.site ?? '')] : [])].map(unquoted).filter(Boolean);
}

// A nested row is reached through its real ancestors: only the branch asked for is kept, its ancestors open.
function matchingRows(rows, names, depth = 0) {
  if (depth > settings.most_depth) return [];
  return rows.flatMap(row => {
    if (rowNames(row).some(name => names.includes(name))) return [{ ...row, starts_open: true }];
    const children = Array.isArray(row.children) ? matchingRows(row.children, names, depth + 1) : [];
    return children.length ? [{ ...row, children, starts_open: true }] : [];
  });
}

/** One screen's description narrowed to what the query asks for (show_section, show_row), else as built. */
export function narrowedTo(description, query = {}) {
  const sections = askedFor(query.show_section);
  const rows = askedFor(query.show_row);
  if (!sections.length && !rows.length) return description;
  const found = sections.length ? (description.sections ?? []).filter(section => sections.includes(unquoted(section.id))) : [];
  const kept = (found.length ? found : description.sections ?? [])
    .map(section => {
      if (!rows.length || !Array.isArray(section.rows)) return section;
      const { catalog: _catalog, ...plain } = section;
      return { ...plain, rows: matchingRows(section.rows, rows) };
    })
    .filter(section => !rows.length || (Array.isArray(section.rows) && section.rows.length));
  const shown = kept.length ? kept : found;
  if (!shown.length || (!rows.length && !found.length)) return description;
  const { lead: _lead, ...rest } = description;
  return { ...rest, hide_header: true, narrowed: settings.narrowed, sections: shown };
}

const refused = (code, message) => Object.assign(new Error(message), { code });

/** The catalogue's reads screen named `name` (a screen name, or its tool id), or null. */
export function readsScreenOf(name, rows = catalogue.tools) {
  const id = name.startsWith(settings.tool_prefix) ? name : `${settings.tool_prefix}${name}`;
  const screen = rows.find(row => row.id === id)?.screen;
  return screen?.kind === settings.reads_kind ? screen : null;
}

/** The tools the catalogue's reads screens run: what this tool's row declares it may run nested. */
export const readTools = (rows = catalogue.tools) => [...new Set(rows.flatMap(row => row.screen?.kind === settings.reads_kind ? row.screen.reads.map(read => read.tool) : []))].sort();

/** One screen's description: its reads run through `read(tool, input)`, its layout drawn from their answers. */
export async function describe(screen, { query = {}, browser = {}, account_id: accountId = '' }, read, evaluate = evaluateBinding) {
  const context = { query, browser, account_id: accountId };
  const answered = {};
  for (const one of screen.reads ?? []) answered[one.id] = await read(one.tool, drawLayout(one.input ?? {}, { ...context, reads: answered }, evaluate));
  const drawnFrom = { ...context, reads: answered };
  if (screen.shown_when !== undefined && screen.shown_when !== null && drawLayout(screen.shown_when, drawnFrom, evaluate) !== true) throw refused('not_found', settings.not_shown);
  return narrowedTo(drawLayout(screen.layout, drawnFrom, evaluate), query);
}

const textFields = value => object(value) && Object.values(value).every(item => typeof item === 'string');

/** tool:describe-a-screen-from-its-reads: { input: { screen, query?, browser? }, account_id } -> the screen's description.
 *  `account_id` is the run's signed-in caller (the row fills it from the task), never the input's. */
export async function describeAScreenFromItsReads({ input = {}, account_id: accountId = '' } = {}, host = {}) {
  if (!object(input) || typeof input.screen !== 'string' || !input.screen.trim() || input.screen.includes('/')) throw refused('bad_input', settings.bad_input);
  if (input.query !== undefined && !textFields(input.query)) throw refused('bad_input', settings.bad_query);
  if (input.browser !== undefined && !object(input.browser)) throw refused('bad_input', settings.bad_browser);
  const name = input.screen.trim();
  const screen = readsScreenOf(name);
  if (!screen) throw refused('not_found', settings.not_in_catalogue.replace('{screen}', name));
  const read = async (tool, given) => host.run(tool, given, { key: `${tool}:${JSON.stringify(given)}` });
  return describe(screen, { query: input.query ?? {}, browser: input.browser ?? {}, account_id: typeof accountId === 'string' ? accountId : '' }, read);
}
