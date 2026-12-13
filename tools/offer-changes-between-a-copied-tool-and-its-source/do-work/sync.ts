// tools/offer-changes-between-a-copied-tool-and-its-source/do-work/sync.ts
//
// PURPOSE
//   tool:offer-changes-between-a-copied-tool-and-its-source. For every tool folder a project copied (each where its record line's `at` says, the
//   record being the project's one where-each-tool-comes-from.json, found in the tip's file list), compares three versions: the base (the files its record where-each-tool-comes-from.json says the copy started
//   from), the project's folder at the tip of the project's branch, and the upstream folder at the commit its pointer names
//   (the registry's pointer, only its `paths` when it names them, or the repository's HEAD for a direct pointer). The
//   project is read from a temporary clone in the tool's state folder, fetched from the project's repository address
//   each run. Overlapping runs have separate clones and indexes. No working checkout is read or written. `plan` says what each
//   tool's state is and writes nothing to the project. `apply` offers each upstream change to the project as one branch
//   sync/upstream/<record line>/<upstream commit>, with the review commit appended when an older review occupies the
//   name. It refuses conflicts with their diff and skips forks. An explicit
//   `together: true` plan checks a named group against its proposed dependency files and offers the whole group on one
//   review branch. No part of that group is published when another member is refused or conflicted.
//   `propose` prepares selected project edits in the source repository for its owner to review.
//
//   node do-work/sync.ts STATE-FOLDER   < {"op": "plan", "repo", "branch"?, "only"?, "fact"?, "clones"?}
//                                       < {"op": "apply", "repo", "branch"?, "plan": <plan's answer>, "clones"?}
//     prints one JSON answer; exits 0 when it answered (a conflict is an answer), 2 when it could not run
//
// NON-NEGOTIABLE INVARIANTS
//   1. Nothing a person wrote is overwritten. A tool with any both-conflict file is left byte for byte as it was, the files
//      that would have merged cleanly included, and is reported with each conflicting file's diff.
//   2. `synced: false` (a fork) is skipped before anything is read about it: no registry read, no fetch, no file read.
//   3. A three-way-different file is decided from the base BYTES (fetched at the record's copied_at_commit), never from
//      hashes alone; a base that cannot be fetched makes it a conflict. git merge-file's non-zero exit is a conflict and its
//      output is never written (read-data/merge-text.ts).
//   4. Branches only. The one push this tool makes goes through pushSyncBranch, which refuses every ref but
//      refs/heads/sync/upstream/<record line>/<40-hex upstream commit> (optionally followed by -<40-hex review commit>).
//      It can only create a ref or find it already at the intended commit. An upstream change
//      (upstream-only, both-clean, or a needed tool's change) is one commit on the tip of the project's branch (the tool's
//      files and its advanced record line, the record text written by the add tool's writeProjectRecord), with author,
//      committer, message and times fixed by that tip, so the same change on the same tip is the same commit.
//      An explicitly reviewed together group uses one such commit for all its selected existing copies. Both plan and
//      apply check imports against that complete proposed tree, including preserved project edits and deletions.
//   5. The push's own answer tells whether a review branch is new (git push --porcelain: `*` is a new ref). A new
//      branch is answered as would_open. A caller can then use the repository's own review process. Repeating the same
//      change on the same project revision produces one branch and one would_open.
//   6. A tool's record line advances (copied_at_commit, copied_at_files_blake3, files) only in that branch commit, only for
//      a tool with no conflict, and then to exactly the upstream version it was compared with. A pointer's `paths` bound
//      what ordinary upstream sync is: a file outside them is never brought unless an explicit direct expansion is planned; a file the pointer dropped is never added again.
//   7. Apply leaves project changes local unless its caller names exact files and a source under share. Propose requires
//      explicit file selection, a pinned project revision, and agreement with the source mapping. It may only create a
//      proposal ref and it never publishes a registry pin.
//   8. Fetch, hash and record code is the add tool's (tools/add-a-tool-to-a-project/read-data), imported, never copied:
//      a local clone named in `clones` that holds a commit, or whose origin is the registry address a record line names,
//      is read instead of the network, exactly as the add tool reads it. Nothing is imported from outside the Workshop.
//   9. Upstream and base files are compared as they belong in the project, written by the add tool's one rule
//      (read-data/project-files.ts projectModule: a request of another tool by its import name), so an upstream change
//      comes in rewritten and the next plan finds it none-changed; a taken version's needs_tools become the record lines
//      its files import (the add tool's rule: needs are imports). An upstream file that reaches a tool the project has no
//      copy of refuses that tool (import-reaches-no-copy) and nothing is pushed for it.
//  10. A copy's import name is where it sits in the project (the record's folder + its line, import-names.mjs), never
//      where it came from, and a copy is placed by where its pointer names its source now (a registry line's pointer as
//      the registry names it at this run), never by where it was copied from. So a pointer that moves to another
//      repository holding the same files changes no file and no name, and a refused tool blocks no other. A project whose
//      TypeScript settings still name its copies otherwise is refused whole (names-not-written) until the add tool's
//      `names` step writes them once: a sync never mixes two names for one copy.
//  11. A published copy (a line naming `projection`) is compared in the copy's words written by its source's own
//      projection (workshop.mjs projectFolder, this tool's copy of it, never code read from the source), with the source's
//      list of published tools read at each commit; its `files` are the projected files. Its edits go back through
//      `propose` with the projection's rewrites taken out. Invariant 9's rewrite is never applied to it.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileDigest, identityOfDigests } from '../../content-identity/read-data/manifest.mjs';
import { canonicalJson } from '../../content-identity/read-data/identity.mjs';
import { BadFrom, TOOL_NAME, addressOf, isInsidePath, isSourcePath, isReachableAddress, readRegistry, type Hex64, type Registry } from '../../add-a-tool-to-a-project/read-data/registry.ts';
import { FetchedCommit, GitRefused, NotAtCommit, type Fetched, type FileMap } from '../../add-a-tool-to-a-project/read-data/fetch-folder.ts';
import { BadPlace, RECORD_FILE, importRootOf, moduleRequestsOf, placeOf, readProjectRecord, recordPlaceIn, renamesOf, writeProjectRecord, type RecordFile, type ToolRecord } from '../../add-a-tool-to-a-project/read-data/record.ts';
import { add, projectInGrant, type Direct } from '../../add-a-tool-to-a-project/do-work/add.ts';
import { gitEnv, runGit, withGitAccess } from '../../add-a-tool-to-a-project/read-data/git-access.ts';
import { isCode, isRelative, replaceRequests, requestsIn, resolveRequest } from '../../move-code-between-trees/read-data/imports.mjs';
import { classifyTool, type Rename, type ToolVerdict, type Verdict } from '../read-data/classify.ts';
import { mergeText, threeWayDiff } from '../read-data/merge-text.ts';
import { namesAFile } from '../read-data/names-a-file.ts';
import { githubReviewedSelection, type ReviewedGitHubPolicy } from '../read-data/github-reviewed-edit.ts';
import { projectedBaseAtRecordedIdentity } from '../read-data/projected-base.ts';
import { checkPublished, projectFolder, projectSourceFile } from '../../notice-when-something-shows-up/read-data/workshop-projection.mjs';
import { isTestFile, missingTargets, projectCopy, projectModule, testReach, type CopyPlace } from '../../add-a-tool-to-a-project/read-data/project-files.ts';

export type ToolState = ToolVerdict | 'forked' | 'skipped' | 'refused' | 'local-edit';
export type Why = 'made-here' | 'not-in-registry' | 'bad-from' | 'fetch-refused' | 'identity-mismatch' | 'no-base'
  | 'record-changed-meanwhile' | 'changed-since-plan' | 'push-refused' | 'ref-refused' | 'local-edit' | 'needs-not-settled' | 'bad-place'
  | 'import-reaches-no-copy' | 'import-target-missing' | 'names-not-written' | 'dependency-refused' | 'resolution-refused';
type ConflictFiles = Record<string, { base: Hex64; project: Hex64; upstream: Hex64 }>;
export type PlannedTool = { state: ToolState; files: Record<string, Verdict>; upstream_commit: string | null; renames?: Rename[]; why?: Why; said?: string;
  conflict_files?: ConflictFiles;
  closure?: { recorded: Hex64; upstream: Hex64 } };
type DependencySources = Record<string, Direct>;
type Dependencies = { requested: string[]; added: Record<string, ToolRecord>; sources?: DependencySources; refusal?: { tool: string; said: string } };
export type PlanResult = { record_blake3: string; project_tip?: string; because?: { where?: string; place?: string; key?: string }; tools: Record<string, PlannedTool>; dependencies?: Dependencies;
  together?: true; review_commit?: string; expand_paths?: string[] };
/** Where the project is: its repository address, the branch read (main when not named), and the tool's state folder. */
export type ProjectInput = { state: string; repo: string; branch?: string };
export type PlanInput = ProjectInput & { only?: string[]; fact?: unknown; clones?: string[]; add_dependencies?: string[]; dependency_sources?: DependencySources; together?: boolean; expand_paths?: string[] };
type ShareRule = {
  tool: string;
  source_repo: string;
  source_branch: string;
  paths: string[];
};
export type ProposalInput = ProjectInput & ShareRule & {
  project_commit: string;
  clones?: string[];
};
type ApplyInput = ProjectInput & { plan: PlanResult; clones?: string[]; share?: ShareRule[]; take_upstream?: ConflictFiles };
export type ProposalResult =
  | { state: 'unchanged' }
  | { state: 'refused'; said: string }
  | { state: 'conflict'; paths: string[] }
  | { state: 'proposed'; repo: string; base: string; branch: string; commit: string; paths: string[]; created: boolean };
export type ApplyResult = {
  forked: string[];
  conflicts: { tool: string; path: string; diff: string }[];
  unchanged: string[];
  /** Tools with project changes only. A source review is offered only when the caller opted those files in. */
  project_only: string[];
  proposals?: Array<{ tool: string } & ProposalResult>;
  /** One branch per upstream change: created is the push's own answer (a new ref); would_open marks a newly available review. */
  waiting: { tools: string[]; branch: string; commit: string; created: boolean; would_open: boolean; pull_request: null }[];
  gap?: string;
  skipped: { tool: string; why: Why }[];
  refused: { tool: string; why: Why; said: string }[];
};

/** What the sync reaches beyond the project folder: fetching a commit, reading a registry, asking a repo for its HEAD. */
export type Io = {
  fetchCommit: (scratch: string, repo: string, commit: string, index: number) => { dir: string; folder: (path: string, paths?: string[]) => Fetched };
  readRegistry: (from: string) => Promise<Registry>;
  remoteHead: (repo: string) => string;
};

const COMMIT = /^[0-9a-f]{40}$/;
const SIGNER = { GIT_AUTHOR_NAME: 'tool:offer-changes-between-a-copied-tool-and-its-source', GIT_AUTHOR_EMAIL: 'offer-changes-between-a-copied-tool-and-its-source@example.com',
  GIT_COMMITTER_NAME: 'tool:offer-changes-between-a-copied-tool-and-its-source', GIT_COMMITTER_EMAIL: 'offer-changes-between-a-copied-tool-and-its-source@example.com' };

/** One git call; its stdout, or GitRefused carrying what git said. */
function gitBytes(dir: string | null, args: string[], { env = gitEnv(), input }: { env?: NodeJS.ProcessEnv; input?: Uint8Array } = {}): Buffer {
  const done = runGit(dir === null ? args : ['-C', dir, ...args], { env, input, maxBuffer: 1 << 30 });
  if (done.error) throw done.error;
  if (done.status !== 0) throw new GitRefused(`git ${args.find(a => !a.startsWith('-')) ?? args[0]} refused: ${done.stderr.toString('utf8').trim()}`);
  return done.stdout;
}

function git(dir: string | null, args: string[], options?: { env?: NodeJS.ProcessEnv; input?: Uint8Array }): string {
  return gitBytes(dir, args, options).toString('utf8').trim();
}

/** The commit a repository's HEAD names now. */
function remoteHead(repo: string): string {
  const line = git(null, ['ls-remote', repo, 'HEAD']).split('\n')[0] ?? '';
  const commit = line.split('\t')[0];
  if (!COMMIT.test(commit)) throw new GitRefused(`${repo} names no HEAD commit.`);
  return commit;
}

/** The real reach: each commit borrowed from the first of `clones` that holds it, else fetched (the add tool's FetchedCommit);
 *  a registry the record names by its address read from the clone whose origin it is, else fetched (the add tool's readRegistry). */
export const realIo = (clones: string[] = []): Io => ({
  fetchCommit: (scratch, repo, commit, index) => new FetchedCommit(scratch, repo, commit, index, clones),
  readRegistry: from => readRegistry(from, clones), remoteHead });

type Upstream = { repo: string; path: string; commit: string; paths?: string[]; files_blake3: Hex64 | null };
type ProjectFile = { bytes: Buffer; executable: boolean };
type Computed = PlannedTool & {
  name: string;
  line: ToolRecord;
  upstream?: Upstream;
  fetched?: Fetched;
  projected?: FileMap;
  placed?: Fetched['files'];
  /** The record lines the upstream files import: the line's needs_tools once this version is taken. */
  reached?: string[];
  commitDir?: string;
  copies?: CopyPlace[];
  project: Map<string, ProjectFile>;
  merged: Map<string, ProjectFile>;
  diffs: Map<string, string>;
};

/** The files of the project's copy at `place` (its line's `at`): what git lists (tracked, or new and not ignored), else every
 *  regular file. */
function projectFiles(project: string, place: string): Map<string, ProjectFile> {
  const files = new Map<string, ProjectFile>();
  const at = join(project, place);
  if (!existsSync(at) || !lstatSync(at).isDirectory()) return files;
  const keep = (relativePath: string) => {
    const file = join(at, ...relativePath.split('/'));
    if (!existsSync(file)) return;
    const stat = lstatSync(file);
    if (stat.isFile()) files.set(relativePath, { bytes: readFileSync(file), executable: (stat.mode & 0o111) !== 0 });
  };
  const inGit = runGit(['-C', project, 'rev-parse', '--is-inside-work-tree'], { env: gitEnv() });
  if (inGit.status === 0 && inGit.stdout.toString('utf8').trim() === 'true') {
    const listed = git(project, ['ls-files', '-z', '-c', '-o', '--exclude-standard', '--', `${place}/`]);
    const prefix = `${place}/`;
    for (const name of listed.split('\0').filter(Boolean)) if (name.startsWith(prefix)) keep(name.slice(prefix.length));
    return files;
  }
  const walk = (relativeFolder: string) => {
    for (const entry of readdirSync(join(at, ...relativeFolder.split('/').filter(Boolean)), { withFileTypes: true })) {
      const relativePath = relativeFolder ? `${relativeFolder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(relativePath);
      else if (entry.isFile()) keep(relativePath);
    }
  };
  walk('');
  return files;
}

const withMode = (digest: string, executable: boolean): Hex64 =>
  executable ? fileDigest(Buffer.from(`executable:${digest}`)) : digest;
const digestsOf = (files: Map<string, ProjectFile>): FileMap =>
  Object.fromEntries([...files].map(([path, file]) => [path, withMode(fileDigest(file.bytes), file.executable)]));
const fileMapOf = (files: Fetched['files']): Map<string, ProjectFile> => new Map(files.map(([path, bytes, executable]) => [path, { bytes, executable }]));

type Published = ReturnType<typeof checkPublished>;
type CommitReader = ReturnType<Io['fetchCommit']>;

/** Refused because the source's list of published tools at a commit does not publish the line's folder. */
class NotPublished extends Error {}

/** The source's list of published tools as `at` holds it at `list` (a file of the source repository). */
function publishedAt(at: CommitReader, list: string): Published {
  const [[, bytes]] = at.folder(list).files;
  return checkPublished(JSON.parse(bytes.toString('utf8')));
}

/** A published copy's files at one source commit: the source folder `path` as `at` holds it, written by the source's own
 *  projection for the copy's place `distribution` (workshop.mjs projectFolder), each projected file keeping its source file's
 *  mode (a `copies` file its `from`'s). `paths`, when given, keeps only those projected files. */
function publishedCopy(at: CommitReader, path: string, list: string, distribution: string, paths?: string[]): Fetched {
  const published = publishedAt(at, list);
  const entry = published.tools.find(tool => tool.folder === path);
  if (!entry) throw new NotPublished(`${list} at ${at.commit} does not publish ${path}.`);
  const source = at.folder(path);
  const modes = new Map(source.files.map(([file, , executable]) => [file, executable]));
  for (const { from, to } of entry.copies ?? []) modes.set(to, modes.get(from) ?? false);
  const projected = projectFolder(new Map(source.files.map(([file, bytes]) => [file, bytes])), path, published, distribution) as Map<string, Buffer>;
  const wanted = paths ? new Set(paths) : null;
  const files: Fetched['files'] = [...projected].filter(([file]) => !wanted || wanted.has(file))
    .map(([file, bytes]) => [file, bytes, modes.get(file) ?? false]);
  const digests: FileMap = Object.fromEntries(files.map(([file, bytes]) => [file, fileDigest(bytes)]));
  return { files, digests, files_blake3: identityOfDigests(digests) };
}

/** Compares every tool the record names (only those in `only`, when given). Shared by plan and apply. */
/** `fetched` without the test files that import anything the project will not hold (testReach), the way the add leaves them
 *  out: leaving one out can leave out another that imports it, so this runs until no test changes. */
function reachableTests(fetched: Fetched, source: string, held: (folder: string) => ReadonlySet<string> | null): Fetched {
  const all = new Set(fetched.files.map(([path]) => path));
  const kept = new Set(all);
  for (let changed = true; changed;) {
    changed = false;
    for (const [file, bytes] of fetched.files) {
      if (!kept.has(file) || !isTestFile(file)) continue;
      if (testReach(file, bytes, source, kept, all, held, fetched.imports) === null) continue;
      kept.delete(file);
      changed = true;
    }
  }
  if (kept.size === all.size) return fetched;
  const digests = Object.fromEntries(Object.entries(fetched.digests).filter(([path]) => kept.has(path)));
  return { ...fetched, files: fetched.files.filter(([path]) => kept.has(path)), digests, files_blake3: identityOfDigests(digests) };
}

async function compareAll(project: string, recordAt: string, record: RecordFile, only: string[] | undefined, io: Io, scratch: string, together = false, expansion?: string[]): Promise<Computed[]> {
  const registries = new Map<string, Promise<Registry>>();
  const root = importRootOf(recordAt);
  const moduleRequests = moduleRequestsOf(record);
  // Every registry the record names, read once: where each line's pointer names its source now places its copy (invariant 10).
  const readNow = new Map<string, Registry | null>();
  for (const line of Object.values(record.tools)) {
    if (typeof line.from !== 'object' || !('registry' in line.from) || readNow.has(line.from.registry)) continue;
    if (!registries.has(line.from.registry)) registries.set(line.from.registry, io.readRegistry(line.from.registry));
    readNow.set(line.from.registry, await registries.get(line.from.registry)!.catch(() => null));
  }
  const commits = new Map<string, ReturnType<Io['fetchCommit']>>();
  const fetchAt = (repo: string, commit: string) => {
    const key = `${repo}\n${commit}`;
    if (!commits.has(key)) commits.set(key, io.fetchCommit(scratch, repo, commit, commits.size));
    return commits.get(key)!;
  };
  const wanted = only ? new Set(only) : null;
  const names = Object.keys(record.tools).filter(name => !wanted || wanted.has(name)).sort();
  const computed: Computed[] = [];
  const prepared: Array<{ name: string; line: ToolRecord; upstream: Upstream; fetched: Fetched; commitDir: string }> = [];
  const projectPaths = together ? new Set(git(project, ['ls-tree', '-r', '-z', 'HEAD']).split('\0')
    .filter(row => /^100(?:644|755) /u.test(row)).map(row => row.slice(row.indexOf('\t') + 1))) : null;
  const heads = new Map<string, string>();
  const head = (repo: string) => {
    if (!together) return io.remoteHead(repo);
    if (!heads.has(repo)) heads.set(repo, io.remoteHead(repo));
    return heads.get(repo)!;
  };
  for (const name of names) {
    const line = record.tools[name];
    const plain = { name, line, files: {}, upstream_commit: null, project: new Map(), merged: new Map(), diffs: new Map() };
    const refused = (why: Why, said: string): Computed => ({ ...plain, state: 'refused', why, said });
    if (line.synced === false) { computed.push({ ...plain, state: 'forked' }); continue; }
    try { placeOf(line.at, `The record line ${name}'s at`); } catch (error) {
      if (error instanceof BadPlace) { computed.push(refused('bad-place', `${error.message} Every line names where its copy lives.`)); continue; }
      throw error;
    }
    if (expansion) {
      // An expanded path must be genuinely new to the project, including any non-file entries.
      // Never replace a local path, or a file/symlink ancestor, just to widen the source selection.
      const occupied = expansion.find(path => {
        const full = join(line.at, path).split('\\').join('/');
        const entries = git(project, ['ls-tree', '-r', '-z', 'HEAD', '--', line.at]).split('\0');
        return entries.some(entry => {
          const tab = entry.indexOf('\t');
          if (tab < 0) return false;
          const existing = entry.slice(tab + 1);
          return existing === full || existing.startsWith(full + '/') || full.startsWith(existing + '/');
        });
      });
      const special = specialPaths(project, 'HEAD', line.at);
      if (occupied || special.some(path => path === '' || expansion.some(next => next === path || next.startsWith(path + '/')))) {
        computed.push(refused('bad-place', 'An expanded path would replace an existing project entry. Keep the project copy intact.'));
        continue;
      }
    }
    if (line.from === 'made-here') { computed.push({ ...plain, state: 'skipped', why: 'made-here', said: 'Made in this project: it has no upstream.' }); continue; }
    // A line whose files do not hash to the identity it names was edited by hand: it is no start version (plan 30.3).
    if (line.files && line.copied_at_files_blake3 && identityOfDigests(line.files) !== line.copied_at_files_blake3) {
      computed.push({ ...plain, state: 'local-edit', why: 'local-edit', said: `The record line of ${name} names files whose identity is ${identityOfDigests(line.files)}, not its copied_at_files_blake3 ${line.copied_at_files_blake3}: it was edited by hand, so it is not trusted as the version the copy started from. Add the tool again, or put back the line tool:add-a-tool-to-a-project wrote.` });
      continue;
    }

    if (Object.entries(line.projected_files ?? {}).some(([path, digest]) =>
      !Object.hasOwn(line.files ?? {}, path) || !/^[0-9a-f]{64}$/.test(digest))) {
      computed.push(refused('local-edit', `The record line of ${name} has projected file digests without valid source files.`));
      continue;
    }
    let upstream: Upstream;
    let registry: Registry | undefined;
    try {
      if ('registry' in line.from) {
        if (!registries.has(line.from.registry)) registries.set(line.from.registry, io.readRegistry(line.from.registry));
        registry = await registries.get(line.from.registry)!;
        const pointer = registry.tools[line.from.tool];
        if (!pointer) { computed.push(refused('not-in-registry', `${line.from.registry} holds no tool ${line.from.tool}.`)); continue; }
        upstream = { repo: pointer.repo, path: pointer.path, commit: pointer.commit, ...(pointer.paths ? { paths: pointer.paths } : {}), files_blake3: pointer.files_blake3 };
      } else {
        if (line.from.paths !== undefined && (!Array.isArray(line.from.paths) || line.from.paths.length === 0 || !line.from.paths.every(path => isInsidePath(path) && !path.includes('\0')) || new Set(line.from.paths).size !== line.from.paths.length)) throw new BadFrom('The direct copy has invalid selected paths');
        upstream = { repo: line.from.repo, path: line.from.path, commit: head(line.from.repo), ...(line.from.paths ? { paths: expansion ? [...line.from.paths, ...expansion].sort() : line.from.paths } : {}), files_blake3: null };
      }
    } catch (error) {
      if (error instanceof BadFrom) {
        // A line written before the add tool recorded registries by address (2381a22ed) names a folder path; readRegistry
        // reads one only when its git origin is an address, so the cause names the one-time rewrite, never a second reader.
        const old = typeof line.from === 'object' && 'registry' in line.from && !isReachableAddress(line.from.registry);
        computed.push(refused('bad-from', old ? `${error.message} This record line names its registry by a path, as records written before tool:add-a-tool-to-a-project 2381a22ed do: rewrite its registry fields once to the registry's address (same commits and identities).` : error.message));
        continue;
      }
      if (error instanceof GitRefused) { computed.push(refused('fetch-refused', error.message)); continue; }
      throw error;
    }
    if (!line.files || !line.copied_at_commit || !COMMIT.test(line.copied_at_commit)) {
      computed.push(refused('no-base', `The record line of ${name} names no files and commit it was copied at.`));
      continue;
    }

    let fetched: Fetched;
    let commitDir: string;
    try {
      const at = fetchAt(upstream.repo, upstream.commit);
      fetched = line.projection ? publishedCopy(at, upstream.path, line.projection.list, line.at) : at.folder(upstream.path, upstream.paths);
      commitDir = at.dir;
    } catch (error) {
      if (error instanceof GitRefused || error instanceof NotAtCommit || error instanceof NotPublished) { computed.push(refused('fetch-refused', error.message)); continue; }
      throw error;
    }
    if (upstream.files_blake3 !== null && fetched.files_blake3 !== upstream.files_blake3) {
      computed.push(refused('identity-mismatch', `${upstream.path} at ${upstream.commit} has identity ${fetched.files_blake3}, not the pointer's ${upstream.files_blake3}.`));
      continue;
    }
    prepared.push({ name, line, upstream, fetched, commitDir });
  }
  const copiesFor = (upstream: Upstream): CopyPlace[] => Object.entries(record.tools).flatMap(([other, otherLine]) => {
      if (typeof otherLine.at !== 'string' || otherLine.from === 'made-here') return [];
      const position = 'repo' in otherLine.from ? otherLine.from : readNow.get(otherLine.from.registry)?.tools[otherLine.from.tool];
      return position?.repo === upstream.repo ? [{ name: other, at: otherLine.at, source: position.path }] : [];
    });
  const heldFor = (upstream: Upstream, copies: CopyPlace[]) => {
    const holds = new Map(copies.map(copy => [copy.source, projectPaths
      ? new Set([...projectPaths].filter(path => path.startsWith(copy.at + '/')).map(path => path.slice(copy.at.length + 1)))
      : new Set(Object.keys(record.tools[copy.name]?.files ?? {}))]));
    // Only an explicit group may rely on another selected copy's incoming files. A refused member never supplies a
    // proposed file set, and apply refuses the whole group before publication if any member cannot settle.
    if (together) for (const other of prepared) if (other.upstream.repo === upstream.repo) {
      // Retained project additions can satisfy an incoming request too. This is only the comparison's provisional
      // set: the exact merged tree is checked again, so a source deletion or a kept project deletion cannot slip in.
      holds.set(other.upstream.path, new Set([...(holds.get(other.upstream.path) ?? []), ...other.fetched.files.map(([path]) => path)]));
    }
    return holds;
  };
  if (together) {
    // A selected test can depend on another selected test. Remove unreachable tests to a fixed point over the group,
    // so no member uses a file another member has already left out of its verified retained baseline.
    for (let changed = true; changed;) {
      changed = false;
      for (const one of prepared) {
        if (one.line.projection) continue;
        const holds = heldFor(one.upstream, copiesFor(one.upstream));
        const retained = reachableTests(one.fetched, one.upstream.path, folder => holds.get(folder) ?? null);
        if (retained.files.length !== one.fetched.files.length) changed = true;
        one.fetched = retained;
      }
    }
  }
  for (const ready of prepared) {
    const { name, line, upstream, commitDir } = ready;
    let { fetched } = ready;
    const plain = { name, line, files: {}, upstream_commit: null, project: new Map(), merged: new Map(), diffs: new Map() };
    const refused = (why: Why, said: string): Computed => ({ ...plain, state: 'refused', why, said });
    const copies = copiesFor(upstream);
    const own = { at: line.at, source: upstream.path, root, module_requests: moduleRequests };
    const holds = heldFor(upstream, copies);
    // A test file comes in only when everything it imports is in the project, as tool:add-a-tool-to-a-project brings one
    // (project-files.ts invariant 2b, testReach): a sync brings what an add of this version brings, so a test that imports a
    // test helper of the source repository, or a tool the project holds no copy of, is left out, never carried half way.
    if (!line.projection) fetched = reachableTests(fetched, upstream.path, folder => holds.get(folder) ?? null);
    if (expansion?.some(path => !Object.hasOwn(fetched.digests, path))) {
      computed.push(refused('import-target-missing', 'The explicit expansion contains files that could not be retained with the existing dependency closure. Nothing is brought.'));
      continue;
    }
    // A published copy is already in its place's words (the source's projection wrote every request): it is taken as it is
    // and needs no other copy.
    const placed = line.projection ? { files: fetched.files, projected: {}, reached: [], unplaced: [] } : projectCopy(fetched, own, copies);
    // Only runtime files make needs, as tool:add-a-tool-to-a-project counts them (project-files.ts isTestFile): a test that
    // imports another tool never makes that tool a need of the line, so a root tool's test (content-identity's, which
    // compares with workflows) does not pull a whole tree of tools into every copy that needs the root.
    const needs = line.projection ? [] : projectCopy({ ...fetched, files: fetched.files.filter(([path]) => !isTestFile(path)) }, own, copies).reached;
    const missing = line.projection ? [] : missingTargets(fetched.files, upstream.path, folder => holds.get(folder) ?? null, fetched.imports);
    if (missing.length) {
      computed.push(refused('import-target-missing', `${upstream.path} at ${upstream.commit} names ${missing.map(one => one.target).join(', ')}, which its tool's copy does not hold (first: ${missing[0].file} imports ${missing[0].request}); nothing is brought for ${name}.`));
      continue;
    }
    if (placed.unplaced.length) {
      const missing = [...new Set(placed.unplaced.map(one => one.missing_tool))].sort();
      computed.push(refused('import-reaches-no-copy', `${upstream.path} at ${upstream.commit} reaches ${missing.join(', ')}, which the project has no copy of (first: ${placed.unplaced[0].file} imports ${placed.unplaced[0].request}); nothing is brought for ${name} until the project copies ${missing.length === 1 ? 'it' : 'them'}.`));
      continue;
    }
    const baseContent = { ...line.files, ...line.projected_files };
    const originalSource = line.source ?? upstream;
    let executable = line.executable_files;
    if (executable === undefined) {
      try {
        const original = fetchAt(originalSource.repo, line.copied_at_commit);
        const prefix = originalSource.path + '/';
        executable = git(original.dir, ['ls-tree', '-r', '-z', line.copied_at_commit, '--', prefix])
          .split('\0').filter(entry => entry.startsWith('100755 '))
          .map(entry => entry.slice(entry.indexOf('\t') + 1 + prefix.length));
      } catch (error) {
        if (!(error instanceof GitRefused || error instanceof NotAtCommit)) throw error;
        computed.push(refused('no-base', `The source modes at ${line.copied_at_commit} could not be read.`));
        continue;
      }
    }
    const baseModes = new Set(executable);
    const base = Object.fromEntries(Object.entries(baseContent).map(([path, digest]) => [path, withMode(digest, baseModes.has(path))]));
    const projectNow = projectFiles(project, line.at);
    const projectMap = digestsOf(projectNow);
    const upstreamNow = fileMapOf(placed.files);
    const upstreamMap = digestsOf(upstreamNow);
    // First pass with no merges: which files are three-way different (or differently absent) and need the base bytes.
    const first = classifyTool(base, projectMap, upstreamMap);
    const needBase = Object.entries(first.files).filter(([path, verdict]) => verdict === 'both-conflict' && base[path] !== undefined).map(([path]) => path);
    const baseBytes = new Map<string, Buffer>();
    if (needBase.length) {
      try {
        const then = fetchAt(originalSource.repo, line.copied_at_commit);
        const old = line.projection ? publishedCopy(then, originalSource.path, line.projection.list, line.at, needBase)
          : then.folder(originalSource.path, needBase);
        // A base whose bytes are not what the record names is no base: those files stay conflicts.
        for (const [path, raw, mode] of old.files) {
          if (fileDigest(raw) !== line.files[path] || mode !== baseModes.has(path)) continue;
          const bytes = line.projected_files?.[path] ?
            projectedBaseAtRecordedIdentity(path, raw, originalSource, { source: originalSource.path, at: line.at, root, module_requests: moduleRequests }, copies, baseContent[path], old.imports) : raw;
          if (bytes && fileDigest(bytes) === baseContent[path]) baseBytes.set(path, bytes);
        }
      } catch (error) {
        if (!(error instanceof GitRefused || error instanceof NotAtCommit || error instanceof NotPublished)) throw error;
      }
    }
    const merged = new Map<string, ProjectFile>();
    const diffs = new Map<string, string>();
    for (const path of needBase) {
      const [b, l, u] = [baseBytes.get(path), projectNow.get(path), upstreamNow.get(path)];
      if (b && l && u) {
        const merge = rebasedFile(l, { bytes: b, executable: baseModes.has(path) }, u, path);
        if (merge) { merged.set(path, merge); continue; }
        diffs.set(path, threeWayDiff(path, b, l.bytes, u.bytes));
      }
    }
    const settled = classifyTool(base, projectMap, upstreamMap, path => merged.has(path));
    const conflictFiles: ConflictFiles = {};
    for (const [path, verdict] of Object.entries(settled.files)) {
      if (verdict !== 'both-conflict') continue;
      const b = baseBytes.get(path) ?? null;
      if (b && projectMap[path] && upstreamMap[path]) {
        conflictFiles[path] = { base: base[path], project: projectMap[path], upstream: upstreamMap[path] };
      }
      if (diffs.has(path)) continue;
      const note = base[path] !== undefined && b === null ? `# The base bytes of ${path} at ${line.copied_at_commit} could not be read; it is refused unmerged.\n` : '';
      diffs.set(path, note + threeWayDiff(path, b, projectNow.get(path)?.bytes ?? null, upstreamNow.get(path)?.bytes ?? null));
    }
    computed.push({ ...plain, state: settled.tool, files: settled.files, upstream_commit: upstream.commit,
      ...(Object.keys(conflictFiles).length ? { conflict_files: conflictFiles } : {}),
      ...(settled.renames.length ? { renames: settled.renames } : {}), upstream, fetched, placed: placed.files, reached: needs,
      projected: placed.projected, commitDir, copies, project: projectNow, merged, diffs });
  }
  // A change in any needed tool is an upstream change of this tool (plan 30.3, B3): its closure_blake3, made as the add
  // tool makes it over every folder it reaches, is compared with the same identity over the upstream versions.
  const upstreamIdentity = async (folder: string): Promise<Hex64 | undefined> => {
    const line = record.tools[folder];
    if (!line || line.synced === false || line.from === 'made-here' || !('registry' in line.from)) return line?.copied_at_files_blake3;
    if (!registries.has(line.from.registry)) registries.set(line.from.registry, io.readRegistry(line.from.registry));
    try { return (await registries.get(line.from.registry)!).tools[line.from.tool]?.files_blake3 ?? line.copied_at_files_blake3; } catch { return line.copied_at_files_blake3; }
  };
  for (const one of computed) {
    if (!one.upstream || !one.line.closure_blake3 || one.state === 'both-conflict') continue;
    const reached = reach(one.name, record.tools);
    const pairs = await Promise.all(reached.map(async (folder): Promise<[string, Hex64 | undefined]> => [folder, folder === one.name ? one.fetched!.files_blake3 : await upstreamIdentity(folder)]));
    if (pairs.some(([, identity]) => identity === undefined)) continue;
    const upstreamClosure = identityOfDigests(pairs as Array<[string, string]>);
    if (upstreamClosure === one.line.closure_blake3) continue;
    one.closure = { recorded: one.line.closure_blake3, upstream: upstreamClosure };
    if (one.state === 'none-changed') one.state = 'upstream-only';
  }
  return computed.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/** Every asked tool refused names-not-written when the project's TypeScript settings at `tip` (tsconfig.json at its top)
 *  still send a copy's place another name than the record's import map gives it (invariant 10); null when they do not. */
function namesPending(dir: string, tip: string, recordAt: string, record: RecordFile, only: string[] | undefined): Computed[] | null {
  const listed = git(dir, ['ls-tree', '-z', '--name-only', tip, '--', 'tsconfig.json']).split('\0').filter(Boolean);
  if (!listed.length) return null;
  const pending = renamesOf(git(dir, ['show', `${tip}:tsconfig.json`]), record, recordAt);
  if (!pending.length) return null;
  const said = `The project's tsconfig.json still names its copies otherwise (first: ${pending[0][0]} for ${pending[0][1]}); run tool:add-a-tool-to-a-project's names step once, then sync.`;
  return Object.keys(record.tools).filter(name => !only || only.includes(name)).sort().map(name => ({ name, line: record.tools[name], state: 'refused',
    why: 'names-not-written', said, files: {}, upstream_commit: null, project: new Map(), merged: new Map(), diffs: new Map() }));
}

const plannedOf = (one: Computed): PlannedTool => ({ state: one.state, files: one.files, upstream_commit: one.upstream_commit,
  ...(one.conflict_files ? { conflict_files: one.conflict_files } : {}),
  ...(one.renames ? { renames: one.renames } : {}), ...(one.why ? { why: one.why, said: one.said } : {}), ...(one.closure ? { closure: one.closure } : {}) });

function becauseOf(fact: unknown): PlanResult['because'] | undefined {
  if (fact === null || typeof fact !== 'object') return undefined;
  const f = fact as Record<string, unknown>;
  const because: NonNullable<PlanResult['because']> = {};
  for (const field of ['where', 'place', 'key'] as const) if (typeof f[field] === 'string') because[field] = f[field] as string;
  return because;
}

function withScratch<T>(state: string, work: (scratch: string) => Promise<T>): Promise<T> {
  const scratch = mkdtempSync(join(realpathSync(state), 'run-'));
  return work(scratch).finally(() => rmSync(scratch, { recursive: true, force: true }));
}

/** Stage the named missing dependencies in the same disposable checkout used for the three-way comparison. */
async function stageDependencies(dir: string, tip: string, recordAt: string, original: RecordFile, root: string, names: string[], clones?: string[], sources?: DependencySources) {
  const summary: Dependencies = { requested: names, added: {}, ...(sources ? { sources: structuredClone(sources) } : {}) };
  const refuse = (tool: string, said: string) => ({ record: original, summary: { ...summary, refusal: { tool, said } } });
  const source = original.tools[root]?.from;
  if (!source || typeof source !== 'object' || (!('registry' in source) && !('repo' in source && sources))) {
    return refuse(root, 'Adding missing dependencies requires an existing registry copy, or an existing direct copy with explicit dependency_sources.');
  }
  for (const name of names) {
    if (!sources && Object.hasOwn(original.tools, name)) continue;
    const from = sources?.[name] ?? ('registry' in source ? source.registry : undefined);
    const result = await add({ project: dir, record_at: recordAt, tool: name, from, prepare: false, clones }, { reuseHeldDependencies: true });
    const failure = result.refused[0];
    if (failure) return refuse(failure.tool, failure.said.replaceAll(dir, 'the proposed project'));
  }
  const { record } = readProjectRecord(join(dir, recordAt));
  for (const [name, line] of Object.entries(record.tools)) {
    if (Object.hasOwn(original.tools, name)) continue;
    if (git(dir, ['--literal-pathspecs', 'ls-tree', tip, '--', line.at])) {
      return refuse(name, `The proposed place ${line.at} already exists in the project.`);
    }
    summary.added[name] = line;
  }
  return { record, summary };
}

function checkDependencyRequest(names: string[], only: string[] | undefined) {
  if (!Array.isArray(names) || names.length === 0 || !names.every(name => typeof name === 'string' && TOOL_NAME.test(name)) ||
      new Set(names).size !== names.length || only?.length !== 1 || names.includes(only[0])) {
    throw new Error('add_dependencies needs distinct dependency names and exactly one existing tool in only.');
  }
}

/** Explicit additions name every requested dependency once and keep their complete pinned source selection in plan. */
function checkDependencySources(names: string[] | undefined, sources: DependencySources | undefined) {
  if (sources === undefined) return;
  if (!names || !sources || typeof sources !== 'object' || Array.isArray(sources) ||
      Object.keys(sources).length !== names.length || Object.keys(sources).some(name => !names.includes(name))) {
    throw new Error('dependency_sources must name exactly the dependencies in add_dependencies.');
  }
  for (const [name, pointer] of Object.entries(sources)) {
    const bad = () => new Error(`dependency_sources.${name} needs a plain reachable repo, source path, full commit and optional distinct paths inside that folder.`);
    if (!pointer || typeof pointer !== 'object' || Array.isArray(pointer) ||
        Object.keys(pointer).some(key => !['repo', 'path', 'commit', 'paths'].includes(key)) ||
        typeof pointer.repo !== 'string' || !isReachableAddress(pointer.repo) || !isSourcePath(pointer.path) || pointer.path.includes('\0') ||
        typeof pointer.commit !== 'string' || !COMMIT.test(pointer.commit) ||
        (pointer.paths !== undefined && (!Array.isArray(pointer.paths) || pointer.paths.length === 0 ||
          !pointer.paths.every(path => isInsidePath(path) && !path.includes('\0')) || new Set(pointer.paths).size !== pointer.paths.length))) throw bad();
    try { addressOf(pointer.repo); } catch { throw bad(); }
  }
}

/** Widen one existing direct selection, without changing its source or admitting unrelated paths. */
function checkExpansion(record: RecordFile, only: string[] | undefined, paths: string[]): string[] {
  if (!Array.isArray(paths) || !paths.length || !paths.every(path => typeof path === 'string' && isInsidePath(path) && !path.includes('\0')) ||
      new Set(paths).size !== paths.length || only?.length !== 1) {
    throw new Error('expand_paths needs distinct relative file paths and exactly one existing tool in only.');
  }
  const line = record.tools[only[0]];
  if (!line || line.synced !== true || line.projection || line.from === 'made-here' || !('repo' in line.from) ||
      !Array.isArray(line.from.paths) || !line.from.paths.length) {
    throw new Error('expand_paths requires an active direct copy with an explicit file selection, and only new paths from that same source.');
  }
  const held = line.from.paths;
  if (paths.some(path => held.includes(path))) throw new Error('expand_paths must name only new paths.');
  return [...paths].sort();
}

function checkResolution(input: ApplyInput, paths: ConflictFiles) {
  if (!paths || typeof paths !== 'object' || Array.isArray(paths) || !Object.keys(paths).length ||
      Object.keys(input.plan.tools).length !== 1 || !COMMIT.test(input.plan.project_tip ?? '') || input.share?.length) {
    throw new Error('take_upstream needs one pinned tool plan and named conflict files without share.');
  }
  for (const [path, identities] of Object.entries(paths)) {
    if (!isInsidePath(path) || !identities || typeof identities !== 'object' ||
        ![identities.base, identities.project, identities.upstream].every(value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value))) {
      throw new Error('Each take_upstream path needs base, project and upstream BLAKE3 file identities.');
    }
  }
}

function checkTogether(only: string[] | undefined) {
  if (!Array.isArray(only) || only.length < 2 || new Set(only).size !== only.length ||
      !only.every(name => typeof name === 'string' && TOOL_NAME.test(name))) {
    throw new Error('together needs at least two distinct existing tool names in only.');
  }
}

/** What each tool's state is, with every file's verdict. Writes nothing to the project (it fetches into its own clone). */
export async function plan(input: PlanInput, io: Io = realIo(input.clones)): Promise<PlanResult> {
  if (input.together !== undefined && typeof input.together !== 'boolean') throw new Error('together is a boolean.');
  if (input.together) {
    checkTogether(input.only);
    if (input.add_dependencies !== undefined) throw new Error('A together group selects existing copies; add_dependencies is a separate one-tool update.');
  }
  if (input.add_dependencies !== undefined) checkDependencyRequest(input.add_dependencies, input.only);
  checkDependencySources(input.add_dependencies, input.dependency_sources);
  if (input.expand_paths !== undefined && (input.add_dependencies !== undefined || input.together)) throw new Error('Plan direct selection expansion separately from adding dependencies or together groups.');
  return withScratch(input.state, async scratch => {
    const { dir, recordAt, tip } = openProject(input, scratch);
    const { expected, record } = readProjectRecord(join(dir, recordAt));
    const expansion = input.expand_paths === undefined ? undefined : checkExpansion(record, input.only, input.expand_paths);
    if (input.together && input.only!.some(name => !Object.hasOwn(record.tools, name))) {
      throw new Error('Every tool in a together group must already have a project record.');
    }
    const pending = namesPending(dir, tip, recordAt, record, input.only);
    const staged = !pending && input.add_dependencies
      ? await stageDependencies(dir, tip, recordAt, record, input.only![0], input.add_dependencies, input.clones, input.dependency_sources) : undefined;
    const computed = pending ?? await compareAll(dir, recordAt, staged?.record ?? record, input.only, io, scratch, input.together, expansion);
    const reviewCommit = input.together ? reviewTogether(dir, tip, scratch, recordAt, record, computed) : undefined;
    const because = becauseOf(input.fact);
    return { record_blake3: expected, project_tip: tip, ...(because ? { because } : {}),
      tools: Object.fromEntries(computed.map(one => [one.name, plannedOf(one)])), ...(staged ? { dependencies: staged.summary } : {}),
      ...(input.together ? { together: true, ...(reviewCommit ? { review_commit: reviewCommit } : {}) } : {}), ...(expansion ? { expand_paths: expansion } : {}) };
  });
}

const PROJECT_SIDE: ReadonlySet<Verdict> = new Set(['project-only', 'deleted-project', 'renamed-project']);
const UPSTREAM_SIDE: ReadonlySet<Verdict> = new Set(['upstream-only', 'deleted-upstream', 'renamed-upstream']);
type Change = { bytes: Uint8Array | null; executable: boolean };

/** The files one settling tool's upstream side brings to the project (merged files included), and whether the project
 *  holds changes of its own that stay where they are. */
function movesOf(one: Computed): { into: Map<string, Change>; projectChanged: boolean } {
  const into = new Map<string, Change>();
  let projectChanged = false;
  const upstreamNow = fileMapOf(one.placed!);
  for (const [path, verdict] of Object.entries(one.files)) {
    if (verdict === 'both-clean') into.set(path, one.merged.get(path)!);
    else if (UPSTREAM_SIDE.has(verdict)) {
      const theirs = upstreamNow.get(path) ?? null;
      into.set(path, { bytes: theirs?.bytes ?? null, executable: theirs?.executable ?? false });
    } else if (PROJECT_SIDE.has(verdict)) projectChanged = true;
  }
  return { into, projectChanged };
}

/** The folders reachable from `start` through needs_tools, `start` included. */
function reach(start: string, tools: Record<string, ToolRecord>): string[] {
  const seen = new Set<string>();
  const walk = (folder: string): void => {
    if (seen.has(folder) || !tools[folder]) return;
    seen.add(folder);
    for (const need of tools[folder].needs_tools ?? []) walk(need);
  };
  walk(start);
  return [...seen];
}

/** Review refs may include the review commit when the original name is already occupied. */
const SYNC_REF = /^refs\/heads\/sync\/upstream\/[a-z0-9][a-z0-9._-]*\/[0-9a-f]{40}(?:-[0-9a-f]{40})?$/;

/** Refused before git starts: a push to any ref but a sync/upstream branch (invariant 4). */
export class RefRefused extends Error {}

class OccupiedSyncBranch extends GitRefused {}

/** The branch one upstream change waits on: its record line and the upstream commit it brings. */
export const syncRef = (line: string, upstreamCommit: string, reviewCommit?: string): string =>
  `refs/heads/sync/upstream/${line}/${upstreamCommit}${reviewCommit ? `-${reviewCommit}` : ''}`;

/** Pushes `commit` to `ref` of `repo` from the clone `dir`, without force, and says whether the push created the ref
 *  (its own porcelain answer: `*` new, `=` already there). Every ref but a sync/upstream branch is refused before git
 *  starts. A ref git refuses (it names another commit) is a GitRefused carrying git's words. */
export function pushSyncBranch(dir: string, repo: string, commit: string, ref: string): { created: boolean } {
  if (!SYNC_REF.test(ref) || ref.includes('..')) throw new RefRefused(`refusing to push ${ref}: only sync/upstream review refs can be pushed.`);
  if (!COMMIT.test(commit)) throw new RefRefused(`refusing to push ${commit}: not a full commit id.`);
  // An empty lease permits creation only, including when the existing ref could be fast-forwarded.
  const done = runGit(['-C', dir, 'push', '--porcelain', '--no-verify', `--force-with-lease=${ref}:`, '--', repo, `${commit}:${ref}`], { env: gitEnv(), maxBuffer: 1 << 24 });
  if (done.error) throw done.error;
  const said = `${done.stdout.toString('utf8')}${done.stderr.toString('utf8')}`;
  const line = done.stdout.toString('utf8').split('\n').find(row => row.split('\t')[1] === `${commit}:${ref}`);
  if (done.status !== 0 || !line) {
    const remote = runGit(['-C', dir, 'ls-remote', '--refs', '--', repo, ref], { env: gitEnv(), encoding: 'utf8' });
    const present = remote.status === 0 ? remote.stdout.trim() : '';
    if (present === `${commit}\t${ref}`) return { created: false };
    if (present) throw new OccupiedSyncBranch(`A different commit occupies ${ref}.`);
    throw new GitRefused(`git push of ${ref} refused: ${said.trim().slice(-1500)}`);
  }
  const flag = line[0];
  if (flag === '*') return { created: true };
  if (flag === '=') return { created: false };
  throw new GitRefused(`git push of ${ref} answered ${JSON.stringify(line)}, which neither created nor found the branch.`);
}

/** This run's private clone of the project: fetched blob-less at the tip of `branch`, with a sparse
 *  checkout of only the record and each copy its lines place (`at`). The record is the project's one record file in the
 *  tip's file list (recordPlaceIn; two are refused). Its folder is the project the comparison reads; the project's own
 *  working checkout is never read or written. The tip commit and the record's folder are returned with it. */
function openProject(input: ProjectInput, scratch: string): { dir: string; tip: string; recordAt: string } {
  const branch = input.branch ?? 'main';
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) || branch.includes('..')) throw new Error(`branch ${JSON.stringify(branch)} is not a branch name.`);
  if (typeof input.repo !== 'string' || input.repo.length === 0) throw new Error('repo is the project repository address.');
  const dir = join(scratch, 'project');
  mkdirSync(dir);
  git(dir, ['init', '-q']);
  git(dir, ['remote', 'add', 'origin', input.repo]);
  git(dir, ['-c', 'protocol.version=2', 'fetch', '-q', '--no-tags', '--depth', '1', '--filter=blob:none', 'origin', `refs/heads/${branch}`]);
  const tip = git(dir, ['rev-parse', 'FETCH_HEAD']);
  if (!COMMIT.test(tip)) throw new GitRefused(`${input.repo} answered no commit for ${branch}.`);
  const found = recordPlaceIn(git(dir, ['ls-tree', '-r', '-z', '--name-only', tip]).split('\0').filter(Boolean));
  const recordAt = found ?? '';
  const recordPath = recordAt ? `${recordAt}/${RECORD_FILE}` : RECORD_FILE;
  git(dir, ['config', 'core.sparseCheckout', 'true']);
  const checkout = (places: string[]) => {
    writeFileSync(join(dir, '.git', 'info', 'sparse-checkout'), places.map(place => `/${place}\n`).join(''));
    git(dir, ['checkout', '-q', '--detach', '--force', tip]);
  };
  checkout([recordPath]);
  // Each copy is checked out at the place its line names; a line whose place is no folder inside the project is left
  // out here, and compareAll refuses it.
  const places = found === null ? [] : Object.values(readProjectRecord(join(dir, recordAt)).record.tools).flatMap(line => {
    try { return [placeOf(line.at, 'at')]; } catch (error) { if (error instanceof BadPlace) return []; throw error; }
  }).filter(Boolean);
  checkout([recordPath, 'tsconfig.json', ...places.map(place => `${place}/`)]);
  return { dir, tip, recordAt };
}

/** The record text the add tool's writeProjectRecord writes for `record`, written into a fresh folder of the run's own. */
export function recordBytes(scratch: string, record: RecordFile): Buffer {
  const folder = mkdtempSync(join(scratch, 'record-'));
  writeProjectRecord(folder, record, readProjectRecord(folder).expected, () => {});
  return readFileSync(join(folder, RECORD_FILE));
}

type Waiting = ApplyResult['waiting'][number];

/** Certify a new copy's requests of other copies against the proposed Git tree. */
function checkAddedTargets(dir: string, tree: string, recordAt: string, lines: Record<string, ToolRecord>, added: Record<string, ToolRecord>) {
  const root = importRootOf(recordAt);
  const files = new Set(git(dir, ['ls-tree', '-r', '-z', '--name-only', tree]).split('\0').filter(Boolean));
  for (const line of Object.values(added)) {
    for (const path of Object.keys(line.files ?? {}).filter(path => isCode(path) && !isTestFile(path) && !/\.d\.[cm]?ts$/u.test(path))) {
      const file = posix.join(line.at, path);
      const directory = posix.dirname(file);
      for (const request of requestsIn(gitBytes(dir, ['show', `${tree}:${file}`]).toString('utf8'))) {
        const [specifier] = request.specifier.split(/[?#]/u, 1);
        if (specifier.startsWith(root)) {
          const [name, ...rest] = specifier.slice(root.length).split('/');
          const target = lines[name] && posix.join(lines[name].at, ...rest);
          if (target && resolveRequest(file, './' + posix.relative(directory, target), candidate => files.has(candidate))) continue;
        } else if (request.how === 'url' && isRelative(specifier)) {
          const target = posix.normalize(posix.join(directory, specifier));
          if (!Object.values(lines).some(other => other.at !== line.at && (target === other.at || target.startsWith(other.at + '/')))) continue;
          if (files.has(target) || [...files].some(candidate => candidate.startsWith(target + '/'))) continue;
        } else continue;
        throw new RefRefused(`${file} imports ${request.specifier}, which the proposed review does not hold.`);
      }
    }
  }
}

/** Check the actual joint result, not just its source manifests. Project edits, retained additions and deletions are
 *  already in this tree, so a target removed by the customer cannot be certified by its incoming source version. */
function checkTogetherTargets(dir: string, tree: string, recordAt: string, lines: Record<string, ToolRecord>, tools: Computed[]) {
  const root = importRootOf(recordAt);
  const files = new Set(git(dir, ['ls-tree', '-r', '-z', tree]).split('\0').filter(row => /^100(?:644|755) /u.test(row))
    .map(row => row.slice(row.indexOf('\t') + 1)));
  const named = Object.entries(lines).map(([name, line]) => ({ name: root + name, at: line.at }));
  for (const one of tools) {
    for (const file of files) {
      if (!file.startsWith(one.line.at + '/') || !isCode(file) || /\.d\.[cm]?ts$/u.test(file)) continue;
      const bytes = gitBytes(dir, ['show', `${tree}:${file}`]);
      if (bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes)) continue;
      const directory = posix.dirname(file);
      for (const request of requestsIn(bytes.toString('utf8'))) {
        const [specifier] = request.specifier.split(/[?#]/u, 1);
        let target: string;
        if (isRelative(specifier)) {
          target = posix.normalize(posix.join(directory, specifier));
          if (!Object.values(lines).some(line => line.at !== one.line.at && (target === line.at || target.startsWith(line.at + '/')))) continue;
        } else {
          if (request.how === 'url') continue;
          const copy = named.find(copy => specifier === copy.name || specifier.startsWith(copy.name + '/'));
          if (!copy) {
            if (root && specifier.startsWith(root)) throw new RefRefused(`${file} imports ${request.specifier}, which names no recorded copy.`);
            continue;
          }
          target = posix.join(copy.at, specifier.slice(copy.name.length));
        }
        const held = request.how === 'url'
          ? files.has(target) || [...files].some(path => path.startsWith(target.replace(/\/$/u, '') + '/'))
          : resolveRequest(file, './' + posix.relative(directory, target), candidate => files.has(candidate)) !== null;
        if (!held) throw new RefRefused(`${file} imports ${request.specifier}, which the proposed together review does not hold.`);
      }
    }
  }
}

/** One commit on the project's tip holding `tools`' upstream changes and their advanced record lines (invariant 4). */
function projectCommit(dir: string, tip: string, scratch: string, recordAt: string, record: RecordFile, tools: Computed[], added: Record<string, ToolRecord> = {}, resolution?: ConflictFiles, together = false): string {
  const inTop = (place: string, path: string) => (place ? `${place}/${path}` : path);
  const env = { ...gitEnv(), GIT_INDEX_FILE: join(scratch, `index-${tools[0].name}`) };
  git(dir, ['read-tree', tip], { env });
  const put = (path: string, bytes: Uint8Array, executable = false) => {
    const blob = git(dir, ['hash-object', '-w', '--stdin'], { input: bytes });
    git(dir, ['update-index', '--add', '--cacheinfo', `${executable ? '100755' : '100644'},${blob},${path}`], { env });
  };
  const lines = { ...record.tools };
  for (const one of tools) {
    for (const [path, change] of movesOf(one).into) {
      const full = inTop(one.line.at, path);
      if (change.bytes === null) { git(dir, ['update-index', '--force-remove', '--', full], { env }); continue; }
      put(full, change.bytes, change.executable);
    }
    const { projected_files: _previous, source_files_blake3: _sourcePin, ...previous } = one.line;
    const { repo, path, commit } = one.upstream!;
    lines[one.name] = { ...previous, copied_at_commit: commit, copied_at_files_blake3: one.fetched!.files_blake3,
      files: one.fetched!.digests, needs_tools: one.reached!, ...(isReachableAddress(repo) ? { source: { repo, path } } : {}),
      executable_files: one.fetched!.files.filter(([, , executable]) => executable).map(([path]) => path).sort(),
      ...(Object.keys(one.projected!).length ? { projected_files: one.projected } : {}),
      ...(typeof one.line.from === 'object' && 'repo' in one.line.from ? { from: { ...one.line.from, commit, ...(one.upstream!.paths ? { paths: one.upstream!.paths } : {}) } } : {}) };
  }
  for (const line of Object.values(added)) {
    const executable = new Set(line.executable_files);
    for (const path of Object.keys(line.files ?? {})) put(inTop(line.at, path), readFileSync(join(dir, line.at, path)), executable.has(path));
  }
  if (Object.keys(added).length && existsSync(join(dir, 'tsconfig.json'))) {
    put('tsconfig.json', readFileSync(join(dir, 'tsconfig.json')));
  }
  const moved = new Set([...tools.map(one => one.name), ...Object.keys(added)]);
  for (const [name, line] of Object.entries(lines)) {
    const reached = reach(name, lines);
    if (line.closure_blake3 && reached.some(folder => moved.has(folder))) {
      lines[name] = { ...line, closure_blake3: identityOfDigests(reached.map((folder): [string, string] => [folder, lines[folder].copied_at_files_blake3!])) };
    }
  }
  put(inTop(recordAt, RECORD_FILE), recordBytes(scratch, { ...record, tools: lines }));
  const tree = git(dir, ['write-tree'], { env });
  if (Object.keys(added).length) checkAddedTargets(dir, tree, recordAt, lines, added);
  if (together) checkTogetherTargets(dir, tree, recordAt, lines, tools);
  const when = git(dir, ['log', '-1', '--format=%cI', tip]);
  const sources = [...new Set(tools.map(one => one.upstream!.repo))].join(', ');
  const selected = Object.entries(resolution ?? {}).sort(([a], [b]) => a.localeCompare(b))
    .map(([path, ids]) => `Use incoming: ${JSON.stringify(path)} ${ids.base} ${ids.project} ${ids.upstream}\n`).join('');
  const message = `${tools.map(one => one.name).join(', ')} from upstream, by tool:offer-changes-between-a-copied-tool-and-its-source\n\nUpstream: ${sources}.\n${selected}`;
  return git(dir, ['commit-tree', tree, '-p', tip, '-F', '-'], { env: { ...gitEnv(), ...SIGNER, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when }, input: Buffer.from(message) });
}

/** The complete proposed group is prepared privately in plan as well as apply. Any unresolved member blocks it;
 *  a missing target in the actual merged tree is reported for the group before any remote ref can be created. */
function reviewTogether(dir: string, tip: string, scratch: string, recordAt: string, record: RecordFile, tools: Computed[]): string | undefined {
  if (tools.some(one => !one.upstream || !one.fetched || !['none-changed', 'project-only', 'upstream-only', 'both-clean'].includes(one.state))) return;
  try { return projectCommit(dir, tip, scratch, recordAt, record, tools, {}, undefined, true); }
  catch (error) {
    if (!(error instanceof RefRefused)) throw error;
    for (const one of tools) { one.state = 'refused'; one.why = 'import-target-missing'; one.said = error.message; }
    return;
  }
}

const REVIEW_READY = 'A review branch is available in the project repository.';
const PROJECT_EDITS = new Set<Verdict>(['project-only', 'deleted-project', 'renamed-project', 'both-clean']);

/** Settles what `plan` found (see the invariants above). */
export async function apply(input: ApplyInput, io: Io = realIo(input.clones)): Promise<ApplyResult> {
  const result: ApplyResult = { forked: [], conflicts: [], unchanged: [], project_only: [], waiting: [], skipped: [], refused: [] };
  const planned = input.plan?.tools;
  if (!planned || typeof planned !== 'object' || typeof input.plan.record_blake3 !== 'string') throw new Error('apply needs plan: the answer of op plan.');
  const together = input.plan.together;
  if (together !== undefined && together !== true) throw new Error('A together plan records together: true.');
  if (together) {
    checkTogether(Object.keys(planned));
    if (!COMMIT.test(input.plan.project_tip ?? '') || input.plan.dependencies || input.share?.length || input.take_upstream !== undefined) {
      throw new Error('A together update needs a pinned group plan without dependency additions, share, or one-tool conflict overrides.');
    }
    if (input.plan.review_commit !== undefined && !COMMIT.test(input.plan.review_commit)) throw new Error('The together review_commit must be a full commit id.');
  }
  const dependencies = input.plan.dependencies;
  const requestedExpansion = input.plan.expand_paths;
  if (requestedExpansion !== undefined && (!COMMIT.test(input.plan.project_tip ?? '') || dependencies || together || input.share?.length || input.take_upstream !== undefined)) {
    throw new Error('A direct selection expansion needs a pinned one-tool plan, without dependency staging, together, sharing or explicit conflict resolution.');
  }
  const resolution = input.take_upstream;
  if (resolution !== undefined) checkResolution(input, resolution);
  if (dependencies) {
    checkDependencyRequest(dependencies.requested, Object.keys(planned));
    checkDependencySources(dependencies.requested, dependencies.sources);
    if (!COMMIT.test(input.plan.project_tip ?? '') || input.share?.length) throw new Error('A dependency update needs a pinned project plan without share.');
  }
  const share = input.share ?? [];
  if (!Array.isArray(share) || share.some(rule => !validShare(rule)) ||
      new Set(share.map(rule => rule.tool)).size !== share.length ||
      (share.length && !COMMIT.test(input.plan.project_tip ?? ''))) {
    throw new Error('Sharing needs a pinned project plan and one source and exact file list per selected tool.');
  }
  return withScratch(input.state, async scratch => {
    const { dir, tip, recordAt } = openProject(input, scratch);
    const { expected, record } = readProjectRecord(join(dir, recordAt));
    if (expected !== input.plan.record_blake3) {
      for (const tool of Object.keys(planned)) result.refused.push({ tool, why: 'record-changed-meanwhile', said: `${RECORD_FILE} at ${tip} is not the one plan read.` });
      return result;
    }
    if (input.plan.project_tip !== undefined && input.plan.project_tip !== tip) {
      for (const tool of Object.keys(planned)) result.refused.push({ tool, why: 'changed-since-plan', said: 'The project branch changed after planning. Run plan again.' });
      return result;
    }
    const only = Object.keys(planned);
    const expansion = requestedExpansion === undefined ? undefined : checkExpansion(record, only, requestedExpansion);
    if (together && only.some(name => !Object.hasOwn(record.tools, name))) {
      for (const tool of only) result.refused.push({ tool, why: 'changed-since-plan', said: 'Every tool in a together group must still have a project record.' });
      return result;
    }
    const pending = namesPending(dir, tip, recordAt, record, only);
    const staged = !pending && dependencies
      ? await stageDependencies(dir, tip, recordAt, record, only[0], dependencies.requested, input.clones, dependencies.sources) : undefined;
    if (dependencies && (!staged || canonicalJson(dependencies) !== canonicalJson(staged.summary))) {
      result.refused.push({ tool: only[0], why: 'changed-since-plan', said: 'The proposed dependencies changed after planning. Run plan again.' });
      return result;
    }
    if (staged?.summary.refusal) {
      result.refused.push({ ...staged.summary.refusal, why: 'dependency-refused' });
      return result;
    }
    const candidate = staged?.record ?? record;
    const computed = pending ?? await compareAll(dir, recordAt, candidate, only, io, scratch, together, expansion);
    const groupCommit = together ? reviewTogether(dir, tip, scratch, recordAt, candidate, computed) : undefined;
    if (together && groupCommit !== input.plan.review_commit) {
      for (const tool of only) result.refused.push({ tool, why: 'changed-since-plan', said: 'The complete together review changed after planning. Run plan again.' });
      return result;
    }
    const settling: Computed[] = [];
    for (const original of computed) {
      const supplied = planned[original.name];
      const current = plannedOf(original);
      if (!supplied.conflict_files && !resolution) delete current.conflict_files;
      if (canonicalJson(current) !== canonicalJson(supplied)) {
        result.refused.push({ tool: original.name, why: 'changed-since-plan', said: `${original.name} is ${original.state} now, not what plan found; plan again.` });
        continue;
      }
      let one = original;
      if (resolution) {
        const rejected = Object.entries(resolution).filter(([path, ids]) => original.files[path] !== 'both-conflict' ||
          !original.conflict_files?.[path] || canonicalJson(original.conflict_files[path]) !== canonicalJson(ids));
        if (rejected.length) {
          result.refused.push({ tool: original.name, why: 'resolution-refused',
            said: `The selected identities do not match current conflicts: ${rejected.map(([path]) => path).join(', ')}.` });
          continue;
        }
        const files = Object.fromEntries(Object.entries(original.files).map(([path, verdict]) => [path, Object.hasOwn(resolution, path) ? 'upstream-only' : verdict]));
        const diffs = new Map([...original.diffs].filter(([path]) => !Object.hasOwn(resolution, path)));
        one = { ...original, files, diffs, state: Object.values(files).includes('both-conflict') ? 'both-conflict' : 'both-clean' };
      }
      if (one.state === 'forked') result.forked.push(one.name);
      else if (one.state === 'none-changed') result.unchanged.push(one.name);
      else if (one.state === 'skipped') result.skipped.push({ tool: one.name, why: one.why! });
      else if (one.state === 'refused' || one.state === 'local-edit') result.refused.push({ tool: one.name, why: one.why!, said: one.said! });
      else if (one.state === 'both-conflict') {
        for (const [path, diff] of one.diffs) result.conflicts.push({ tool: one.name, path, diff });
      } else settling.push(one);
    }
    for (const one of settling) if (one.state === 'project-only') result.project_only.push(one.name);
    if (together) {
      if (!groupCommit || result.conflicts.length || result.refused.length || result.forked.length || result.skipped.length) return result;
      const moving = computed.some(one => movesOf(one).into.size > 0 || one.closure || canonicalJson({ c: one.line.copied_at_commit, f: one.line.files })
        !== canonicalJson({ c: one.upstream!.commit, f: one.fetched!.digests }));
      if (!moving) return result;
      const first = computed[0];
      let ref = syncRef(`group-${first.name}`, first.upstream!.commit);
      try {
        let publication;
        try { publication = pushSyncBranch(dir, input.repo, groupCommit, ref); }
        catch (error) {
          if (!(error instanceof OccupiedSyncBranch)) throw error;
          ref = syncRef(`group-${first.name}`, first.upstream!.commit, groupCommit);
          publication = pushSyncBranch(dir, input.repo, groupCommit, ref);
        }
        result.waiting.push({ tools: computed.map(one => one.name), branch: ref.slice('refs/heads/'.length), commit: groupCommit,
          created: publication.created, would_open: publication.created, pull_request: null });
        if (publication.created) result.gap = REVIEW_READY;
      } catch (error) {
        if (!(error instanceof RefRefused || error instanceof GitRefused)) throw error;
        for (const tool of only) result.refused.push({ tool, why: error instanceof RefRefused ? 'ref-refused' : 'push-refused', said: error.message });
      }
      return result;
    }
    if (staged) {
      if (result.conflicts.length || result.refused.length || result.forked.length || result.skipped.length) return result;
      const added = Object.keys(staged.summary.added);
      const root = settling[0];
      if (added.length) {
        const tools = root ? { ...candidate.tools, [root.name]: { ...root.line, needs_tools: root.reached } } : candidate.tools;
        const reached = new Set(root ? reach(root.name, tools) : []);
        const unused = added.filter(name => !reached.has(name));
        if (unused.length) {
          result.refused.push({ tool: only[0], why: 'dependency-refused', said: `The proposed update does not reach ${unused.join(', ')}.` });
          return result;
        }
      }
    }

    // Upstream changes come to the project as one branch each (invariant 4).
    const own = settling.filter(one => movesOf(one).into.size > 0 || canonicalJson({ c: one.line.copied_at_commit, f: one.line.files })
      !== canonicalJson({ c: one.upstream!.commit, f: one.fetched!.digests }));
    // A tool whose own files did not move but whose closure did rides on the branch of the first needed tool that moved,
    // so its closure_blake3 is made again from what that commit holds.
    const ownNames = new Set(own.map(one => one.name));
    const riders = new Map<string, Computed[]>();
    // A tool whose needed tools have all settled already (their record lines are their upstream versions) but whose own line
    // still holds an older closure_blake3 (two branches each wrote it, and the merge kept one) settles alone: its branch
    // writes the closure the record's lines make, which is the upstream closure.
    const settledAlone = (one: Computed) => identityOfDigests(reach(one.name, record.tools)
      .map((folder): [string, string] => [folder, folder === one.name ? one.fetched!.files_blake3 : record.tools[folder].copied_at_files_blake3!])) === one.closure!.upstream;
    for (const one of settling.filter(tool => !ownNames.has(tool.name) && tool.closure && settledAlone(tool))) {
      own.push(one);
      ownNames.add(one.name);
    }
    for (const one of settling.filter(tool => !ownNames.has(tool.name) && tool.closure)) {
      const need = reach(one.name, record.tools).find(folder => folder !== one.name && ownNames.has(folder));
      if (need === undefined) {
        result.refused.push({ tool: one.name, why: 'needs-not-settled', said: `The tools ${one.name} needs changed upstream (closure ${one.closure!.upstream}, recorded ${one.closure!.recorded}), but none of them settles in this apply; it moves when they do.` });
        continue;
      }
      riders.set(need, [...(riders.get(need) ?? []), one]);
    }
    for (const one of own) {
      const tools = [one, ...(riders.get(one.name) ?? [])];
      const upstreamCommit = one.upstream!.commit;
      let ref = syncRef(one.name, upstreamCommit);
      try {
        const commit = projectCommit(dir, tip, scratch, recordAt, candidate, tools, staged?.summary.added, resolution);
        let publication;
        try {
          publication = pushSyncBranch(dir, input.repo, commit, ref);
        } catch (error) {
          if (!(error instanceof OccupiedSyncBranch)) throw error;
          ref = syncRef(one.name, upstreamCommit, commit);
          publication = pushSyncBranch(dir, input.repo, commit, ref);
        }
        const { created } = publication;
        const waiting: Waiting = { tools: [...tools.map(tool => tool.name), ...Object.keys(staged?.summary.added ?? {})], branch: ref.slice('refs/heads/'.length), commit, created, would_open: created, pull_request: null };
        result.waiting.push(waiting);
        if (created) result.gap = REVIEW_READY;
      } catch (error) {
        if (error instanceof RefRefused) { for (const tool of tools) result.refused.push({ tool: tool.name, why: 'ref-refused', said: error.message }); continue; }
        if (!(error instanceof GitRefused)) throw error;
        for (const tool of tools) result.refused.push({ tool: tool.name, why: 'push-refused', said: error.message });
      }
    }
    if (share.length) {
      result.proposals = [];
      const compared = new Map(settling.map(one => [one.name, one]));
      for (const rule of share) {
        const one = compared.get(rule.tool);
        if (!one) continue;
        const paths = rule.paths.filter(path => PROJECT_EDITS.has(one.files[path]));
        if (!paths.length) continue;
        try {
          const proposal = await propose({
            state: input.state, repo: input.repo, branch: input.branch, clones: input.clones,
            tool: rule.tool, source_repo: rule.source_repo, source_branch: rule.source_branch,
            project_commit: tip, paths,
          }, io);
          result.proposals.push({ tool: rule.tool, ...proposal });
        } catch (error) {
          if (!(error instanceof GitRefused || error instanceof NotAtCommit)) throw error;
          result.proposals.push({ tool: rule.tool, state: 'refused', said: error.message });
        }
      }
    }
    return result;
  });
}

function specialPaths(dir: string, commit: string, folder: string): string[] {
  const prefix = folder + '/';
  const parts = folder.split('/');
  const ancestors = parts.slice(1).map((_, index) => parts.slice(0, index + 1).join('/'));
  if (ancestors.length && git(dir, ['ls-tree', '-z', commit, '--', ...ancestors]).split('\0').some(line => /^(?:120000|160000) /u.test(line))) {
    return [''];
  }
  return git(dir, ['ls-tree', '-r', '-z', commit, '--', folder]).split('\0').flatMap(line => {
    const tab = line.indexOf('\t');
    if (tab < 0 || /^100(?:644|755) /u.test(line)) return [];
    const path = line.slice(tab + 1);
    return path === folder ? [''] : path.startsWith(prefix) ? [path.slice(prefix.length)] : [];
  });
}

const sameFile = (a: ProjectFile | undefined, b: ProjectFile | undefined): boolean =>
  a === b || Boolean(a && b && a.executable === b.executable && a.bytes.equals(b.bytes));

/** Merge existence and the executable bit independently of edits to the file contents. */
function rebasedFile(local: ProjectFile | undefined, base: ProjectFile | undefined, current: ProjectFile | undefined,
  path: string): ProjectFile | undefined | false {
  if (sameFile(local, current) || sameFile(local, base)) return current;
  if (sameFile(current, base)) return local;
  if (!local || !base || !current) return false;
  const executable = local.executable === base.executable ? current.executable : local.executable;
  if (local.bytes.equals(base.bytes)) return { bytes: current.bytes, executable };
  if (current.bytes.equals(base.bytes) || current.bytes.equals(local.bytes)) return { bytes: local.bytes, executable };
  const merged = mergeText(local.bytes, base.bytes, current.bytes, path);
  return merged.ok ? { bytes: Buffer.from(merged.bytes), executable } : false;
}

function validShare(rule: ShareRule | undefined | null): rule is ShareRule {
  return !!rule && typeof rule.tool === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(rule.tool) &&
    typeof rule.source_repo === 'string' && !!rule.source_repo && !rule.source_repo.startsWith('-') &&
    typeof rule.source_branch === 'string' && !!rule.source_branch && !rule.source_branch.startsWith('-') &&
    Array.isArray(rule.paths) && rule.paths.length > 0 && rule.paths.every(path => isInsidePath(path) && !path.includes('\0'));
}

/** Offer explicitly selected project edits back to the verified source for review. */
export async function propose(input: ProposalInput, io: Io = realIo(input.clones)): Promise<ProposalResult> {
  const { tool, source_repo: repo, source_branch: branch, paths } = input;
  if (!validShare(input) || typeof input.project_commit !== 'string' || !COMMIT.test(input.project_commit)) {
    return { state: 'refused', said: 'Name a copied tool, the expected project commit, its source repository and branch, and the exact files.' };
  }
  const selected = [...new Set(paths)].sort();
  return withScratch(input.state, async scratch => {
    const { dir, recordAt, tip } = openProject(input, scratch);
    if (tip !== input.project_commit) return { state: 'refused', said: 'The project branch moved. Review the new commit before proposing.' };
    const { record } = readProjectRecord(join(dir, recordAt));
    const [one] = namesPending(dir, tip, recordAt, record, [tool]) ?? await compareAll(dir, recordAt, record, [tool], io, scratch);
    if (!one?.upstream || !one.line.files || !one.fetched) {
      return { state: 'refused', said: one?.said ?? 'This copy has no active source.' };
    }
    const { line, upstream } = one;
    const baseDigests = line.files!;
    const origin = line.source ?? upstream;
    if (origin.repo !== repo || upstream.repo !== repo || origin.path !== upstream.path) {
      return { state: 'refused', said: 'The recorded source differs from the requested source. Review the source mapping.' };
    }
    if (upstream.paths && selected.some(path => !upstream.paths!.includes(path))) {
      return { state: 'refused', said: 'Every proposed path must belong to the current source selection.' };
    }
    const proposalScratch = mkdtempSync(join(scratch, 'source-'));
    const recordedSource = io.fetchCommit(proposalScratch, repo, line.copied_at_commit!, 0);
    // A published copy's files are the source's projection: a file the projection makes from another (an entry's `copies`)
    // or a source-only folder has no source file of its own path to carry an edit to, so it stays for review.
    let published: { list: Published; manifest: unknown; made: Set<string> } | null = null;
    if (line.projection) {
      const list = publishedAt(recordedSource, line.projection.list);
      const entry = list.tools.find(tool => tool.folder === origin.path);
      const [[, manifest]] = recordedSource.folder(`${origin.path}/workshop-imports.json`).files;
      published = { list, manifest: JSON.parse(manifest.toString('utf8')),
        made: new Set([...(entry?.copies ?? []).map(copy => copy.to), 'workshop-imports.json']) };
    }
    const carried = (path: string) => !published || (!published.made.has(path) && !published.list.source_only.includes(path.split('/')[0]));
    const basePaths = selected.filter(path => Object.hasOwn(baseDigests, path) && carried(path));
    const originalFolder = basePaths.length ? recordedSource.folder(origin.path, basePaths) : null;
    const original = originalFolder ? fileMapOf(originalFolder.files) : new Map<string, ProjectFile>();
    const ref = `refs/heads/${branch}`;
    git(null, ['check-ref-format', ref]);
    const [parent, found] = git(null, ['ls-remote', '--exit-code', '--refs', '--', repo, ref]).split('\t');
    if (found !== ref || !COMMIT.test(parent)) throw new GitRefused(`The source branch ${branch} did not resolve to one commit.`);
    const source = io.fetchCommit(proposalScratch, repo, parent, 1);
    const current = fileMapOf(source.folder(origin.path).files);
    const changes = new Map<string, ProjectFile | undefined>();
    const conflicts: string[] = [];
    const importRoot = importRootOf(recordAt);
    const own = { source: origin.path, at: line.at, root: importRoot, module_requests: moduleRequestsOf(record) };
    const unsupported = [...specialPaths(dir, tip, line.at), ...specialPaths(source.dir, parent, origin.path),
      ...specialPaths(recordedSource.dir, line.copied_at_commit!, origin.path)];
    // The copy's words for a source file's bytes: the source's projection for a published copy, else the add tool's requests
    // by import name (null when the file's words are the source's own).
    const placedAs = (path: string, bytes: Buffer): Buffer | null => {
      if (published) {
        return published.list.kinds.some(kind => path.endsWith(kind))
          ? Buffer.from(projectSourceFile(path, bytes.toString('utf8'), declared(), line.at, published.list, origin.path)) : null;
      }
      return line.projected_files?.[path] ? projectModule(path, bytes, own, one.copies!, originalFolder?.imports).bytes : null;
    };
    // A published copy's edit may reach a Workshop file outside every tool the source publishes, one the source has not
    // imported yet: it goes back as the source's import name (`<package>/<path>`), and the source's workshop-imports.json
    // declares it in the same proposal, under test_paths for a file of a test folder and paths for any other.
    const needed = { paths: new Set<string>(), test_paths: new Set<string>() };
    const declared = () => {
      const manifest = published!.manifest as { paths: string[]; test_paths: string[] };
      return { ...manifest, paths: [...manifest.paths, ...[...needed.paths].filter(one => !manifest.paths.includes(one))],
        test_paths: [...manifest.test_paths, ...[...needed.test_paths].filter(one => !manifest.test_paths.includes(one) && !manifest.paths.includes(one) && !needed.paths.has(one))] };
    };
    const outsideOf = (path: string) => (specifier: string): string | null => {
      if (!published || !isRelative(specifier) || !namesAFile(specifier)) return null;
      const target = posix.normalize(posix.join(posix.dirname(posix.join(line.at, path)), specifier));
      // A request of the copy's own tool, or of another tool the source publishes too, is written the same in both.
      if (target.startsWith('../') || published.list.tools.some((tool: { folder: string }) => target === tool.folder || target.startsWith(`${tool.folder}/`))) return null;
      const manifest = published.manifest as { package: string; paths: string[]; test_paths: string[] };
      if (!manifest.paths.includes(target) && !manifest.test_paths.includes(target)) {
        needed[published.list.test_folders.includes(path.split('/')[0]) ? 'test_paths' : 'paths'].add(target);
      }
      return `${manifest.package}/${target}`;
    };
    for (const path of selected) {
      if (!carried(path) || unsupported.some(other => !other || other === path || path.startsWith(other + '/') || other.startsWith(path + '/'))) {
        conflicts.push(path);
        continue;
      }
      const raw = original.get(path);
      const local = one.project.get(path);
      const head = current.get(path);
      const projected = raw ? placedAs(path, raw.bytes) : null;
      // A published copy records the projected files it started from; any other copy, the source files.
      if (raw && fileDigest(published ? projected ?? raw.bytes : raw.bytes) !== baseDigests[path]) {
        conflicts.push(path);
        continue;
      }
      let intent = local;
      const pairs = raw && projected && !projected.equals(raw.bytes) ? { projected, raw: raw.bytes } : null;
      if (pairs && fileDigest(pairs.projected) !== (published ? baseDigests[path] : line.projected_files![path])) { conflicts.push(path); continue; }
      // A file the copy's words write (its source's were rewritten, or it is a published copy's file of a projected kind) goes
      // back in the source's words, and is proposed only when those words, put in the copy's words again, are the copy's file.
      if (local && (pairs || placedAs(path, local.bytes) !== null)) {
        const back = pairs && local.bytes.equals(pairs.projected) ? pairs.raw : inSourceWords(local.bytes, pairs, outsideOf(path));
        const stripped = back ? { ok: true as const, bytes: back } : pairs ? mergeText(local.bytes, pairs.projected, pairs.raw, path) : null;
        if (!stripped?.ok) { conflicts.push(path); continue; }
        const bytes = Buffer.from(stripped.bytes);
        let again: Buffer | null;
        try { again = placedAs(path, bytes); } catch { again = null; }
        if (!(again ?? bytes).equals(local.bytes)) { conflicts.push(path); continue; }
        intent = { bytes, executable: local.executable };
      }
      if (intent && isCode(path) && intent.bytes.includes(importRoot)) {
        const sourceImports = new Set((raw ? requestsIn(raw.bytes.toString('utf8')) : []).map(request => request.specifier));
        if (requestsIn(intent.bytes.toString('utf8')).some(request => request.specifier.startsWith(importRoot) && !sourceImports.has(request.specifier))) {
          conflicts.push(path);
          continue;
        }
      }
      const proposed = rebasedFile(intent, raw, head, path);
      if (proposed === false) {
        conflicts.push(path);
        continue;
      }
      if (!sameFile(proposed, head)) changes.set(path, proposed);
    }
    if (conflicts.length) return { state: 'conflict', paths: conflicts };
    if (needed.paths.size || needed.test_paths.size) {
      const kept = current.get('workshop-imports.json');
      if (!kept) return { state: 'conflict', paths: ['workshop-imports.json'] };
      const manifest = JSON.parse(kept.bytes.toString('utf8')) as { paths: string[]; test_paths: string[] };
      for (const key of ['paths', 'test_paths'] as const) {
        for (const one of [...needed[key]].sort()) if (!manifest.paths.includes(one) && !manifest.test_paths.includes(one)) manifest[key].push(one);
      }
      changes.set('workshop-imports.json', { bytes: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`), executable: kept.executable });
    }
    if (!changes.size) return { state: 'unchanged' };
    return publishProposal(source.dir, repo, origin.path, parent, changes, proposalScratch);
  });
}

/** A copy's file in its source's words: each request the copy's words wrote (a specifier of `pairs.projected` other than the
 *  one at the same place in `pairs.raw`) is spelled back as the source spells it, wherever the copy's file holds it, and any
 *  other request `outside` names a source spelling for (a published copy's new request of another Workshop file) is spelled
 *  that way. Null when the requests of the pair do not pair one to one, or one written request stands for two source
 *  requests. The caller checks that the answer, put in the copy's words again, is the copy's file, so an edit made beside a
 *  rewritten request goes back whole, where a three-way strip of the rewrite would refuse it as overlapping. */
function inSourceWords(local: Buffer, pairs: { projected: Buffer; raw: Buffer } | null, outside: (specifier: string) => string | null): Buffer | null {
  let written: string[];
  let spelled: string[];
  let held: Array<{ specifier: string; start: number; end: number }>;
  try {
    written = pairs ? requestsIn(pairs.projected.toString('utf8')).map((request: { specifier: string }) => request.specifier) : [];
    spelled = pairs ? requestsIn(pairs.raw.toString('utf8')).map((request: { specifier: string }) => request.specifier) : [];
    held = requestsIn(local.toString('utf8'));
  } catch {
    return null;
  }
  if (written.length !== spelled.length) return null;
  const back = new Map<string, string>();
  for (const [at, specifier] of written.entries()) {
    if (specifier === spelled[at]) continue;
    if (back.has(specifier) && back.get(specifier) !== spelled[at]) return null;
    back.set(specifier, spelled[at]);
  }
  const changes = held.flatMap(request => {
    const specifier = back.get(request.specifier) ?? (written.includes(request.specifier) ? null : outside(request.specifier));
    return specifier ? [{ start: request.start, end: request.end, specifier }] : [];
  });
  return Buffer.from(replaceRequests(local.toString('utf8'), changes));
}

function publishProposal(dir: string, repo: string, folder: string, parent: string,
  changes: Map<string, ProjectFile | undefined>, scratch: string): ProposalResult {
  const env = { ...gitEnv(), GIT_INDEX_FILE: join(scratch, 'proposal-index') };
  git(dir, ['read-tree', parent], { env });
  for (const [path, change] of changes) {
    const file = `${folder}/${path}`;
    if (!change) { git(dir, ['update-index', '--force-remove', '--', file], { env }); continue; }
    const blob = git(dir, ['hash-object', '-w', '--stdin'], { input: change.bytes });
    git(dir, ['update-index', '--add', '--cacheinfo', `${change.executable ? '100755' : '100644'},${blob},${file}`], { env });
  }
  const tree = git(dir, ['write-tree'], { env });
  const when = git(dir, ['log', '-1', '--format=%cI', parent]);
  const commit = git(dir, ['commit-tree', tree, '-p', parent, '-m', 'Propose changes to a copied tool'], {
    env: { ...env, ...SIGNER, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
  });
  const branch = `sync/proposal/${fileDigest(Buffer.from(commit))}`;
  const ref = `refs/heads/${branch}`;
  const expected = `${commit}\t${ref}`;
  const readBack = () => git(null, ['ls-remote', '--refs', '--', repo, ref]);
  const present = readBack();
  let created = false;
  if (!present) {
    try {
      // An empty lease allows creation only, even if another process races this push.
      const receipt = git(dir, ['push', '--porcelain', `--force-with-lease=${ref}:`, '--', repo, `${commit}:${ref}`]);
      const status = receipt.split('\n').find(row => row.split('\t')[1] === `${commit}:${ref}`)?.[0];
      if (status !== '*' && status !== '=') throw new GitRefused('Git did not report whether it created the proposal branch.');
      created = status === '*';
    } catch (error) {
      if (!(error instanceof GitRefused) || readBack() !== expected) throw error;
    }
  } else if (present !== expected) {
    throw new GitRefused('A different commit occupies the proposal branch.');
  }
  return { state: 'proposed', repo, base: parent, branch, commit, paths: [...changes.keys()], created };
}

async function main(): Promise<void> {
  const [state] = process.argv.slice(2);
  if (!state) throw new Error('Usage: node do-work/sync.ts STATE-FOLDER < input.json');
  const input = JSON.parse(readFileSync(0, 'utf8')) as Partial<ProposalInput & ApplyInput & PlanInput> & {
    op?: string; git_credential_name?: string;
    github_review_policy?: ReviewedGitHubPolicy & Pick<ProposalInput, 'source_repo' | 'source_branch'>;
  };
  // A local clone is read only from inside the state folder.
  if (input.clones !== undefined && (!Array.isArray(input.clones) || !input.clones.every(c => typeof c === 'string' && c.length > 0))) throw new Error('clones is a list of folder paths.');
  if (input.only !== undefined && (!Array.isArray(input.only) || !input.only.every(name => typeof name === 'string'))) throw new Error('only is a list of tool names.');
  const clones = (input.clones as string[] | undefined ?? []).map(clone => projectInGrant(state, clone));
  const where = { state, repo: input.repo as string, ...(input.branch !== undefined ? { branch: input.branch } : {}) };
  const perform = () => {
    if (input.op === 'plan') return plan({ ...where, only: input.only, fact: input.fact, clones, add_dependencies: input.add_dependencies, dependency_sources: input.dependency_sources, together: input.together, expand_paths: input.expand_paths });
    if (input.op === 'apply') return apply({ ...where, plan: input.plan as PlanResult, clones, share: input.share, take_upstream: input.take_upstream });
    if (input.op === 'propose') return propose({ ...where, tool: input.tool!, project_commit: input.project_commit!,
      source_repo: input.source_repo!, source_branch: input.source_branch!, paths: input.paths!, clones });
    if (input.op === 'propose-github-review') {
      const policy = input.github_review_policy;
      const selection = githubReviewedSelection(input.fact, policy);
      if (!policy || !selection || input.repo !== `https://github.com/${policy.project}.git`) {
        return { state: 'refused', said: 'The fact does not approve these paths for this repository and tool.' };
      }
      const { source_repo, source_branch } = policy;
      if (typeof source_repo !== 'string' || !source_repo || typeof source_branch !== 'string' || !source_branch ||
          (input.source_repo !== undefined && input.source_repo !== source_repo) ||
          (input.source_branch !== undefined && input.source_branch !== source_branch)) {
        return { state: 'refused', said: 'The review policy must name the exact source repository and branch.' };
      }
      return propose({ ...where, ...selection, source_repo, source_branch, clones });
    }
    throw new Error('op is plan, apply, propose or propose-github-review.');
  };
  let credential: string | undefined;
  if (input.git_credential_name) {
    try { credential = readFileSync(3, 'utf8'); }
    catch { throw new Error('The engine did not mount the named Git credential.'); }
  }
  const output = await (credential === undefined ? perform() : withGitAccess(credential, perform));
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { process.stdout.write(`${JSON.stringify({ error: String(error?.message ?? error) })}\n`); process.exitCode = 2; });
}
