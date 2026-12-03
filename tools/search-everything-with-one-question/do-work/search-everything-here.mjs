// tools/search-everything-with-one-question/do-work/search-everything-here.mjs
//
// The one search run directly on a computer that has this code (no engine call for the run itself): the same
// searchEverything, with a host whose `run` is `{cli} run-a-tool` (meaning/read-data/host-on-this-computer.mjs), so
// the kept-vectors lane reaches each owner database through tool:run-sql-in-my-database at the computer each
// kept_vectors_in entry names. Input and answer are searchEverything's.
//   node search-everything-here.mjs < '{"cli": "<installed command>", "question": "...", "kept_vectors_in": [{"database": "...", "computer": "..."}]}'
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { searchEverything } from './search-everything.mjs';
import { hostOnThisComputer } from '../meaning/read-data/host-on-this-computer.mjs';

export const searchEverythingHere = (input, host) => searchEverything(input, typeof host?.run === 'function' ? host : hostOnThisComputer({ cli: input.cli }));

// Run as a program: compared by real path, so a run through a linked folder (the Workshop place is a link) is this file too.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const began = Date.now();
  const answer = await searchEverythingHere(JSON.parse(readFileSync(0, 'utf8')));
  process.stdout.write(`${JSON.stringify({ ...answer, seconds: (Date.now() - began) / 1000 })}\n`);
}
