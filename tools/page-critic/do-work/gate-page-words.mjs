// tools/page-critic/do-work/gate-page-words.mjs
//
// Purpose
//   The one gate page words pass before they are saved, for every site and every client. A writer hands the gate the
//   values it is about to write (a row's columns, a words file's JSON, an article's markdown); the gate reads the page
//   owner's grade_rule rows (the site's row names where they are kept), turns the values into the lines a page shows,
//   judges them with judgeWords (judge-words.mjs, the same comparisons the rendered-page judge uses) and refuses the
//   write with each finding's says when any measured rule fails. Rules that need the rendered page or a model are
//   listed as left for the rendered-page backstop (workflow:judge-every-published-page), never passed.
//
//   import { pageLines, gatePageWords, keepPageWords, siteRules } from '.../tools/page-critic/do-work/gate-page-words.mjs';
//   pageLines(value) -> [{ text, tag?, inside?, before }]                 the lines a page shows for one written value
//   gatePageWords({ rubrics, values, given? }) -> { kept, says, findings, refused, left_for_the_page, lines, elapsed_ms }
//     given: values a rule names in rule.given (like the buyer's words), as the rendered-page judge takes them
//   siteRules({ store, site }, ask) -> { site, site_database, grade_rules_databases, rubrics }
//   keepPageWords({ store, site, table, key, values?, patch? }, ask) -> { kept, says, findings, ..., wrote: { key } | null }
//     patch: { column, path: [JSON key or array index, ...], expected: old text, value: new text }; one existing text leaf only.
//   `store` is the account's own database that keeps its site_page_sets rows (as tool:check-a-sites-page-set reads them).
//   `ask` is tool:run-sql-in-my-database's call: ask(request) -> { columns, rows, row_count }, throwing the database's words.
//
// Non-negotiable invariants
//   1. Fail closed. A write is kept only when the owner's rules were read, every measured word rule was trusted and
//      decided, and none failed. A rule whose known cases its comparison gets wrong (refused) refuses the write, since
//      the gate cannot vouch for the words; a site with no row, or rules that cannot be read, refuses the write. A rule
//      that needs the rendered page, a model, or values the writer did not hand in (rule.given) is listed under
//      left_for_the_page for the rendered-page judge: it neither passes nor refuses the write (Dec 4 2026, 12:00 PM CST: a
//      rule given the buyer's words, refused for lack of them, made the gate refuse every write of every site).
//   2. Every written value is judged: there is no list of columns that skip the gate, so no words reach a page around
//      it. Only a value that is an address alone (a link target, a path) is no shown words (ADDRESS).
//   3. Which rules apply to a site is DATA: the site's site_page_sets row in its account's store lists the databases
//      whose grade_rule rows judge its words (grade_rules_databases: the agency's by default, then a client's own). The
//      gate judges with their union; a later database's rule replaces an earlier one with the same id. A new site or
//      client is one row, never new wiring.
//   4. Words are written by one statement after they pass, in the same call: the gate is not a check a writer may skip
//      and then write anyway through this function.
//   5. A text-leaf patch judges its replacement through the same gate, with its JSON path's heading/quote context. It
//      changes only that leaf on exactly one existing row, only while the old text still matches, with create_missing
//      false. It never turns an absent, stale, nontext or ambiguous target into an insert or a whole-value replacement.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { readFileSync } from 'node:fs';
import { judgeWords } from './judge-words.mjs';

const SETTINGS = JSON.parse(readFileSync(new URL('../read-data/page-words.json', import.meta.url), 'utf8'));

// A value that is an address alone is where a link goes, not words a page shows.
const ADDRESS = /^(https?:\/\/|mailto:|tel:|\/|#|\.\/|\.\.\/)\S*$/i;
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

// Inline markdown and markup a page draws as plain words: pictures are no words, a link shows its own words.
const plainWords = text => String(text)
  .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/<[^>]+>/g, ' ')
  .replace(/(\*\*|__|`)/g, '')
  .replace(/(^|\s)[*_]([^*_\s][^*_]*?)[*_](?=\s|[.,;:!?]|$)/g, '$1$2')
  .replace(/\s+/g, ' ')
  .trim();

// One written string as the blocks a page draws from it: a markdown heading is a heading line, a list item its own
// line, a quote a line inside a blockquote, a fenced block a pre line, and consecutive plain lines one paragraph.
function stringLines(value, place) {
  const out = [];
  let paragraph = [];
  let fenced = false;
  const flush = () => { if (paragraph.length) out.push({ ...place, text: plainWords(paragraph.join(' ')) }); paragraph = []; };
  for (const raw of String(value).split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) { flush(); fenced = !fenced; continue; }
    if (fenced) { if (line) out.push({ ...place, tag: 'pre', text: line }); continue; }
    if (!line) { flush(); continue; }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const item = /^([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    const quote = /^>\s?(.*)$/.exec(line);
    if (heading) { flush(); out.push({ ...place, tag: `h${heading[1].length}`, text: plainWords(heading[2]) }); continue; }
    if (item) { flush(); out.push({ ...place, tag: 'li', text: plainWords(item[2]) }); continue; }
    if (quote) { flush(); out.push({ ...place, inside: [...(place.inside ?? []), 'blockquote'], text: plainWords(quote[1]) }); continue; }
    paragraph.push(line);
  }
  flush();
  return out.filter(line => line.text && !ADDRESS.test(line.text));
}

// The lines a page shows for any written value, in order. JSON walks every value; a key SETTINGS.places names marks
// where its words are drawn (a heading, a quote), so the rules that leave such lines out on a page leave them out here.
function walk(value, place) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^[[{]/.test(trimmed)) {
      try { return walk(JSON.parse(trimmed), place); } catch { /* words that open with a bracket are words */ }
    }
    return stringLines(value, place);
  }
  if (Array.isArray(value)) return value.flatMap(item => walk(item, place));
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, item]) => {
      const drawn = SETTINGS.places[key];
      return walk(item, drawn ? { ...place, ...(drawn.tag ? { tag: drawn.tag } : {}), inside: [...(place.inside ?? []), ...(drawn.inside ?? [])] } : place);
    });
  }
  return [];
}

export function pageLines(value) {
  const trail = [];
  return walk(value, {}).map(line => {
    const before = trail.slice(-SETTINGS.before_words).join(' ');
    trail.push(...line.text.split(' '));
    return { ...line, before };
  });
}

export function gatePageWords({ rubrics, values, given = {} }) {
  const started = performance.now();
  if (!Array.isArray(rubrics)) throw new Error('rubrics is required: the owner\'s grade_rule rows (their facts, with id)');
  const lines = pageLines(values);
  // A rule that names values its caller hands in (rule.given, like the buyer's words) is judged here only when the writer
  // handed them in; otherwise it is left for the rendered-page judge, whose caller hands them in, and never passed.
  const lacking = rule => Object.keys(rule.given ?? {}).filter(name => given[name] === undefined || given[name] === null);
  const waiting = rubrics.filter(rule => lacking(rule).length);
  const report = judgeWords({ lines, rubrics: rubrics.filter(rule => !lacking(rule).length), given });
  const says = [
    ...report.findings.map(finding => finding.says),
    ...report.refused.map(rule => `The rule ${rule.rubric} cannot judge words until its known cases pass (${rule.why}); repair its row.`),
  ];
  return {
    kept: !says.length,
    says,
    findings: report.findings.map(({ rubric, line, says: words }) => ({ rubric, line: lines[line].text, says: words })),
    refused: report.refused,
    decided_by: report.calibration.filter(rule => rule.passed).map(rule => rule.rubric),
    left_for_the_page: [...report.needs_the_page, ...report.needs_a_model.map(rule => ({ ...rule, needs: 'a model' })),
      ...waiting.map(rule => ({ rubric: rule.id, needs: `given ${lacking(rule).join(', ')}` }))],
    lines: lines.length,
    elapsed_ms: Math.round((performance.now() - started) * 100) / 100,
  };
}

// The site's row: its words' database and the database whose grade_rule rows judge them.
export async function siteRules({ store, site }, ask) {
  if (!store || !site) throw new Error('store and site are required: the account\'s database that keeps its site_page_sets rows, and the site');
  const found = await ask({ database: store, sql: 'SELECT site_database, grade_rules_databases FROM public.site_page_sets WHERE site = $1', params: [site] });
  const row = found.rows?.[0];
  if (!row) throw new Error(`${site} has no site_page_sets row in ${store}: a site's words are kept only for a site its row names`);
  const databases = Array.isArray(row.grade_rules_databases) ? row.grade_rules_databases.filter(Boolean) : [];
  if (!databases.length) throw new Error(`${site}'s row names no grade_rules_databases: its words cannot be judged, so none are kept`);
  // The union of every listed database's rules; a later database's rule replaces an earlier one with the same id (the
  // agency's set comes first, a client's own rows after it).
  const byId = new Map();
  for (const database of databases) {
    const rules = await ask({ database, sql: 'SELECT id, facts FROM things WHERE kind = $1 ORDER BY id', params: ['grade_rule'] });
    for (const { id, facts } of rules.rows ?? []) byId.set(id, { ...(typeof facts === 'string' ? JSON.parse(facts) : facts), id, kept_in: database });
  }
  return { site, site_database: row.site_database, grade_rules_databases: databases, rubrics: [...byId.values()] };
}

const quoted = name => {
  if (!IDENTIFIER.test(name)) throw new Error(`"${name}" is not a table or column name (lowercase letters, digits and _)`);
  return `"${name}"`;
};
const asParam = value => (value !== null && typeof value === 'object' ? JSON.stringify(value) : value);

const textPatch = patch => {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)
    || Object.keys(patch).some(name => !['column', 'path', 'expected', 'value'].includes(name))
    || typeof patch.column !== 'string' || !IDENTIFIER.test(patch.column)
    || !Array.isArray(patch.path) || !patch.path.length
    || patch.path.some(part => typeof part !== 'string' || part === '')
    || typeof patch.expected !== 'string' || typeof patch.value !== 'string') {
    throw new Error('patch must name one column, a nonempty JSON path, the expected existing text and its replacement value');
  }
  return patch;
};

// The gate sees only the supplied text, in the same semantic path it has in a full value. Existing sibling words are
// neither resubmitted nor replaced; the full-value gate and the rendered-page backstop retain their ordinary scope.
const patchWords = patch => ({
  [patch.column]: patch.path.reduceRight((value, part) => ({ [part]: value }), patch.value),
});

async function keepTextPatch({ database, table, key, patch }, ask) {
  const params = [];
  const parameter = value => { params.push(asParam(value)); return `$${params.length}`; };
  const keys = Object.keys(key);
  const where = keys.map(column => `${quoted(column)} IS NOT DISTINCT FROM ${parameter(key[column])}`).join(' AND ');
  // JSON paths are text[] parameters, never SQL syntax. A bound array is already a PostgreSQL array, not JSON text.
  params.push(patch.path);
  const path = `$${params.length}::text[]`;
  const expected = `to_jsonb(${parameter(patch.expected)}::text)`;
  const value = `to_jsonb(${parameter(patch.value)}::text)`;
  const column = `page.${quoted(patch.column)}`;
  const sql = `WITH candidates AS MATERIALIZED (SELECT tableoid, ctid FROM ${quoted(table)} WHERE ${where} LIMIT 2 FOR UPDATE), `
    + 'one_row AS (SELECT tableoid, ctid FROM candidates WHERE (SELECT count(*) FROM candidates) = 1) '
    + `UPDATE ${quoted(table)} AS page SET ${quoted(patch.column)} = jsonb_set(${column}, ${path}, ${value}, false) `
    + 'WHERE (page.tableoid, page.ctid) IN (SELECT tableoid, ctid FROM one_row) '
    + `AND jsonb_typeof(${column} #> ${path}) = 'string' AND ${column} #> ${path} = ${expected} `
    + `RETURNING ${keys.map(column => `page.${quoted(column)}`).join(', ')}`;
  const wrote = await ask({ database, sql, params });
  return wrote.rows?.[0] ?? null;
}

export async function keepPageWords({ store, site, table, key, values, patch }, ask) {
  if (!site || !table) throw new Error('site and table are required: the site whose page shows the words, and the table they are kept in');
  if (!key || typeof key !== 'object' || !Object.keys(key).length) throw new Error('key is required: the columns that name the row, { column: value }');
  if (patch !== undefined) {
    if (values !== undefined) throw new Error('Give values or patch, never both');
    patch = textPatch(patch);
    if (Object.hasOwn(key, patch.column)) throw new Error('A text patch cannot change a column that names the row');
  } else if (!values || typeof values !== 'object' || !Object.keys(values).length) throw new Error('values is required: the columns to write, { column: value }');
  const owner = await siteRules({ store, site }, ask);
  const judged = gatePageWords({ rubrics: owner.rubrics, values: patch ? patchWords(patch) : values });
  if (!judged.kept) return { ...judged, site, table, wrote: null };
  if (patch) {
    const wrote = await keepTextPatch({ database: owner.site_database, table, key, patch }, ask);
    return wrote ? { ...judged, site, table, wrote } : {
      ...judged, kept: false, site, table, wrote: null,
      says: ['The row or text at that path is absent, ambiguous, or has changed. Read it again before retrying.'],
    };
  }
  const keyColumns = Object.keys(key);
  const columns = [...keyColumns, ...Object.keys(values).filter(column => !(column in key))];
  const row = { ...values, ...key };
  const updates = columns.filter(column => !(column in key)).map(column => `${quoted(column)} = EXCLUDED.${quoted(column)}`);
  const sql = `INSERT INTO ${quoted(table)} (${columns.map(quoted).join(', ')}) VALUES (${columns.map((_, at) => `$${at + 1}`).join(', ')}) `
    + `ON CONFLICT (${keyColumns.map(quoted).join(', ')}) ${updates.length ? `DO UPDATE SET ${updates.join(', ')}` : 'DO NOTHING'} `
    + `RETURNING ${keyColumns.map(quoted).join(', ')}`;
  const wrote = await ask({ database: owner.site_database, sql, params: columns.map(column => asParam(row[column])) });
  return { ...judged, site, table, wrote: wrote.rows?.[0] ?? null };
}
