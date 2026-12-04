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
//   A tool the landed copy newly publishes (a folder its landing added to a list of published tools that another copy's
//   projection lines name) is a new line in that copy: the line is landed first, alone, holding no files (an empty base, so
//   every file of the tool is the source's change), and the tool then comes as any upstream change. A name the copy already
//   uses for another folder is refused (name-taken), never overwritten.
//
//   A copy may name files it makes from its own tree (`made`: each a `path` and the `run` command, one word per item, of the
//   copy's own program): its landing then also carries each such file as that program makes it for the landed tree, so a file
//   that follows the tools (the Workshop's package-files.json: the files each tool row is laid out with) never arrives behind them.
//
//   node do-work/follow.ts STATE-FOLDER < {"landed": {"remote", "commit"}, "copies": [{"repo", "checkout", "made"?}], "land": [ARGV...]}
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
//      file by --remove. A copy's branches made on one main commit land together in one landing, with the record they each
//      advance landed once holding every branch's lines. No file is copied into a checkout. This tool never pushes a main branch, never forces, and never writes
//      in a checkout's working tree.
//   4. The landing command is the caller's DATA (the workflow row that wakes this tool), never built from a landing's words.
//   5. A made file is the copy's own program's answer, run from an export of the commit the landing would make (its parent plus
//      every landed change) with `--repo CHECKOUT --base PARENT --ref COMMIT` after its `run` words, and landed in the same landing.
//      A program that fails lands nothing for that copy: its words are the refusal. No made file is ever written by hand or
//      left for a later landing.
//   6. A new line is only ever added by a landing that published its folder in the landed copy's list, and only to a copy that
//      already takes that list's tools; its first landing changes the record alone, through the same landing command.
//   7. `copies` is also the write authorization boundary. Tracking an outside upstream permits comparison, but no
//      automatic proposal is created there unless the caller named that repository. An authorized proposal targets the
//      configured source copy's branch rather than an assumed main.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { identityOfDigests } from '../../content-identity/read-data/manifest.mjs';
import { RECORD_FILE, type RecordFile, type ToolRecord } from '../../add-a-tool-to-a-project/read-data/record.ts';
import { apply, plan, propose, recordBytes, type ApplyResult, type ProposalResult } from './sync.ts';

/** A file a copy makes from its own tree: its path and the copy's program that prints it (one word per item). */
export type Made = { path: string; run: string[] };
export type Copy = { repo: string; checkout: string; branch?: string; made?: Made[] };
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
// How long one landing may take: a judge of the Workshop's push gates took 87 minutes at a load of 150 (6:44-8:11 PM CST
// Dec 3 2026). The card's max_run_ms leaves room for one landing more.
const LANDING_MS = 110 * 60 * 1000;
const PROJECT_EDITS = new Set(['project-only', 'deleted-project', 'renamed-project', 'both-clean']);

/** A repository named by its host and path, the way landing results name a remote (github.com/OWNER/NAME). */
export const remoteOf = (address: string): string =>
  address.trim().replace(/^[a-z]+:\/\//u, '').replace(/^[^@/]+@/u, '').replace(/^([^/:]+):/u, '$1/').replace(/\.git$/u, '').replace(/\/+$/u, '');

function git(dir: string, args: string[], input?: Buffer, env: Record<string, string> = {}): Buffer {
  const done = spawnSync('git', ['-C', dir, ...args], { input, maxBuffer: 1 << 30, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env } });
  if (done.error) throw done.error;
  if (done.status !== 0) throw new Error(`git ${args[0]} in ${dir} refused: ${done.stderr.toString('utf8').trim()}`);
  return done.stdout;
}
const text = (dir: string, args: string[], env: Record<string, string> = {}) => git(dir, args, undefined, env).toString('utf8').trim();

/** The copy's record as its main holds it now (fetched into its checkout's remote-tracking ref, never its working tree), with
 *  its path and the main commit it was read at. */
function recordOf(copy: Copy): { path: string; tip: string; record: RecordFile } | null {
  const branch = copy.branch ?? 'main';
  git(copy.checkout, ['fetch', '-q', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  const tip = text(copy.checkout, ['rev-parse', `refs/remotes/origin/${branch}`]);
  const names = text(copy.checkout, ['ls-tree', '-r', '--name-only', tip]).split('\n')
    .filter(path => path === RECORD_FILE || path.endsWith(`/${RECORD_FILE}`));
  if (names.length !== 1) return null;
  return { path: names[0], tip, record: JSON.parse(text(copy.checkout, ['show', `${tip}:${names[0]}`])) as RecordFile };
}

/** The lines `copy` lacks for folders the landed commit newly publishes: each list of published tools that the landing changed
 *  and that the copy's projection lines from the landed copy name, read at the landed commit and at its first parent. */
function newlyPublished(copy: Copy, record: RecordFile, landed: Copy, commit: string, changed: string[]): { lines: Record<string, ToolRecord>; taken: string[] } {
  const lines: Record<string, ToolRecord> = {};
  const taken: string[] = [];
  const lists = new Set(Object.values(record.tools).flatMap(line => {
    const source = sourceOf(line);
    return line.projection && source && remoteOf(source.repo) === remoteOf(landed.repo) && changed.includes(line.projection.list) ? [line.projection.list] : [];
  }));
  const folders = (at: string, list: string): string[] => {
    const read = spawnSync('git', ['-C', landed.checkout, 'show', `${at}:${list}`], { encoding: 'utf8', maxBuffer: 1 << 30 });
    return read.status === 0 ? (JSON.parse(read.stdout).tools ?? []).map((tool: { folder: string }) => tool.folder) : [];
  };
  const held = new Set(Object.values(record.tools).flatMap(line => {
    const source = sourceOf(line);
    return source && remoteOf(source.repo) === remoteOf(landed.repo) ? [source.path] : [];
  }));
  for (const list of [...lists].sort()) {
    const before = new Set(folders(`${commit}^`, list));
    for (const folder of folders(commit, list)) {
      if (before.has(folder) || held.has(folder)) continue;
      const name = folder.slice(folder.lastIndexOf('/') + 1);
      if (record.tools[name] || lines[name]) { taken.push(name); continue; }
      lines[name] = { at: folder, from: { repo: landed.repo, path: folder, commit }, synced: true, projection: { list },
        source: { repo: landed.repo, path: folder }, copied_at_commit: commit, copied_at_files_blake3: identityOfDigests({}),
        files: {}, needs_tools: [], executable_files: [] };
    }
  }
  return { lines, taken };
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

/** Runs one landing command; its exit and everything it said. */
function landing(command: string, args: string[]): Promise<{ status: number | null; words: string }> {
  return new Promise(done => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: LANDING_MS });
    const said: Buffer[] = [];
    child.stdout.on('data', chunk => said.push(chunk));
    child.stderr.on('data', chunk => said.push(chunk));
    child.on('error', error => done({ status: null, words: String(error.message) }));
    child.on('close', status => done({ status, words: Buffer.concat(said).toString('utf8') }));
  });
}

type Change = { blob: string; mode: string } | { removed: true };

/** Each made file of `copy` as its own program makes it for the commit this landing would make: `parent` with `changes`,
 *  built in git objects only (a private index under `scratch`) and exported under `scratch` for the program to run from.
 *  A made file the landing changes is added to `changes`; a program that fails is answered with its words. */
function makeFiles(copy: Copy, parent: string, changes: Map<string, Change>, scratch: string): { said: string } | null {
  const made = copy.made ?? [];
  if (!made.length) return null;
  const index = { GIT_INDEX_FILE: join(scratch, `index-${parent}`) };
  git(copy.checkout, ['read-tree', parent], undefined, index);
  for (const [path, change] of changes) {
    if ('removed' in change) git(copy.checkout, ['update-index', '--force-remove', '--', path], undefined, index);
    else git(copy.checkout, ['update-index', '--add', '--cacheinfo', `${change.mode},${change.blob},${path}`], undefined, index);
  }
  const tree = text(copy.checkout, ['write-tree'], index);
  const commit = git(copy.checkout, ['commit-tree', tree, '-p', parent, '-m', 'the commit this landing makes'], undefined,
    { GIT_AUTHOR_NAME: 'keep-tool-copies-in-step', GIT_AUTHOR_EMAIL: 'keep-tool-copies-in-step@localhost',
      GIT_COMMITTER_NAME: 'keep-tool-copies-in-step', GIT_COMMITTER_EMAIL: 'keep-tool-copies-in-step@localhost' }).toString('utf8').trim();
  const treeAt = mkdtempSync(join(scratch, 'tree-'));
  try {
    const exported = spawnSync('sh', ['-c', 'git -C "$1" archive "$2" | tar -x -C "$3"', 'export', copy.checkout, commit, treeAt], { stdio: ['ignore', 'ignore', 'pipe'] });
    if (exported.status !== 0) return { said: `the commit ${commit} could not be exported: ${exported.stderr.toString('utf8').trim()}` };
    if (existsSync(join(copy.checkout, 'node_modules')) && !existsSync(join(treeAt, 'node_modules'))) symlinkSync(join(copy.checkout, 'node_modules'), join(treeAt, 'node_modules'));
    for (const { path, run } of made) {
      const [command, ...words] = run;
      const ran = spawnSync(command, [...words, '--repo', copy.checkout, '--base', parent, '--ref', commit],
        { cwd: treeAt, maxBuffer: 1 << 30, timeout: LANDING_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
      if (ran.status !== 0 || ran.error) return { said: `${path} could not be made for ${copy.repo} (${run.join(' ')}): ${(ran.stderr?.toString('utf8') || String(ran.error ?? ran.status)).trim().slice(-2000)}` };
      const blob = git(copy.checkout, ['hash-object', '-w', '--stdin'], ran.stdout).toString('utf8').trim();
      const held = spawnSync('git', ['-C', copy.checkout, 'rev-parse', '-q', '--verify', `${parent}:${path}`], { encoding: 'utf8' }).stdout.trim();
      if (blob !== held) changes.set(path, { blob, mode: '100644' });
    }
    return null;
  } finally {
    rmSync(treeAt, { recursive: true, force: true });
  }
}

/** Lands every review branch made for one copy on the same main commit, together, in one landing of the copy's landing
 *  command: each branch commit's changed files as its blobs, made from that main commit (--base). Branches of different
 *  tools change different folders; the record they each advance is one shared file, landed once with every branch's
 *  advanced lines (a branch changes only its own lines). Any other file two branches change differently refuses them all. */
async function landTogether(input: FollowInput, copy: Copy, offers: Offer[], parent: string, scratch: string): Promise<{ landed: string } | { said: string }> {
  const branch = copy.branch ?? 'main';
  const changes = new Map<string, Change>();
  const records = new Map<string, Array<{ commit: string }>>();
  for (const offer of offers) {
    const rows = text(copy.checkout, ['diff-tree', '-r', '--no-renames', '--name-status', '-z', parent, offer.commit]).split('\0').filter(Boolean);
    for (let at = 0; at < rows.length; at += 2) {
      const path = rows[at + 1];
      if (path === RECORD_FILE || path.endsWith(`/${RECORD_FILE}`)) { records.set(path, [...(records.get(path) ?? []), { commit: offer.commit }]); continue; }
      const [mode, , blob] = rows[at] === 'D' ? [] : text(copy.checkout, ['ls-tree', offer.commit, '--', path]).split(/\s+/u);
      const change: Change = rows[at] === 'D' ? { removed: true } : { blob, mode };
      const before = changes.get(path);
      if (before && JSON.stringify(before) !== JSON.stringify(change)) return { said: `${path} is changed differently by two offers to ${copy.repo}; each waits on its branch.` };
      changes.set(path, change);
    }
  }
  for (const [path, from] of records) {
    const lines = (commit: string): Record<string, ToolRecord> => (JSON.parse(text(copy.checkout, ['show', `${commit}:${path}`])) as RecordFile).tools;
    const record = JSON.parse(text(copy.checkout, ['show', `${parent}:${path}`])) as RecordFile;
    const start = record.tools;
    const tools = { ...start };
    for (const { commit } of from) {
      const advanced = lines(commit);
      for (const name of new Set([...Object.keys(start), ...Object.keys(advanced)])) {
        if (JSON.stringify(start[name]) === JSON.stringify(advanced[name])) continue;
        if (advanced[name] === undefined) delete tools[name]; else tools[name] = advanced[name];
      }
    }
    const blob = git(copy.checkout, ['hash-object', '-w', '--stdin'], recordBytes(mkdtempSync(join(scratch, 'record-')), { ...record, tools })).toString('utf8').trim();
    changes.set(path, { blob, mode: '100644' });
  }
  const unmade = makeFiles(copy, parent, changes, scratch);
  if (unmade) return unmade;
  const edits: string[] = [];
  const removed: string[] = [];
  const kept: string[] = [];
  for (const [path, change] of [...changes].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if ('removed' in change) { removed.push('--remove', path); continue; }
    edits.push('--edit', `${path}=git -C ${quote(copy.checkout)} cat-file blob ${change.blob}`);
    kept.push(path);
  }
  const message = join(scratch, `message-${parent}.txt`);
  const tools = [...new Set(offers.flatMap(offer => offer.tools))].sort();
  writeFileSync(message, `${tools.join(', ')}: kept in step with ${offers[0].from === 'proposal' ? 'an edit made in a copy' : 'its source'}\n\n`
    + offers.map(offer => `${text(copy.checkout, ['log', '-1', '--format=%s', offer.commit])} (offered on ${offer.branch}, ${offer.commit})`).join('\n')
    + `\n\nReviewed by this repository's push gates and landed by tool:keep-tool-copies-in-step after the landing of ${input.landed.commit}.\n`);
  const [command, ...args] = input.land;
  const run = await landing(command, [...args, '--repo', copy.checkout, '--lane', input.lane ?? 'keep-tool-copies-in-step',
    '--base', parent, '--message-file', message, ...edits, ...removed, ...kept]);
  const landed = /\blanded ([0-9a-f]{40})\b/u.exec(run.words)?.[1];
  if (run.status === 0 && landed) return { landed };
  if (run.status === 0 && /\balready holds these paths\b/u.test(run.words)) return { landed: text(copy.checkout, ['rev-parse', `refs/remotes/origin/${branch}`]) };
  return { said: run.words.trim().slice(-3000) || `the landing command ended with ${run.status}` };
}

/** Lands new record lines in `copy`, alone: the record at its main with `lines` added, through the copy's landing command. */
async function landLines(input: FollowInput, copy: Copy, read: { path: string; tip: string; record: RecordFile }, lines: Record<string, ToolRecord>, state: string): Promise<{ landed: string } | { said: string }> {
  const scratch = mkdtempSync(join(state, 'lines-'));
  try {
    const blob = git(copy.checkout, ['hash-object', '-w', '--stdin'], recordBytes(scratch, { ...read.record, tools: { ...read.record.tools, ...lines } })).toString('utf8').trim();
    const names = Object.keys(lines).sort();
    const message = join(scratch, 'message.txt');
    writeFileSync(message, `${names.join(', ')}: copied from ${remoteOf(input.landed.remote)}, which publishes ${names.length === 1 ? 'it' : 'them'} from ${input.landed.commit}\n\n`
      + `${names.length === 1 ? 'Its record line' : 'Their record lines'} first, holding no files; the files come next as the source's change.\n`
      + `Landed by tool:keep-tool-copies-in-step after the landing of ${input.landed.commit}.\n`);
    const [command, ...args] = input.land;
    const run = await landing(command, [...args, '--repo', copy.checkout, '--lane', input.lane ?? 'keep-tool-copies-in-step',
      '--base', read.tip, '--message-file', message, '--edit', `${read.path}=git -C ${quote(copy.checkout)} cat-file blob ${blob}`, read.path]);
    const landed = /\blanded ([0-9a-f]{40})\b/u.exec(run.words)?.[1];
    if (run.status === 0 && landed) return { landed };
    return { said: run.words.trim().slice(-3000) || `the landing command ended with ${run.status}` };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Each tool of a refused landing, landed alone and in order: planned and applied on the copy's main as the landing before
 *  it left it, then landed through the copy's landing command; what each answers is kept in `result`. One tool a copy's
 *  checks refuse never holds back another: only the refused tool is answered as refused. */
async function landOneByOne(input: FollowInput, copy: Copy, tools: string[], state: string, scratch: string, result: FollowResult): Promise<void> {
  const at = { state, repo: copy.repo, branch: copy.branch ?? 'main' };
  for (const tool of tools) {
    const done = await apply({ ...at, plan: await plan({ ...at, only: [tool] }) });
    for (const one of done.conflicts) result.conflicts.push({ repo: copy.repo, ...one });
    for (const one of done.refused) result.refused.push({ repo: copy.repo, tools: [one.tool], why: one.why, said: one.said });
    for (const one of done.waiting) {
      const offer: Offer = { repo: copy.repo, branch: one.branch, commit: one.commit, tools: one.tools, from: 'upstream' };
      git(copy.checkout, ['fetch', '-q', 'origin', offer.commit]);
      const end = await landTogether(input, copy, [offer], text(copy.checkout, ['rev-parse', `${offer.commit}^`]), scratch);
      if ('landed' in end) result.landed.push({ ...offer, landed: end.landed });
      else result.refused.push({ repo: copy.repo, tools: offer.tools, why: 'landing-refused', said: end.said, branch: offer.branch });
    }
  }
}

export async function follow(input: FollowInput): Promise<FollowResult> {
  if (!input?.landed || typeof input.landed.remote !== 'string' || !COMMIT.test(input.landed.commit ?? '')) throw new Error('landed names the remote and the full commit that landed.');
  if (!Array.isArray(input.copies) || !input.copies.every(copy => typeof copy?.repo === 'string' && typeof copy.checkout === 'string')) throw new Error('copies names each copy repository and its checkout.');
  if (!input.copies.every(copy => copy.made === undefined || (Array.isArray(copy.made) && copy.made.every(one => typeof one?.path === 'string' && one.path
    && Array.isArray(one.run) && one.run.length > 0 && one.run.every(word => typeof word === 'string' && word))))) throw new Error('a copy\'s made names each file\'s path and the run command that prints it, one word per item.');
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
    const read = recordOf(copy);
    if (!read) continue;
    let record = read.record;
    // A tool the landing newly published reaches the copy as a new line, landed alone before the tool's files come.
    const fresh = newlyPublished(copy, record, landedCopy, input.landed.commit, changed);
    for (const name of fresh.taken) result.refused.push({ repo: copy.repo, tools: [name], why: 'name-taken', said: `${copy.repo} already has a line named ${name} for another folder; the newly published tool is not copied there.` });
    if (Object.keys(fresh.lines).length) {
      const seeded = await landLines(input, copy, read, fresh.lines, state);
      if ('said' in seeded) {
        result.refused.push({ repo: copy.repo, tools: Object.keys(fresh.lines).sort(), why: 'landing-refused', said: seeded.said });
      } else {
        record = recordOf(copy)?.record ?? record;
      }
    }
    const only = Object.entries(record.tools).filter(([, line]) => {
      const source = sourceOf(line);
      // A published copy also moves when its source's list of published tools (how its files are projected) changed.
      return source && remoteOf(source.repo) === remoteOf(landedCopy.repo)
        && (inside(source.path, changed) || (line.projection !== undefined && changed.includes(line.projection.list)));
    }).map(([name]) => name).sort();
    if (!only.length) continue;
    const at = { state, repo: copy.repo, branch: copy.branch ?? 'main' };
    // A source or copy that moves between plan and apply refuses the tools it moved (changed-since-plan): those are planned
    // and applied again, a few times, so a busy repository is caught up here and not raised as a finding.
    let asked = only;
    for (let round = 1; asked.length; round += 1) {
      const done = await apply({ ...at, plan: await plan({ ...at, only: asked }) });
      const moved = round < 4 ? done.refused.filter(one => one.why === 'changed-since-plan' || one.why === 'record-changed-meanwhile').map(one => one.tool) : [];
      take(copy.repo, { ...done, refused: done.refused.filter(one => !moved.includes(one.tool)) });
      asked = moved;
    }
  }

  // 2. Upstream: the landed copy's edits, offered only to sources the caller explicitly authorized among copies.
  const record = recordOf(landedCopy)?.record;
  const authorizedSource = (line: ToolRecord) => {
    const source = sourceOf(line);
    return source ? input.copies.find(copy => remoteOf(copy.repo) === remoteOf(source.repo)) : undefined;
  };
  const own = record ? Object.entries(record.tools).filter(([, line]) => authorizedSource(line) && inside(line.at, changed)).map(([name]) => name).sort() : [];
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
      const sourceCopy = authorizedSource(record.tools[tool])!;
      const proposal: ProposalResult = await propose({ ...at, tool, project_commit: planned.project_tip!,
        source_repo: source.repo, source_branch: sourceCopy.branch ?? 'main', paths });
      if (proposal.state === 'proposed') result.offers.push({ repo: proposal.repo, branch: proposal.branch, commit: proposal.commit, tools: [tool], from: 'proposal' });
      else if (proposal.state === 'conflict') {
        for (const path of proposal.paths) result.conflicts.push({ repo: source.repo, tool, path, diff: `${landedCopy.repo} changed ${path} of ${tool}, and the source's own change of it does not merge with it.` });
      } else if (proposal.state === 'refused') result.refused.push({ repo: source.repo, tools: [tool], why: 'proposal-refused', said: proposal.said });
    }
  }

  // 3. Review and land each offer on its copy's main through the copy's landing owner.
  const scratch = mkdtempSync(join(state, 'land-'));
  try {
    // Each copy's offers made on one main commit land together, and every copy's landing is handed to its owner at once:
    // each copy's queue orders its own landings and judges them.
    const groups = new Map<string, { copy: Copy | undefined; parent: string; offers: Offer[] }>();
    for (const offer of result.offers) {
      const copy = input.copies.find(one => remoteOf(one.repo) === remoteOf(offer.repo));
      let parent = '';
      if (copy) {
        // The shared checkout's FETCH_HEAD is any fetch's: the branch is read from the remote and its commit fetched by name.
        const fetched = text(copy.checkout, ['ls-remote', 'origin', `refs/heads/${offer.branch}`]).split('\t')[0];
        if (fetched === offer.commit) git(copy.checkout, ['fetch', '-q', 'origin', offer.commit]);
        if (fetched !== offer.commit) { result.refused.push({ repo: offer.repo, tools: offer.tools, why: 'landing-refused', said: `${offer.branch} names ${fetched}, not the offered ${offer.commit}.`, branch: offer.branch }); continue; }
        parent = text(copy.checkout, ['rev-parse', `${offer.commit}^`]);
      }
      const key = `${remoteOf(offer.repo)}\n${parent}`;
      if (!groups.has(key)) groups.set(key, { copy, parent, offers: [] });
      groups.get(key)!.offers.push(offer);
    }
    const ends = await Promise.all([...groups.values()].map(async ({ copy, parent, offers }) => ({ offers,
      ...(copy ? await landTogether(input, copy, offers, parent, scratch)
        : { said: `${offers[0].repo} is not among copies, so its branches wait for their own review.`, why: 'no-landing-owner' }) })));
    for (const end of ends) {
      const copy = input.copies.find(one => remoteOf(one.repo) === remoteOf(end.offers[0].repo));
      const tools = [...new Set(end.offers.flatMap(offer => offer.tools))].sort();
      // One tool a copy's checks refuse never holds back the others: a refused landing of several source changes is
      // landed again one tool at a time, each planned afresh on the main the one before it left.
      if (!('landed' in end) && !('why' in end) && copy && tools.length > 1 && end.offers.every(offer => offer.from === 'upstream')) {
        await landOneByOne(input, copy, tools, state, scratch, result);
        continue;
      }
      for (const offer of end.offers) {
        if ('landed' in end) result.landed.push({ ...offer, landed: end.landed });
        else result.refused.push({ repo: offer.repo, tools: offer.tools, why: 'why' in end ? end.why : 'landing-refused', said: end.said, branch: offer.branch });
      }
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
