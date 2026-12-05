// The process entry for tool:write-offer-rows. The offer owner validates and makes every statement; the existing SQL
// owner runs those statements with the connection handed on descriptor 3, including its transaction and page-word gates.
// The request cannot choose a SQL program, supply a connection, or supply the task's write cause.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { writeOfferRows } from './write-offer-rows.mjs';
import { runSql, sayWithout } from '../../run-sql-in-my-database/do-work/run-sql.mjs';

/** The original writer with the SQL owner's transport. A test may supply the same reader and runner seams. */
export async function writeOfferRowsInDatabase(input, {
  readConnection = () => readFileSync(3, 'utf8').trim(),
  run = runSql,
  cause,
} = {}) {
  let connection;
  const started = performance.now();
  try {
    return await writeOfferRows(input, async request => {
      // Validation in writeOfferRows runs before its first read. An invalid request never reads an unmounted descriptor.
      connection ??= readConnection();
      try {
        // PostgreSQL's timeout is whole milliseconds; round elapsed time up so the remaining budget never grows.
        const result = await run({ connection, input: request, cause, usedMs: Math.ceil(performance.now() - started) });
        // The original writer's reader contract names transaction answers `statements`; the SQL owner returns them as rows.
        return { result: Array.isArray(request.statements) ? { statements: result.rows } : result };
      } catch (error) {
        return { error: sayWithout(error, connection) };
      }
    });
  } catch (error) {
    throw new Error(sayWithout(error, connection));
  }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  Promise.resolve()
    .then(() => JSON.parse(readFileSync(0, 'utf8') || '{}'))
    .then(({ input, cause }) => writeOfferRowsInDatabase(input, { cause }))
    .then(result => console.log(JSON.stringify({ result })))
    .catch(error => {
      console.log(JSON.stringify({ error: error.message }));
      process.exitCode = 1;
    });
}
