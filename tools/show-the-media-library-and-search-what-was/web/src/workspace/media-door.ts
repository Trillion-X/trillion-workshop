// src/workspace/media-door.ts
//
// PURPOSE
//   Every door call the Media screen makes, in one place: a SQL read of the person's own database (tool:run-sql-in-my-database,
//   media-library-owner.json), a read of their files owner (tool:your-files: thumbnail, read_file_span), and the picture
//   embedding a search asks for. Each call takes a slot at the door, at most two at once, so the library, the pictures and
//   the playback never stack more calls on the Mac's door than the lane allows.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Nothing here names a table or a record: the SQL is the caller's, the tools and credential are DATA.
//   2. At most two calls are in flight. A slot handed to a waiting call is taken at once, never freed and retaken.
//   3. A failed call throws with the tool's own words; nothing is answered in its place.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import { runWorkshopTool } from '../../../../send-requests-to-an-engine/show/workspace/workshop-tool-api';
import { files, readJson } from '../../../../send-requests-to-an-engine/show/workspace/api';
import failureWords from '../../../../say-why-a-call-failed/show/workspace/failure-words.json' with { type: 'json' };
import owner from './media-library-owner.json' with { type: 'json' };

const SLOTS = 2;
let running = 0;
const waiting: (() => void)[] = [];

/** Run one door call when a slot is free. */
export async function atTheDoor<T>(call: () => Promise<T>): Promise<T> {
  if (running < SLOTS) running += 1;
  else await new Promise<void>(resolve => waiting.push(resolve));
  try {
    return await call();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

/** The rows of one SQL read of the person's own database, under the statement time limit (media-library-owner.json).
 *  `settings` are SET LOCAL statements run first in the same transaction (the SQL tool's `statements`, which rolls back:
 *  nothing is kept), such as how far a vector index reads; the read's own rows are answered. */
export async function sqlRows<T>(sql: string, params: unknown[], settings: readonly string[] = []): Promise<T[]> {
  if (!settings.length) {
    const ran = await atTheDoor(() => runWorkshopTool<{ rows?: T[] }>(owner.tool, { credential_name: owner.credential_name, sql, params, statement_timeout_ms: owner.statement_timeout_ms }));
    if (!Array.isArray(ran.result?.rows)) throw new Error(ran.error || '');
    return ran.result.rows;
  }
  const statements = [...settings.map(setting => ({ sql: setting })), { sql, params }];
  const ran = await atTheDoor(() => runWorkshopTool<{ rows?: { rows?: T[]; error?: string }[] }>(owner.tool, { credential_name: owner.credential_name, statements, statement_timeout_ms: owner.statement_timeout_ms }));
  const answers = ran.result?.rows ?? [];
  const refused = answers.find(answer => answer.error !== undefined);
  if (refused) throw new Error(refused.error);
  const read = answers.at(-1)?.rows;
  if (!Array.isArray(read)) throw new Error(ran.error || '');
  return read;
}

/** One operation of a tool, asked the way the page asks an AI's tool: its name and arguments under `call`, answered as the operation's own structured answer. */
export async function toolCall<T>(tool: string, name: string, args: Record<string, unknown>): Promise<T> {
  return atTheDoor(async () => {
    const ran = await readJson<{ result?: { isError?: boolean; structuredContent?: unknown; content?: { text?: string }[] } }>('/work/api/door/tools:run', {
      method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `media:${crypto.randomUUID()}` },
      body: JSON.stringify({ tool, call: { name, arguments: args } }),
    }, true);
    const result = ran.result ?? {};
    if (result.isError) throw new Error(String((result.structuredContent as { message?: string } | undefined)?.message ?? result.content?.[0]?.text ?? failureWords.refused));
    return result.structuredContent as T;
  });
}

/** One of the files owner's operations (tool:your-files), answered as its own structured answer. */
export const filesRead = <T>(name: string, args: Record<string, unknown>) => atTheDoor(() => files.read(name, args)) as Promise<T>;
