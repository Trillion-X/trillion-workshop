// test-helpers/write-computer-inputs.mjs
//
// Purpose: gives every tool card of invoke kind `computer` the `computer` input its capabilities need
// (test-helpers/computer-input.mjs says what it is and why). The card keeps its own layout: the new property is written
// into the card's text where `input_schema.properties` opens, and the result is read back and must equal the card with the
// property set, else the whole card is rewritten from its data (two-space JSON).
//
//   node test-helpers/write-computer-inputs.mjs [--limit N]   writes at most N cards (a push is judged in batches), prints each
//
// Non-Negotiable Invariants:
//   1. A card that already names every capability and its parameters is not touched.
//   2. Nothing but input_schema.properties.computer changes in a card's data.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { computerInputSchema, findCapabilityList, missingFromComputerInput } from './computer-input.mjs';

const TOOLS = new URL('../tools/', import.meta.url);
const list = findCapabilityList();
if (!list) throw new Error("the engine's computer-capabilities.json is not here; set ENGINE_CAPABILITIES_FILE to it");
const limit = process.argv.includes('--limit') ? Number(process.argv[process.argv.indexOf('--limit') + 1]) : Infinity;

/** The card's text with `computer` written where input_schema.properties opens, or null when no such place reads back right. */
function insertInText(text, expected, computer) {
  const pretty = JSON.stringify(computer);
  // A card that already carries a one-line `computer` input (an earlier run of this program) has that line replaced.
  for (const found of text.matchAll(/"computer": \{[^\n]*\}(,?)\n/g)) {
    const candidate = `${text.slice(0, found.index)}"computer": ${pretty}${found[1]}\n${text.slice(found.index + found[0].length)}`;
    try { if (isDeepStrictEqual(JSON.parse(candidate), expected)) return candidate; } catch { /* not this line */ }
  }
  const opening =/"properties"\s*:\s*\{(\s*\})?/g;
  for (const found of text.matchAll(opening)) {
    const lineStart = text.lastIndexOf('\n', found.index) + 1;
    const indent = /^\s*/.exec(text.slice(lineStart))[0];
    const member = `"computer": ${pretty}`;
    const candidate = found[1] === undefined
      ? `${text.slice(0, found.index + found[0].length)}\n${indent}  ${member},${text.slice(found.index + found[0].length)}`
      : `${text.slice(0, found.index)}"properties": {\n${indent}  ${member}\n${indent}}${text.slice(found.index + found[0].length)}`;
    try {
      const reread = JSON.parse(candidate);
      if (isDeepStrictEqual(reread, expected)) return candidate;
    } catch { /* this opening is not the place */ }
  }
  return null;
}

let written = 0;
for (const folder of readdirSync(TOOLS, { withFileTypes: true }).filter(entry => entry.isDirectory())) {
  if (written >= limit) break;
  const file = new URL(`${folder.name}/what-this-tool-does-and-how-to-run-it.json`, TOOLS);
  if (!existsSync(file)) continue;
  let text = readFileSync(file, 'utf8');
  const card = JSON.parse(text);
  const how = [];
  // One tool at a time, so each insertion is read back against the card with exactly that one property set.
  for (const [index, row] of (card.records ?? []).entries()) {
    const payload = row.payload;
    const declared = payload?.invoke?.kind === 'computer' ? payload.invoke.capabilities ?? [] : [];
    if (!declared.length || !missingFromComputerInput(payload, list).length) continue;
    const expected = structuredClone(JSON.parse(text));
    const target = expected.records[index].payload;
    target.input_schema ??= { type: 'object', properties: {} };
    target.input_schema.properties ??= {};
    target.input_schema.properties.computer = computerInputSchema(declared, list);
    const next = insertInText(text, expected, target.input_schema.properties.computer);
    text = next ?? `${JSON.stringify(expected, null, 2)}\n`;
    how.push(`${next ? 'inserted' : 'rewritten'} ${payload.id}`);
  }
  if (!how.length) continue;
  writeFileSync(file, text);
  written += 1;
  console.log(`${folder.name}\t${how.join('; ')}`);
}
console.log(`${written} cards written`);
