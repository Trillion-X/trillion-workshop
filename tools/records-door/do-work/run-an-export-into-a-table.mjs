// tools/records-door/do-work/run-an-export-into-a-table.mjs
//
// The command a Workshop row runs when its tool is a function that writes its keep list into a database table:
//
//   node /opt/records-door/do-work/run-an-export-into-a-table.mjs /opt/<folder>/read-data/<file>.mjs <export> --keep-into TABLE --keep-fd N  < input.json
//
// It is run-an-export.mjs with the one writer of a keep list (write-kept-rows-into-a-database.mjs) handed in. A row that runs it packs
// pg and the run-sql proxy beside it, because its code calls that writer; a row that runs run-an-export.mjs does not.
import { runAnExport } from './export-runner.mjs';
import { writeKeptRows } from './write-kept-rows-into-a-database.mjs';

await runAnExport(process.argv.slice(2), { writeKeptRows });
