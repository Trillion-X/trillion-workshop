// tools/sync-files-between-my-computers/do-work/say-where-file-sync-stands.mjs (moved from old trillion
// computer/drive-sync-status.mjs; its record and rule choice moved on to tools/keep-named-things-in-step-between-places
// do-work/where-sync-stands.mjs, Dec 7 2026)
//
// PURPOSE
//   The tool seam of tool:say-where-file-sync-stands: where the person's file sync stands on one computer, by the
//   `sync_status` rules and words in sync-files.json. The record itself (states, causes, counts) is made by the generic
//   where-sync-stands, which names no file and no word; this file only gives it the files' DATA.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Every state, cause and word is DATA (sync-files.json `sync_status`); nothing here names one.
//   2. A missing feed is refused in words; a feed's missing fields are read as never observed (null), never as zero.
import { readFileSync } from 'node:fs';
import { whereSyncStands } from '../../keep-named-things-in-step-between-places/do-work/where-sync-stands.mjs';

/** The DATA blocks of sync-files.json beside this file (sync_status, peers, folder_bindings). */
export const settingsOf = () => JSON.parse(readFileSync(new URL('./sync-files.json', import.meta.url), 'utf8'));

/**
 * The tool seam (tool:say-where-file-sync-stands), run by tools/workflows/do-work/run-a-function.mjs: the record from what
 * one computer's change feed and write journal observed, by the `sync_status` rules in sync-files.json.
 */
export function sayWhereFileSyncStands(input = {}) {
  const feed = input.feed;
  if (!feed || typeof feed !== 'object') throw new Error('Give feed: { version, reached_at, failure }.');
  const clean = { version: feed.version ?? null, reached_at: Number.isFinite(feed.reached_at) ? feed.reached_at : null, failure: feed.failure ?? null };
  return whereSyncStands({ rules: settingsOf().sync_status, feed: clean, writes: input.writes ?? null });
}
