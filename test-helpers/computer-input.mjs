// test-helpers/computer-input.mjs
//
// Purpose: the `computer` input of a tool whose card is of invoke kind `computer`, written once from the two facts that
// decide it: the capabilities the card declares (invoke.capabilities) and what the engine's own list says each one takes
// (crates/computer-sandbox-sbpl/computer-capabilities.json: its `grants` words and its `parameters`). The engine grants a
// computer tool only when the person's own run names every capability the card declares under input.computer.<capability>
// ("the person's own run naming a target is the grant", that file's _what), so a card whose input_schema does not say so
// leaves every caller guessing. Dec 9 2026, 9:26 PM CST: the ethos session named only drive-the-screen for
// tool:click-on-this-macs-screen, which declares four, and was refused "a tool that reaches this computer runs only for its
// owner" with no way to learn why; 125 of the 137 computer cards that declare a capability did not say it.
//
//   findCapabilityList()                      the engine's list: ENGINE_CAPABILITIES_FILE, else the first checkout under
//                                             this Mac's dev folder that holds it, else null (a clone of this repository alone)
//   computerInputSchema(capabilities, list)  the input_schema.properties.computer a card with those capabilities carries
//   missingFromComputerInput(card, list)     what a card's computer input leaves out (one line each; none: it is complete)
//
// Non-Negotiable Invariants:
//   1. The words and parameters come from the engine's list, never from a copy kept here.
//   2. A capability the list does not hold is named as a refusal, never skipped.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const LISTED = 'crates/computer-sandbox-sbpl/computer-capabilities.json';
const PARAMETER_WORDS = {
  folder: 'An existing folder, by its full path',
  app: "An app's bundle identifier",
  program: "An executable file's full path",
};

export function findCapabilityList() {
  const dev = join(homedir(), 'dev');
  const beside = existsSync(dev) ? readdirSync(dev).map(folder => join(dev, folder, LISTED)) : [];
  const found = [process.env.ENGINE_CAPABILITIES_FILE, ...beside].find(path => path && existsSync(path));
  return found ? JSON.parse(readFileSync(found, 'utf8')) : null;
}

const capabilityOf = (list, id) => list.capabilities.find(row => row.id === id);

export function computerInputSchema(capabilities, list) {
  const properties = {};
  for (const id of capabilities) {
    const row = capabilityOf(list, id);
    if (!row) throw new Error(`No computer offers ${id}`);
    const parameters = Object.entries(row.parameters ?? {});
    properties[id] = {
      type: 'object',
      description: row.grants,
      required: parameters.map(([name]) => name),
      properties: Object.fromEntries(parameters.map(([name, kind]) => [name, { type: 'string', description: PARAMETER_WORDS[kind] ?? PARAMETER_WORDS[name] ?? `The ${name} the person chooses` }])),
    };
  }
  return {
    type: 'object',
    description: 'The capabilities this tool needs, each named with what the person grants it. The engine runs this tool only for the person\'s own run, and only when every capability is named here.',
    required: [...capabilities],
    properties,
  };
}

export function missingFromComputerInput(card, list) {
  const declared = card.invoke?.capabilities ?? [];
  const computer = card.input_schema?.properties?.computer;
  const missing = [];
  if (!computer) return declared.length ? [`${card.id} declares ${declared.join(', ')} and its input_schema has no \`computer\` property`] : [];
  // A card whose invoke says capabilities_named_by_input lets its run name only the capabilities it uses (the declared list is
  // the ceiling, tools/audio-transcription's transcribe-file): each needs a property, and only those it requires are required.
  const chosenByInput = card.invoke?.capabilities_named_by_input === true;
  for (const id of declared) {
    if (!computer.properties?.[id] || (!chosenByInput && !(computer.required ?? []).includes(id))) {
      missing.push(`${card.id}: input_schema.properties.computer does not require ${id}`);
      continue;
    }
    if (!(computer.required ?? []).includes(id)) continue;
    for (const name of Object.keys(capabilityOf(list, id)?.parameters ?? {})) {
      if (!(computer.properties[id].required ?? []).includes(name) || !computer.properties[id].properties?.[name]) {
        missing.push(`${card.id}: computer.${id} does not require its ${name}`);
      }
    }
  }
  return missing;
}
