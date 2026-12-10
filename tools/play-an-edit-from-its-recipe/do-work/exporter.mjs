/**
 * file: tools/play-an-edit-from-its-recipe/do-work/exporter.mjs
 *
 * PURPOSE: What the player's Export button does. The player renders nothing at full size: Export starts the workflow that accepts a
 * version and renders its final once (workflow:accept-a-version-and-render-its-final, input {database, piece, ref}) and reads the
 * run back for the page: its status, the step it waits at, what failed, and the share link when the run has made one.
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. The run is started and read through `wf`, the workflow host; no render, keep or share is done here.
 * 2. The start input is the page's piece and ref and the player's database, nothing the page can add to.
 */
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const EXPORT_WORKFLOW = 'workflow:accept-a-version-and-render-its-final';
const WF = process.env.WF_PROGRAM ?? join(homedir(), '.trillion', 'otfh', 'bin', 'wf');
const RUN_ID = /runs\/([0-9]+-[0-9]+-[A-Za-z0-9_.-]+)\s*$/m;
const LINK = /https?:\/\/[^\s"\\]+/;

const run = (program, args, timeout = 110000) => new Promise((done, fail) => {
  execFile(program, args, { encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error && !stdout) return fail(new Error(`${stderr || error.message}`.trim().split('\n').slice(-2).join(' ')));
    done(stdout);
  });
});

/** The share link a run made, when its answers hold one (a share_file answer names its link). */
export function linkOf(text) {
  return /share/i.test(text) ? (LINK.exec(text.slice(text.search(/share/i)))?.[0] ?? null) : null;
}

/** What the page shows of a run: where it is, what failed, and the link. `said` is `wf runs RUN`'s JSON. */
export function exportStatus(said) {
  const waiting = (said.waiting ?? []).map(item => item.step).filter(Boolean);
  const failed = (said.failed ?? []).map(item => `${item.step ? `${item.step}: ` : ''}${String(item.error ?? item).slice(0, 300)}`);
  return { run: String(said.run ?? '').split('/').pop(), status: said.status ?? 'unknown', waiting, failed, link: linkOf(JSON.stringify(said.answered ?? said.tool_receipts ?? '')) };
}

/** The exporter a player uses unless a test hands in its own: {start({database, piece, ref}) -> {run}, status(run) -> {status, waiting, failed, link}}. */
export function workflowExporter(program = WF) {
  return {
    async start({ database, piece, ref }) {
      const out = await run(program, ['start', EXPORT_WORKFLOW, JSON.stringify({ database, piece, ref })]);
      const found = RUN_ID.exec(out);
      if (!found) throw new Error(`The export did not start: ${out.trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
      return { run: found[1] };
    },
    async status(runId) {
      return exportStatus(JSON.parse(await run(program, ['runs', runId])));
    },
  };
}
