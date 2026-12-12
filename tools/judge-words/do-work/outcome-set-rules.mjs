// A pursuit's kept outcome words, as judge-words rows (grade_rule:a-pursuits-outcome-words-are-its-own-orthogonal-set).
//
// The owner keeps, per pursuit, one row of the outcomes its work gets the buyer: `words` (the whole set) and `synonyms_refused`
// ({kept word: [words that must not stand for it]}). Copy that names those outcomes names the whole set with the kept words and never
// puts a second word for one outcome beside it. This module turns that row into two rows the judge reads, so the set lives in the row and no
// pursuit's words are in code:
//
//   outcome-set-whole        a line that names an outcome (a kept word or a refused one) and lacks a kept word of the set
//   outcome-set-one-word     a line that names a kept word together with a word refused for an outcome (two words for one outcome)
//
// Used as: judge({ rules: outcomeSetRules(row), items: [{ text, kind: 'line', path: [...] }] }). A line that names no outcome is not selected.
// Run directly, it reads the row's JSON on standard input and prints the rules as JSON.
import { pathToFileURL } from 'node:url';

const escaped = word => word.trim().split(/\s+/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
const alternation = words => `(?:${[...words].sort((a, b) => b.length - a.length).map(escaped).join('|')})`;
const named = word => `(?<![\\w-])${escaped(word)}(?![\\w-])`;

/** The row's kept words and refused words, refusing a row that holds no set or a refused word that stands for no kept word. */
export function readOutcomeRow(row) {
  const kept = row?.words;
  if (!Array.isArray(kept) || kept.length < 2 || kept.some(word => typeof word !== 'string' || !word.trim())) {
    throw new Error('An outcome row needs words: the pursuit\'s whole set, at least two words.');
  }
  const refusedBy = row.synonyms_refused ?? {};
  if (typeof refusedBy !== 'object' || Array.isArray(refusedBy)) throw new Error('synonyms_refused is {kept word: [refused words]}.');
  const refused = [];
  for (const [word, others] of Object.entries(refusedBy)) {
    if (!kept.includes(word)) throw new Error(`synonyms_refused names ${word}, which is not one of the kept words (${kept.join(', ')}).`);
    if (!Array.isArray(others) || others.some(other => typeof other !== 'string' || !other.trim())) throw new Error(`synonyms_refused.${word} is a list of words.`);
    refused.push(...others);
  }
  return { kept, refused };
}

export function outcomeSetRules(row) {
  const { kept, refused } = readOutcomeRow(row);
  const any = alternation([...kept, ...refused]);
  const ofSet = kept.map(word => `(?=.*${named(word)})`).join('');
  const rules = [{
    id: 'outcome-set-whole',
    says: `A line that names what the work gets the buyer names the whole set, ${kept.join(', ')}, with those words.`,
    suggest: `Name ${kept.join(', ')} together.`,
    pattern: `^(?=.*(?<![\\w-])${any}(?![\\w-]))(?!${ofSet}).*$`,
    flags: 'is',
  }];
  if (refused.length) {
    rules.push({
      id: 'outcome-set-one-word',
      says: `One outcome has one word: a kept word is never stacked with ${refused.join(', ')}.`,
      suggest: 'Keep the kept word and drop the other.',
      pattern: `^(?=.*(?<![\\w-])${alternation(kept)}(?![\\w-]))(?=.*(?<![\\w-])${alternation(refused)}(?![\\w-])).*$`,
      flags: 'is',
    });
  }
  return rules;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  process.stdout.write(`${JSON.stringify(outcomeSetRules(JSON.parse(input)))}\n`);
}
