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
const VERSION_ID = /^1f:[0-9a-f]{64}$/;
const SHARE_STEP = 'share';

const run = (program, args, timeout = 110000) => new Promise((done, fail) => {
  execFile(program, args, { encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error && !stdout) return fail(new Error(`${stderr || error.message}`.trim().split('\n').slice(-2).join(' ')));
    done(stdout);
  });
});

/** The share URL returned by Files for the completed export. */
function shareUrl(answer) {
  const share = answer?.result?.structuredContent ?? answer?.structuredContent ?? answer;
  if (typeof share?.url !== 'string') return null;
  try {
    const url = new URL(share.url);
    return url.protocol === 'https:' && /^\/share\/[^/]+\/[^/]+\/?$/.test(url.pathname) ? share.url : null;
  } catch {
    return null;
  }
}

/** What the page shows of a run: where it is, what failed, and the link. `said` is `wf runs RUN`'s JSON. */
export function exportStatus(said, share) {
  const waiting = (said.waiting ?? []).map(item => item.step).filter(Boolean);
  const failed = (said.failed ?? []).map(item => `${item.step ? `${item.step}: ` : ''}${String(item.error ?? item).slice(0, 300)}`);
  return { run: String(said.run ?? '').split('/').pop(), status: said.status ?? 'unknown', waiting, failed,
    link: said.status === 'completed' ? shareUrl(share) : null };
}

/** The exporter reads only the one share answer, and only for this player's own piece. */
export function workflowExporter({ database, piece, program = WF, call = run }) {
  const started = new Map();
  return {
    async start({ ref }) {
      if (!VERSION_ID.test(ref ?? '')) throw new Error('Export needs the exact version shown in the player.');
      const out = await call(program, ['start', EXPORT_WORKFLOW, JSON.stringify({ database, piece, ref })]);
      const found = RUN_ID.exec(out);
      if (!found) throw new Error(`The export did not start: ${out.trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
      started.set(found[1], ref);
      return { run: found[1] };
    },
    async status(runId) {
      if (!started.has(runId)) throw new Error('This player did not start that export.');
      const said = JSON.parse(await call(program, ['runs', runId]));
      if (said.workflow !== EXPORT_WORKFLOW) throw new Error('This run is not an export.');
      if (said.status !== 'completed') return exportStatus(said);
      const context = JSON.parse(await call(program, ['context', said.run, JSON.stringify({
        sections: ['input'], limit: 1, answers: [SHARE_STEP],
      })]));
      if (context.workflow !== EXPORT_WORKFLOW || context.input?.database !== database ||
          context.input?.piece !== piece || context.input?.ref !== started.get(runId)) {
        throw new Error('This export belongs to a different version.');
      }
      return exportStatus(said, context.answers?.selected?.[SHARE_STEP]?.answer);
    },
  };
}
