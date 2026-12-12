// tools/records-door/do-work/run-an-export.mjs
//
// The one command a Workshop row runs when its tool is a function: it imports the module the row names, calls the
// export the row names with the run's input, and prints { result } (or { error }) as its last line.
//
//   node /opt/records-door/do-work/run-an-export.mjs /opt/<folder>/read-data/<file>.mjs <export>  < input.json
//
// What it does is in export-runner.mjs. This command reaches no database driver: a row that writes its keep list into a
// database runs run-an-export-into-a-table.mjs instead.
import { runAnExport } from './export-runner.mjs';

await runAnExport(process.argv.slice(2));
