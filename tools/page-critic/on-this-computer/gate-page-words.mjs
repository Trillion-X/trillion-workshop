// tools/page-critic/on-this-computer/gate-page-words.mjs
//
// Purpose
//   The page-words gate (do-work/gate-page-words.mjs) as a program on the person's computer, its SQL read and written
//   by this computer's SQL reader (local_reader in run-sql-in-my-database's settings file, read by its sql-reader.mjs). One request on stdin:
//     { store, site, table, key, values }   keep the words: judged by the site's grade_rule rows, written only when none fails
//     { store, site, values }               judge the words only (a words file before release, live rows before a rewrite)
//     { rubrics, values }                   judge with rules the caller already read (the SQL door's commit, which holds
//                                           its own connections): no SQL is asked, so no reader is needed
//   prints one JSON line, the gate's answer; exits 0 when the words are kept (or would be), 2 when they are refused.
//
// Non-negotiable invariants
//   1. No reader, no words: without a local_reader in this computer's run-sql settings the program stops before judging, since it cannot read the rules.
//   2. The program adds no rule, skip or flag of its own; the gate's answer is printed as it is.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { askTheReader, sqlReader } from '../../run-sql-in-my-database/do-work/sql-reader.mjs';
import { gatePageWords, keepPageWords, siteRules } from '../do-work/gate-page-words.mjs';

export function readerAsk(reader) {
  return async request => {
    const answer = await askTheReader(reader, request);
    if (answer.exit_code !== 0) throw new Error(typeof answer.error === 'string' ? answer.error : JSON.stringify(answer.error));
    return answer.result;
  };
}

export async function gateRequest(request, ask) {
  if (Array.isArray(request.rubrics)) return { ...gatePageWords({ rubrics: request.rubrics, values: request.values }), wrote: null };
  if (request.table) return keepPageWords(request, ask);
  const owner = await siteRules(request, ask);
  return { ...gatePageWords({ rubrics: owner.rubrics, values: request.values }), site: request.site, wrote: null };
}

const started = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (started) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const reader = Array.isArray(request.rubrics) ? null : sqlReader();
  if (!reader && !Array.isArray(request.rubrics)) throw new Error('This computer names no SQL reader (local_reader in run-sql-in-my-database\'s settings file, kept with sql_here.py --keep-settings): the site\'s rules cannot be read, so no words are judged or kept');
  const answer = await gateRequest(request, reader ? readerAsk(reader) : null);
  process.stdout.write(`${JSON.stringify(answer)}\n`);
  process.exitCode = answer.kept ? 0 : 2;
}
