// tools/add-a-tool-to-a-project/read-data/card.ts
//
// PURPOSE
//   Reads the one folder-level fact the add tool takes from a tool's card, what-this-tool-does-and-how-to-run-it.json:
//   `prepare` (the command that makes the folder ready after it is written, run in the folder), DATA the tool's maker
//   writes. What a tool needs is not the card's: it is what its files import (read-data/project-files.ts foldersReached).
//
// NON-NEGOTIABLE INVARIANTS
//   1. The card is what-this-tool-does-and-how-to-run-it.json and nothing else. A folder with any other card name has no card.
//   2. `prepare` is a list of words (a program and its arguments), never a shell line; absent means nothing to run.
//   3. A card that names prepare in a wrong shape is refused (BadCard), never half-read.
//   4. A folder with no card (a library other tools import) has nothing to prepare.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
export const CARD_NAME = 'what-this-tool-does-and-how-to-run-it.json';
export type CardFacts = { prepare: string[] | null };

/** Refused because a card's prepare is not the shape this tool reads. */
export class BadCard extends Error {}

/** The card's facts from the folder's files (path -> bytes); no card gives nothing to prepare. */
export function cardFacts(folder: string, files: Map<string, Buffer>): CardFacts {
  const text = files.get(CARD_NAME);
  if (text === undefined) return { prepare: null };
  let card: Record<string, unknown>;
  try { card = JSON.parse(text.toString('utf8')); } catch { throw new BadCard(`${folder}: ${CARD_NAME} is not JSON.`); }
  const prepare = card.prepare ?? null;
  if (prepare !== null && (!Array.isArray(prepare) || prepare.length === 0 || !prepare.every(word => typeof word === 'string' && word.length > 0))) {
    throw new BadCard(`${folder}: prepare is not a list of words (a program and its arguments).`);
  }
  return { prepare: prepare as string[] | null };
}
