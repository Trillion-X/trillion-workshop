// tools/offer-changes-between-a-copied-tool-and-its-source/do-work/follow.ts
//
// PURPOSE
//   tool:keep-tool-copies-in-step. One landing in any copy reaches every other copy its sync rules name, with no hand copying.
//   The rules are DATA, kept where the copies are: each copy's where-each-tool-comes-from.json lines say where each of its
//   tool folders comes from (`from`, `source`, and `projection` for a copy its source publishes through its own projection).
//   `copies` names the repositories that keep tools in step, each with the checkout its landing owner lands in.
//   For a landing of `commit` in the copy whose remote is `landed.remote`:
//     1. downstream: each other copy whose record lines take a folder the commit changed from the landed copy is planned and
//        applied (sync.ts plan and apply), so each upstream change waits on its own sync/upstream branch there;
//     2. upstream: each record line of the landed copy whose folder the commit changed, and whose copy now differs from
//        its source by edits of its own, is proposed to its source (sync.ts propose: a sync/proposal branch there);
//     3. review and land: each branch made is landed on its copy's main by the copy's own landing command (`land`), as any
//        change of that copy lands: the copy's push gates (its tests, the engine's card check) judge it, and a file main
//        changed meanwhile is refused, never overwritten. A branch is never pushed to main by this tool.
//   A conflict (a file changed on both sides that does not merge) makes no branch, lands nothing, and is answered under
//   `conflicts` with each file's diff, for the caller to raise to the copy's owner. A refused landing is answered under
//   `refused` with the landing command's words.
//
//   node do-work/follow.ts STATE-FOLDER < {"landed": {"remote", "commit"}, "copies": [{"repo", "checkout"}], "land": [ARGV...]}
//     prints one JSON answer; exits 0 when it answered (a conflict is an answer), 2 when it could not run
//
// NON-NEGOTIABLE INVARIANTS
//   1. Every offer is the sync's own (sync.ts plan/apply/propose): its three-way algebra, its refusals and its branches. This
//      file adds only which copies and folders a landing reaches, and the landing of each branch it made.
//   2. A landing reaches only folders it changed: a copy is planned only for record lines whose source folder the commit
//      changed, and an edit is proposed back only for the landed copy's lines whose folder it changed. A landing that only
//      advanced a record (the sync's own landing of a change that came from the other side) changes no folder there and
//      offers nothing: the round trip ends.
//   3. A branch lands only through `land` (the copy's landing owner, e.g. land_paths.py): each file the branch commit changed is
//      landed as that commit's blob (--edit PATH='git -C CHECKOUT cat-file blob BLOB'), made from the branch's parent
//      (--base PARENT), so a main that changed the file since is refused by the landing owner, never overwritten; a removed
//      file by --remove. Nothing is exported or copied. This tool never pushes a main branch, never forces, and never writes
//      in a checkout's working tree.
//   4. The landing command is the caller's DATA (the workflow row that wakes this tool), never built from a landing's words.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RECORD_FILE, type RecordFile, type ToolRecord } from '../../add-a-tool-to-a-project/read-data/record.ts';
import { apply, plan, propose, type ApplyResult, type ProposalResult } from './sync.ts';

export type Copy = { repo: string; checkout: string; branch?: string };
export type FollowInput = { state: string; landed: { remote: string; commit: string }; copies: Copy[]; land: string[]; lane?: string };
type Offer = { repo: string; branch: string; commit: string; tools: string[]; from: 'upstream' | 'proposal' };
type Landed = Offer & { landed: string };
type Refused = { repo: string; tools: string[]; why: string; said: string; branch?: string };
export type FollowResult = {
  landed_copy: string | null;
  offers: Offer[];
  landed: Landed[];
  conflicts: Array<{ repo: string; tool: string; path: string; diff: string }>;
  refused: Refused[];
  unchanged: string[];
};

const COMMIT = /^[0-9a-f]{40}$/;
const PROJECT_EDITS = new Set(['project-only', 'deleted-project', 'renamed-project', 'both-clean']);

/** A repository named by its host and path, the way landing results name a remote (github.com/OWNER/NAME). */
export const remoteOf = (address: string): string =>
  address.trim().replace(/^[a-z]+:\/\//u, '').replace(/^[^@/]+@/u, '').replace(/^([^/:]+):/u, '$1/').replace(/\.git$/u, '').replace(/\/+$/u, '');

function git(dir: string, args: string[], input?: Buffer): Buffer {
  const done = spawnSync('git', ['-C', dir, ...args], { input, maxBuffer: 1 << 30, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (done.error) throw done.error;
  if (done.status !== 0) throw new Error(`git ${args[0]} in ${dir} refused: ${done.stderr.toString('utf8').trim()}`);
  return done.stdout;
}
const text = (dir: string, args: string[]) => git(dir, args).toString('utf8').trim();

/** The copy's record as its main holds it now (fetched into its checkout's remote-tracking ref, never its working tree). */
function recordOf(copy: Copy): RecordFile | null {
  const branch = copy.branch ?? 'main';
  git(copy.checkout, ['fetch', '-q', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  const names = text(copy.checkout, ['ls-tree', '-r', '--name-only', `refs/remotes/origin/${branch}`]).split('\n')
    .filter(path => path === RECORD_FILE || path.endsWith(`/${RECORD_FILE}`));
  if (names.length !== 1) return null;
  return JSON.parse(text(copy.checkout, ['show', `refs/remotes/origin/${branch}:${names[0]}`])) as RecordFile;
}

/** Where a record line's copy comes from now: its source repository and folder (a direct line's, or the source it was taken from). */
function sourceOf(line: ToolRecord): { repo: string; path: string } | null {
  if (line.synced === false || line.from === 'made-here') return null;
  if ('repo' in line.from) return { repo: line.from.repo, path: line.from.path };
  return line.source ?? null;
}

/** One word for the landing owner's shell, whatever it holds. */
const quote = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`;

const inside = (folder: string, paths: string[]) => paths.some(path => path === folder || path.startsWith(`${folder}/`));

/** The paths the landed commit changed against its first parent (a root commit: every path it holds). */
function changedBy(copy: Copy, commit: string): string[] {
  git(copy.checkout, ['fetch', '-q', 'origin', commit]);
  return text(copy.checkout, ['diff-tree', '--root', '-r', '-m', '--first-parent', '--no-commit-id', '--name-only', commit]).split('\n').filter(Boolean);
}

/** Lands one review branch on its copy's main through the copy's landing command. */
function landOffer(input: FollowInput, copy: Copy, offer: Offer, scratch: string): { landed: string } | { said: string } {
  const branch = copy.branch ?? 'main';
  git(copy.checkout, ['fetch', '-q', 'origin', `refs/heads/${offer.branch}`]);
  const fetched = text(copy.checkout, ['rev-parse', 'FETCH_HEAD']);
  if (fetched !== offer.commit) return { said: `${offer.branch} names ${fetched}, not the offered ${offer.commit}.` };
  const parent = text(copy.checkout, ['rev-parse', `${offer.commit}^`]);
  // Each changed file as `M\0path\0` or `D\0path\0`, and each kept file's blob in the branch commit.
  const changes = text(copy.checkout, ['diff-tree', '-r', '--no-renames', '--name-status', '-z', parent, offer.commit]).split('\0').filter(Boolean);
  const kept: string[] = [];
  const removed: string[] = [];
  for (let at = 0; at < changes.length; at += 2) (changes[at] === 'D' ? removed : kept).push(changes[at + 1]);
  const edits = kept.flatMap(path => {
    const blob = text(copy.checkout, ['rev-parse', `${offer.commit}:${path}`]);
    return ['--edit', `${path}=git -C ${quote(copy.checkout)} cat-file blob ${blob}`];
  });
  const message = join(scratch, `message-${offer.commit}.txt`);
  const said = text(copy.checkout, ['log', '-1', '--format=%B', offer.commit]);
  writeFileSync(message, `${said}\n\nOffered on ${offer.branch} (${offer.commit}) by tool:offer-changes-between-a-copied-tool-and-its-source; reviewed and landed by tool:keep-tool-copies-in-step after ${input.landed.remote} ${input.landed.commit}.\n`);
  const [command, ...args] = input.land;
  const run = spawnSync(command, [...args, '--repo', copy.checkout, '--lane', input.lane ?? 'keep-tool-copies-in-step',
    '--base', parent, '--message-file', message, ...edits, ...removed.flatMap(path => ['--remove', path]), ...kept],
  { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 50 * 60 * 1000 });
  const words = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  const landed = /\blanded ([0-9a-f]{40})\b/u.exec(words)?.[1];
  if (run.status === 0 && landed) return { landed };
  if (run.status === 0 && /\balready holds these paths\b/u.test(words)) return { landed: text(copy.checkout, ['rev-parse', `refs/remotes/origin/${branch}`]) };
  return { said: words.trim().slice(-3000) || `the landing command ended with ${run.status ?? run.signal}` };
}

export async function follow(input: FollowInput): Promise<FollowResult> {
  if (!input?.landed || typeof input.landed.remote !== 'string' || !COMMIT.test(input.landed.commit ?? '')) throw new Error('landed names the remote and the full commit that landed.');
  if (!Array.isArray(input.copies) || !input.copies.every(copy => typeof copy?.repo === 'string' && typeof copy.checkout === 'string')) throw new Error('copies names each copy repository and its checkout.');
  if (!Array.isArray(input.land) || !input.land.length || !input.land.every(word => typeof word === 'string' && word)) throw new Error('land is the landing command, one word per item.');
  const result: FollowResult = { landed_copy: null, offers: [], landed: [], conflicts: [], refused: [], unchanged: [] };
  const landedCopy = input.copies.find(copy => remoteOf(copy.repo) === remoteOf(input.landed.remote));
  if (!landedCopy) return result;
  result.landed_copy = landedCopy.repo;
  const changed = changedBy(landedCopy, input.landed.commit);
  const take = (repo: string, done: ApplyResult) => {
    for (const one of done.conflicts) result.conflicts.push({ repo, ...one });
    for (const one of done.refused) result.refused.push({ repo, tools: [one.tool], why: one.why, said: one.said });
    for (const one of done.waiting) result.offers.push({ repo, branch: one.branch, commit: one.commit, tools: one.tools, from: 'upstream' });
    result.unchanged.push(...done.unchanged.map(tool => `${remoteOf(repo)}:${tool}`));
  };
  const state = realpathSync(input.state);

  // 1. Downstream: every other copy's lines whose source folder this landing changed.
  for (const copy of input.copies) {
    if (copy === landedCopy) continue;
    const record = recordOf(copy);
    if (!record) continue;
    const only = Object.entries(record.tools).filter(([, line]) => {
      const source = sourceOf(line);
      // A published copy also moves when its source's list of published tools (how its files are projected) changed.
      return source && remoteOf(source.repo) === remoteOf(landedCopy.repo)
        && (inside(source.path, changed) || (line.projection !== undefined && changed.includes(line.projection.list)));
    }).map(([name]) => name).sort();
    if (!only.length) continue;
    const at = { state, repo: copy.repo, branch: copy.branch ?? 'main' };
    const planned = await plan({ ...at, only });
    take(copy.repo, await apply({ ...at, plan: planned }));
  }

  // 2. Upstream: the landed copy's own edits of the folders this landing changed, offered to each folder's source.
  const record = recordOf(landedCopy);
  const own = record ? Object.entries(record.tools).filter(([, line]) => sourceOf(line) && inside(line.at, changed)).map(([name]) => name).sort() : [];
  if (record && own.length) {
    const at = { state, repo: landedCopy.repo, branch: landedCopy.branch ?? 'main' };
    const planned = await plan({ ...at, only: own });
    for (const tool of own) {
      const found = planned.tools[tool];
      if (found.state === 'both-conflict') {
        // The same conflict reaches the source's own landing as a downstream plan; apply answers its diffs here once.
        take(landedCopy.repo, await apply({ ...at, plan: { ...planned, tools: { [tool]: found } } }));
        continue;
      }
      const paths = Object.entries(found.files).filter(([, verdict]) => PROJECT_EDITS.has(verdict)).map(([path]) => path).sort();
      if (!paths.length) continue;
      const source = sourceOf(record.tools[tool])!;
      const proposal: ProposalResult = await propose({ ...at, tool, project_commit: planned.project_tip!,
        source_repo: source.repo, source_branch: 'main', paths });
      if (proposal.state === 'proposed') result.offers.push({ repo: proposal.repo, branch: proposal.branch, commit: proposal.commit, tools: [tool], from: 'proposal' });
      else if (proposal.state === 'conflict') {
        for (const path of proposal.paths) result.conflicts.push({ repo: source.repo, tool, path, diff: `${landedCopy.repo} changed ${path} of ${tool}, and the source's own change of it does not merge with it.` });
      } else if (proposal.state === 'refused') result.refused.push({ repo: source.repo, tools: [tool], why: 'proposal-refused', said: proposal.said });
    }
  }

  // 3. Review and land each offer on its copy's main through the copy's landing owner.
  const scratch = mkdtempSync(join(state, 'land-'));
  try {
    for (const offer of result.offers) {
      const copy = input.copies.find(one => remoteOf(one.repo) === remoteOf(offer.repo));
      if (!copy) { result.refused.push({ repo: offer.repo, tools: offer.tools, why: 'no-landing-owner', said: `${offer.repo} is not among copies, so ${offer.branch} waits for its own review.`, branch: offer.branch }); continue; }
      const end = landOffer(input, copy, offer, scratch);
      if ('landed' in end) result.landed.push({ ...offer, landed: end.landed });
      else result.refused.push({ repo: offer.repo, tools: offer.tools, why: 'landing-refused', said: end.said, branch: offer.branch });
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return result;
}

async function main(): Promise<void> {
  const [state] = process.argv.slice(2);
  if (!state) throw new Error('Usage: node do-work/follow.ts STATE-FOLDER < input.json');
  mkdirSync(state, { recursive: true });
  const input = JSON.parse(readFileSync(0, 'utf8')) as Omit<FollowInput, 'state'>;
  process.stdout.write(`${JSON.stringify(await follow({ ...input, state }))}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { process.stdout.write(`${JSON.stringify({ error: String(error?.message ?? error) })}\n`); process.exitCode = 2; });
}
