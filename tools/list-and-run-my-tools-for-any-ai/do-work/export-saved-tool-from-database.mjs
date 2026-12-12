// tools/list-and-run-my-tools-for-any-ai/do-work/export-saved-tool-from-database.mjs
//
// Exports one saved tool read from the database the request names (`database`) into a tools folder, as export-saved-tool.mjs
// exports one from a snapshot. It is its own command so that a run of export-saved-tool.mjs reaches no database driver: only
// this command calls publish-tool-in-database.mjs and the pg it loads.
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { exportSavedTool } from './export-saved-tool.mjs';
import { runInDatabase } from './publish-tool-in-database.mjs';

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  try {
    const requirePostgres = createRequire(new URL('../../run-sql-in-my-database/package.json', import.meta.url));
    console.log(JSON.stringify(await runInDatabase(exportSavedTool, () => ({ default: requirePostgres('pg') }))));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
}
