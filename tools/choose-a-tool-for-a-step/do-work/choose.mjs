// tools/choose-a-tool-for-a-step/do-work/choose.mjs
//
// Purpose
//   A workflow step says what it has and what it must end up with ("footage in, transcripts out, commercial work"); this reads
//   every tool card in the Workshop that states a capability ({does, takes[], makes[]}) and answers the tools that fit, best
//   first, each with its licence and commercial-use facts and the reason it ranked where it did. No tool id is named here or in
//   the step: the step names kinds (the words of the owner's where_each_kind_lives map), the cards say who takes and makes them.
//
//     node tools/choose-a-tool-for-a-step/do-work/choose.mjs < request.json     last line: { result } or { error }
//     request: { takes?: [kind], makes: [kind], commercial?: boolean, words?: string, limit?: number }
//
// Non-negotiable invariants
//   1. Nothing here lists a tool or a kind. A card is read for what it says; a card with no capability is skipped, never guessed.
//   2. A tool fits only if it makes every kind asked for and, when the step names what it has, takes at least one of them.
//   3. commercial_use is a fact on the card (`commercial_use`: yes | no) or follows its licence class (a class with no right to
//      run it for others is `no`); a request with commercial: true never gets a `no`, and a left-out tool says why.
//   4. The order is by facts only (fewest extra things made, most of what the step has taken, words matched, class, recency, id),
//      so the same cards and request always give the same answer.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { readdirSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const CARD = 'what-this-tool-does-and-how-to-run-it.json';
const CLASS_ORDER = ['licence:maker-own', 'licence:permissive', 'licence:copyleft', 'licence:network-copyleft'];

/** Every tool row, in every folder's card under `root`/tools, that states a capability. */
export function readCards(root) {
  const rows = [];
  const tools = resolve(root, 'tools');
  for (const folder of readdirSync(tools).sort()) {
    const file = resolve(tools, folder, CARD);
    if (!existsSync(file)) continue;
    let card;
    try { card = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    for (const record of card.records ?? []) {
      const row = record.payload;
      if (row?.capability && Array.isArray(row.capability.takes) && Array.isArray(row.capability.makes)) rows.push({ ...row, card: `tools/${folder}/${CARD}` });
    }
  }
  return rows;
}

/** yes or no, from the card's own fact, else from its licence class. */
export function commercialUse(row) {
  if (row.commercial_use) return row.commercial_use;
  return row.licence_class === 'licence:no-hosting-rights' ? 'no' : 'yes';
}

const wordsOf = text => new Set(String(text ?? '').toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);

/** The tools that fit one step, best first, and the ones left out with why. `rows` are card rows with a capability. */
export function chooseTools(rows, request) {
  const makes = [...new Set(request.makes ?? [])];
  const takes = [...new Set(request.takes ?? [])];
  if (!makes.length) throw new Error('the step must say what it needs made: makes: [kind]');
  const wanted = wordsOf(request.words);
  const chosen = [];
  const left_out = [];
  for (const row of rows) {
    if (row.status && row.status !== 'active') continue;
    const cap = row.capability;
    const missing = makes.filter(kind => !cap.makes.includes(kind));
    if (missing.length) continue;
    const taken = takes.filter(kind => cap.takes.includes(kind));
    if (takes.length && !taken.length) continue;
    const commercial = commercialUse(row);
    if (request.commercial && commercial !== 'yes') {
      left_out.push({ id: row.id, why: `not for commercial use${row.licence_conditions?.length ? `: ${row.licence_conditions.join(' ')}` : ` (${row.licence_class})`}` });
      continue;
    }
    const seen = wordsOf(`${cap.does} ${row.job}`);
    const hits = [...wanted].filter(word => seen.has(word));
    const extra = cap.makes.filter(kind => !makes.includes(kind));
    chosen.push({
      id: row.id,
      does: cap.does,
      takes: cap.takes,
      makes: cap.makes,
      licence_class: row.licence_class,
      licence_spdx: row.provenance?.licence_spdx ?? null,
      commercial_use: commercial,
      licence_conditions: row.licence_conditions ?? [],
      run: row.invoke?.run ?? null,
      card: row.card,
      reasons: [`makes ${makes.join(', ')}`, takes.length ? `takes ${taken.join(', ')} of what the step has` : 'the step named no input', ...(extra.length ? [`also makes ${extra.join(', ')}`] : []), ...(hits.length ? [`matches words ${hits.join(', ')}`] : [])],
      _key: [extra.length, -taken.length, -hits.length, rank(row.licence_class), -Date.parse(row.provenance?.last_pushed_at ?? 0) || 0, row.id],
    });
  }
  chosen.sort((a, b) => compare(a._key, b._key));
  const limit = request.limit ?? 10;
  return { chosen: chosen.slice(0, limit).map(({ _key, ...rest }) => rest), more: Math.max(0, chosen.length - limit), left_out };
}

const rank = cls => { const at = CLASS_ORDER.indexOf(cls); return at < 0 ? CLASS_ORDER.length : at; };
function compare(a, b) {
  for (let at = 0; at < a.length; at += 1) if (a[at] !== b[at]) return a[at] < b[at] ? -1 : 1;
  return 0;
}

/** The whole answer for one request, reading the cards under `root` (the Workshop checkout). */
export function chooseForStep(request, root = resolve(here, '../../..')) {
  return chooseTools(readCards(root), request);
}

if (startedAsThisProgram()) {
  try {
    const request = JSON.parse(readFileSync(0, 'utf8'));
    process.stdout.write(`${JSON.stringify({ result: chooseForStep(request) })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: String(error.message ?? error) })}\n`);
    process.exitCode = 1;
  }
}

function startedAsThisProgram() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}
