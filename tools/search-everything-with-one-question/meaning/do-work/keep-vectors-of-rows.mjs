// tools/search-everything-with-one-question/meaning/do-work/keep-vectors-of-rows.mjs
//
// Make and keep the vectors of an owner database's kept-vectors indexes (meaning/read-data/kept-vectors.mjs
// refreshKeptVectors): only rows with no vector from their current words are embedded. Run where the text model runs:
//   node keep-vectors-of-rows.mjs < '{"cli": "<installed command>", "database": "<owner db>", "computer": "<pin of the computer holding its key>", "index_ids"?: [...]}'
// or as a function: refreshKeptVectors(input, { host, settings }).
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import settings from '../../read-data/settings.json' with { type: 'json' };
import { refreshKeptVectors } from '../read-data/kept-vectors.mjs';
import { hostOnThisComputer } from '../read-data/host-on-this-computer.mjs';

export const keepVectorsOfRows = (input, host) => refreshKeptVectors(input, { host: typeof host?.run === 'function' ? host : hostOnThisComputer({ cli: input.cli }), settings });

// Run as a program: compared by real path, so a run through a linked folder (the Workshop place is a link) is this file too.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  process.stdout.write(`${JSON.stringify(await keepVectorsOfRows(JSON.parse(readFileSync(0, 'utf8'))))}\n`);
}
