#!/usr/bin/env node
/**
 * find-runs-their-boundary-refused/do-work/find-refused.mjs
 *
 * Purpose
 *   Read an engine's own record of its tool runs (tool-runs.sqlite in the person's folder this run was granted to read)
 *   and answer each tool and path a run was refused with "Operation not permitted" or EPERM after `since_ms`, that no run
 *   of the same tool was refused at before it: what a new boundary (trillion-rust 34de12c52 on macOS, 7061f5c41 on Linux:
 *   a run writes only beneath its own folders) now refuses, never what was refused already.
 *
 * Invariants
 *   - The database is only read (node:sqlite readOnly); nothing is written anywhere.
 *   - A run's tool is the last part of its working folder (the package it runs in); a refused path is the first absolute
 *     path the refused line names, else the line itself.
 *   - What was refused before the boundary is the baseline: `known` (each {tool, path}) when the caller keeps it, else
 *     read back `baseline_days` (7) days before `since_ms` and answered as `known`, so a caller reads it once and keeps it.
 *   - Records are read by the folder's own account (the folder's name) and changed time, the engine's own index.
 *   - Each answer line is at most 400 characters; at most `most` (50) refusals are answered, oldest first.
 *
 * Usage
 *   echo '{"since_ms": 1796270000000}' | node find-refused.mjs <the person's engine folder>
 */
import { existsSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REFUSED = /Operation not permitted|EPERM/;
const DAY_MS = 86_400_000;

/** The words of one run record: its output (stderr and stdout, base64 in its report) and its own fields. */
export function wordsOf(row) {
  const report = row?.report ?? {};
  const said = ['stderr_b64', 'stdout_b64'].filter(field => typeof report[field] === 'string')
    .map(field => Buffer.from(report[field], 'base64').toString('utf8'));
  const { report: _report, ...rest } = row ?? {};
  return [...said, JSON.stringify(rest)].join('\n');
}

/** The tool a run record is of: the last part of its working folder. */
export function toolOf(row, id) {
  const cwd = String(row?.report?.cwd ?? '').replace(/\/+$/, '');
  return cwd.slice(cwd.lastIndexOf('/') + 1) || id;
}

/** The first absolute path a refused line names, quoted or bare; else the line. */
export function pathOf(line) {
  const quoted = line.match(/['"`](\/[^'"`]+)['"`]/);
  if (quoted) return quoted[1];
  const bare = line.match(/(?:^|[\s(:])(\/[^\s'":,)]+)/);
  return bare ? bare[1] : line.slice(0, 400);
}

/** Each tool and path refused in `rows` ({id, changed_ms, body}), with its runs, first and last time and one line. */
export function refusalsOf(rows) {
  const found = new Map();
  for (const { id, changed_ms: at, body } of rows) {
    let row;
    try { row = JSON.parse(typeof body === 'string' ? body : Buffer.from(body).toString('utf8')); } catch { continue; }
    const words = wordsOf(row);
    if (!REFUSED.test(words)) continue;
    const tool = toolOf(row, id);
    for (const line of words.split('\n').map(text => text.trim()).filter(text => REFUSED.test(text))) {
      const path = pathOf(line);
      const key = `${tool}\u0000${path}`;
      const seen = found.get(key) ?? { tool, path, line: line.slice(0, 400), runs: new Set(), first_ms: at, last_ms: at };
      seen.runs.add(id);
      seen.first_ms = Math.min(seen.first_ms, at);
      seen.last_ms = Math.max(seen.last_ms, at);
      found.set(key, seen);
    }
  }
  return [...found.values()].map(seen => ({ ...seen, runs: seen.runs.size }));
}

const keyOf = seen => `${seen.tool}\u0000${seen.path}`;

/** What `read(fromMs, toMs)` gives from `sinceMs` on that the baseline before it (`known`, else read) does not hold. */
export function newRefusals(read, { since_ms: sinceMs, known, baseline_days: days = 7, most = 50 }) {
  const baseline = Array.isArray(known) ? known.map(({ tool, path }) => ({ tool: String(tool), path: String(path) }))
    : refusalsOf(read(sinceMs - days * DAY_MS, sinceMs)).map(({ tool, path }) => ({ tool, path }));
  const before = new Set(baseline.map(keyOf));
  const after = refusalsOf(read(sinceMs, Number.MAX_SAFE_INTEGER)).filter(seen => !before.has(keyOf(seen)))
    .sort((a, b) => a.first_ms - b.first_ms);
  return { refused: after.slice(0, most), more: Math.max(0, after.length - most), ...(Array.isArray(known) ? {} : { known: baseline }) };
}

/** The run records of the engine whose person folder is `folder`, changed in [from, to). */
export function recordsIn(folder) {
  const file = join(folder, 'tool-runs.sqlite');
  if (!existsSync(file)) throw new Error(`no tool-runs.sqlite in ${folder}: give the person's engine folder`);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  const query = db.prepare("select id, changed_ms, body from records where account = ? and resource = '@tools' and changed_ms >= ? and changed_ms < ? and deleted = 0");
  const account = basename(folder.replace(/\/+$/, ''));
  return (fromMs, toMs) => query.all(account, fromMs, toMs);
}

async function main() {
  const [folder] = process.argv.slice(2);
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  const input = JSON.parse(text || '{}');
  if (!Number.isSafeInteger(input.since_ms) || input.since_ms <= 0) throw new Error('give since_ms: the time, in ms, the boundary was installed');
  const answer = newRefusals(recordsIn(folder), input);
  const said = answer.refused.length === 0 ? `No run was refused at a new tool and path since ${new Date(input.since_ms).toISOString()}.`
    : `${answer.refused.length + answer.more} new tool and path refusals since ${new Date(input.since_ms).toISOString()}.`;
  process.stdout.write(`${JSON.stringify({ said, since_ms: input.since_ms, ...answer })}\n`);
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  main().catch(error => { process.stderr.write(`${JSON.stringify({ error: String(error.message ?? error) })}\n`); process.exit(2); });
}
