// tools/add-a-tool-to-a-project/do-work/add.ts
//
// PURPOSE
//   tool:add-a-tool-to-a-project. Copies one tool folder, and every folder it needs, into a project, where the project
//   owns and edits it like any of its own code, at the place the project's own layout wants it. The pointer comes from a
//   registry (tools-in-this-registry.json: repo, folder, commit, files_blake3, paths) or is given directly as {repo,
//   path, commit}. The files are fetched at the pinned commit, their identity is checked against the pointer, they are
//   written as `<project>/<into>/<folder>/`, one line per folder (its place as `at`) is written in the project's record
//   where-each-tool-comes-from.json with a compare-and-set, and each new folder's own `prepare` command (DATA in its card)
//   is run in it. The record is wherever the project keeps its one record file (read-data/record.ts recordPlace, from git's
//   list of the project's files); a project with none is given one at `record_at`, else at its top. `into` defaults to the
//   record's folder. A needed folder the record already names is found at its recorded `at`.
//
//   node do-work/add.ts add GRANTED-FOLDER   < {"project", "tool", "from"?, "as"?, "into"?, "record_at"?, "prepare"?, "clones"?}
//     prints {"added", "already", "refused", "prepared", "not_prepared", "import_map", "import_names"} once; exits 1 when
//     anything was refused. import_map is the TypeScript paths entries that reach every recorded copy by its import name,
//     where it sits in the project: the record's folder + the line (read-data/import-names.mjs; kept/ui in a project
//     whose record is in kept/), never where it came from. import_names says what writeImportNames wrote.
//   node do-work/add.ts names GRANTED-FOLDER < {"project"}
//     writes the project's import names without adding anything (writeImportNames): once for a project whose code still
//     names its copies otherwise, e.g. by the source they came from.
//
// NON-NEGOTIABLE INVARIANTS
//   1. All or nothing: when any folder of the set is refused, no folder is placed and the record is not written.
//   2. A folder's identity is the content-identity owner's manifest identity of its files at the commit; a registry pointer
//      whose identity differs is refused (identity-mismatch) and nothing is written.
//   3. A folder the project already holds is never overwritten: the same pointer is `already`; an edited copy is refused
//      with the diff; another version from the same source is refused (that is a sync); another source under the same
//      name is refused (name-clash) unless the asked tool is given another folder name with `as`.
//   4. Needs are the tools a copy's own files import, read by the same parser as the rewrite (read-data/project-files.ts
//      foldersReached); nothing else is a need, and no pointer or card lists them. Every reached tool comes in the same
//      add; a reached tool the registry holds no pointer for is refused (not-in-registry). A copy that takes only some
//      files (a pointer's `paths`) needs only what those files reach. Needs that loop (A imports B, B imports A) copy each
//      folder once. The record line's needs_tools keeps what was read, for the closure and the sync.
//   5. What makes a folder ready (prepare) is DATA in the folder's card, run as words in the folder, never through a shell;
//      this file names no package ecosystem. Its outputs are never in the record: `files` holds only fetched files.
//   6. Writes stay inside the project, at each line's `at` and in the record's folder; the project must be inside the
//      granted folder; names and places never climb, are never absolute and never pass through a link (bad-place).
//   7. Each line's closure_blake3 is the manifest identity of {folder: files_blake3} over the folder and every folder it
//      reaches through needs_tools, so two computers holding the same closure announce the same identity.
//   8. A local clone named in `clones` (inside the granted folder) that already holds a pointer's commit is read instead
//      of the network (read-data/fetch-folder.ts); it is only read, and the files, their identity and the record are the
//      same bytes as a fetch gives.
//   9. The record holds no file path: a registry and a direct pointer's repo are recorded by an address every computer
//      can reach (read-data/registry.ts `addressOf`: a local folder is recorded as its git origin address, and one with
//      none is refused bad-from), and each folder's locator is its `at`, relative to the project's top.
//  11. After every add the project's import names are written (writeImportNames): the record's import map into the
//      project's TypeScript settings (tsconfig.json at its top), and every request of a copy under another name by the
//      map's name, with no old name kept as an alias. A copy's baseline is reprojected from verified source bytes by the
//      one rule (projectModule), so source requests retain that rule's meaning and projected_files names the new baseline;
//      the project's own code is written by renameRequests. A
//      customer's edits remain edits: the same parsed import-name replacement is applied to the customer's current
//      bytes only after it reproduces the verified source baseline's new projection. An unavailable, wrong or ambiguous
//      baseline refuses the whole names step, retaining the old aliases. Fetching, parsing and staging finish before
//      placement; the existing record lock guards a recheck of the observed files and record. Failed placement rolls
//      back this run's replacements without overwriting a later editor's change.
//  10. Every copied file is written as it belongs in the project (read-data/project-files.ts projectModule): a request of
//      another tool is written by its import name, so a copy works wherever each copy is placed. A copy whose file reaches a
//      tool with no record line (in the record or in this add) is refused (import-reaches-no-copy, naming missing_tool) and
//      nothing is written. A request that names a file the reached tool's copy does not hold (found as a bundler finds it)
//      is refused (import-target-missing, naming each missing file), never a crash. A rewritten file's digest is kept in
//      projected_files, so a fresh copy is never an edited one.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fileDigest, identityOfDigests } from '../../content-identity/read-data/manifest.mjs';
import { canonicalJson } from '../../content-identity/read-data/identity.mjs';
import { BadFrom, TOOL_NAME, addressOf, isInsidePath, isSourcePath, isReachableAddress, readRegistry, type Hex64, type Registry } from '../read-data/registry.ts';
import { FetchedCommit, GitRefused, NotAtCommit, type Fetched } from '../read-data/fetch-folder.ts';
import { BadCard, cardFacts } from '../read-data/card.ts';
import { BadPlace, RECORD_FILE, RecordChanged, importMapOf, importRootOf, moduleRequestsOf, placeOf, readProjectRecord, recordPlace, renamesOf, settingsWithImportMap, writeProjectRecord, type FromWhere, type ModuleRequests, type RecordFile, type ToolRecord } from '../read-data/record.ts';
import { unifiedDiff } from '../read-data/diff-text.ts';
import { copyOf, foldersReached, localSourceFoldersReached, isTestFile, missingTargets, needName, projectCopy, projectModule, renameRequests, testReach } from '../read-data/project-files.ts';
import { isCode } from '../../move-code-between-trees/read-data/imports.mjs';
import { gitEnv, runGit } from '../read-data/git-access.ts';

/** The address a record keeps for a pointer's repository: as given when it is one every computer can reach, a local folder's git
 *  origin address when it has one, else as given (a line whose source is no reachable address keeps no `source`). */
const recordedAddress = (repo: string): string => {
  if (isReachableAddress(repo)) return repo;
  try { return addressOf(repo); } catch (error) { if (error instanceof BadFrom) return repo; throw error; }
};

export type Direct = { repo: string; path: string; commit: string; paths?: string[] };
export type AddInput = { project: string; tool: string; from?: string | Direct; as?: string; into?: string; record_at?: string; module_requests?: ModuleRequests; prepare?: boolean; clones?: string[] };
export type Why = 'edited-copy' | 'other-version-present' | 'name-clash' | 'not-in-registry' | 'tool-not-found-at-commit'
  | 'identity-mismatch' | 'record-changed-meanwhile' | 'bad-from' | 'bad-card' | 'fetch-refused' | 'bad-place'
  | 'import-reaches-no-copy' | 'import-target-missing';
/** missing_tool: for import-reaches-no-copy, the tool a copied file imports that the project has no copy of.
 *  missing_files: for import-target-missing, each path a copied file imports that its tool's copy does not hold. */
export type Refusal = { tool: string; why: Why; said: string; diff?: string; missing_tool?: string; missing_files?: string[] };
/** A test file the copy did not take, and the first request of its (as written in the file) that reaches nothing the project holds. */
export type LeftOut = { tool: string; file: string; import: string };
export type Added = { tool: string; commit: string; files: number; files_blake3: Hex64; closure_blake3: Hex64 };
export type AddOutput = { added: Added[]; already: string[]; refused: Refusal[]; prepared: string[]; not_prepared: Array<{ tool: string; said: string }>;
  /** Every test file of a new copy that stays out because something it imports is not in the closure, each with that import. */
  tests_left_out: LeftOut[];
  /** When nothing was refused: the TypeScript paths entries for every recorded copy (read-data/record.ts importMapOf). */
  import_map?: Record<string, string[]>;
  /** When nothing was refused: what writeImportNames wrote. */
  import_names?: ImportNames };
/** The settings file the import map was written into (null when the project has no tsconfig.json at its top, or it is not
 *  plain JSON) and the project files whose requests of a copy were written by a new name. */
export type ImportNames = { settings: string | null; renamed: string[]; left: string[] };

/** No names were installed: the old resolver remains usable until the named baseline or conflict is corrected. */
export class ImportNamesRefused extends Error {
  readonly left: string[];
  constructor(left: string[], reason: string) {
    super(`Import names were not written: ${reason} (${left.join(', ')}).`);
    this.left = left;
  }
}

// One folder of the set being added: where it comes from and, when it is new, its fetched files and card facts.
type Wanted = { folder: string; from: Exclude<FromWhere, 'made-here'>; repo: string; path: string; commit: string;
  files_blake3: Hex64 | null; paths?: string[] };
type Member = { folder: string; at: string; from: Exclude<FromWhere, 'made-here'>; source: { repo: string; path: string }; commit: string; files_blake3: Hex64; needs: string[];
  source_files_blake3?: Hex64;
  selectedSource?: { repo: string; path: string; commit: string };
  fetched: Fetched | null; prepare: string[] | null };

const COMMIT = /^[0-9a-f]{40}$/;
const sameFrom = (a: FromWhere | undefined, b: FromWhere): boolean => a !== undefined && canonicalJson(a) === canonicalJson(b);
const sameDirectSource = (a: FromWhere | undefined, b: FromWhere): boolean =>
  typeof a === 'object' && 'repo' in a && typeof b === 'object' && 'repo' in b && a.repo === b.repo && a.path === b.path && canonicalJson(a.paths ?? null) === canonicalJson(b.paths ?? null);

/** True when every file the record line names is on disk with the digest it names. */
function unedited(folder: string, line: ToolRecord): boolean {
  return Object.entries(line.files ?? {}).every(([path, digest]) => {
    const at = join(folder, path);
    if (!existsSync(at)) return false;
    const stat = lstatSync(at);
    return stat.isFile() && (line.executable_files === undefined || Boolean(stat.mode & 0o111) === line.executable_files.includes(path)) &&
      fileDigest(readFileSync(at)) === (line.projected_files?.[path] ?? digest);
  });
}

/** Only for rollback of a fresh, not-yet-prepared copy: no later file, directory, link, mode or byte change may be lost. */
function unchangedFreshFolder(folder: string, line: ToolRecord): boolean {
  const files = new Set(Object.keys(line.files ?? {}));
  const directories = new Set<string>();
  for (const file of files) {
    const parts = file.split('/');
    for (let count = 1; count < parts.length; count++) directories.add(parts.slice(0, count).join('/'));
  }
  let seen = 0;
  const visit = (inside: string): boolean => readdirSync(join(folder, inside), { withFileTypes: true }).every(entry => {
    const path = posix.join(inside, entry.name);
    if (entry.isDirectory()) return directories.has(path) && visit(path);
    if (!entry.isFile() || !files.has(path)) return false;
    const file = join(folder, path);
    seen++;
    return fileDigest(readFileSync(file)) === (line.projected_files?.[path] ?? line.files![path])
      && Boolean(lstatSync(file).mode & 0o111) === (line.executable_files ?? []).includes(path);
  });
  try { return lstatSync(folder).isDirectory() && visit('') && seen === files.size; } catch { return false; }
}

/** Writes fetched files under `into`, executable bits kept. */
function writeFolder(into: string, files: Fetched['files']): void {
  for (const [path, bytes, executable] of files) {
    const at = join(into, ...path.split('/'));
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, bytes);
    if (executable) chmodSync(at, 0o755);
  }
}

/** The folders reachable from `start` through needs, `start` included. */
function reach(start: string, needsOf: Map<string, string[]>): string[] {
  const seen = new Set<string>();
  const walk = (folder: string): void => {
    if (seen.has(folder)) return;
    seen.add(folder);
    for (const need of needsOf.get(folder) ?? []) walk(need);
  };
  walk(start);
  return [...seen];
}

/** Needs first, then the folder: the order prepare runs in (a loop is broken where it is first met). */
function needsFirst(start: string, needsOf: Map<string, string[]>): string[] {
  const order: string[] = [];
  const seen = new Set<string>();
  const walk = (folder: string): void => {
    if (seen.has(folder)) return;
    seen.add(folder);
    for (const need of needsOf.get(folder) ?? []) walk(need);
    order.push(folder);
  };
  walk(start);
  return order;
}

const refusedOnly = (refused: Refusal[], already: string[] = []): AddOutput => ({ added: [], already, refused, prepared: [], not_prepared: [], tests_left_out: [] });

/** Refused when a place's folders, as far as they exist, hold a link or a file: a copy is never written through one. */
function noLinkOnTheWay(project: string, place: string): void {
  let at = project;
  for (const part of place.split('/').filter(Boolean)) {
    at = join(at, part);
    if (!existsSync(at) && !lstatExists(at)) return;
    const stat = lstatSync(at);
    if (stat.isSymbolicLink()) throw new BadPlace(`${place} passes through the link ${relative(project, at)}; a copy is never written through one.`);
    if (!stat.isDirectory()) throw new BadPlace(`${place} passes through the file ${relative(project, at)}.`);
  }
}
const lstatExists = (at: string): boolean => { try { lstatSync(at); return true; } catch { return false; } };

/** The pointer of the asked tool, and how its needs are found: through the registry, or beside it in the same commit. */
async function rootOf(input: AddInput, record: RecordFile, clones: string[]): Promise<{ registry: Registry | null; root: Wanted } | Refusal> {
  const folder = input.as ?? input.tool;
  if (input.from !== null && typeof input.from === 'object') {
    const { repo, path, commit, paths } = input.from;
    if (typeof repo !== 'string' || !repo || !isSourcePath(path) || typeof commit !== 'string' || !COMMIT.test(commit)) {
      return { tool: input.tool, why: 'bad-from', said: 'A direct from is {repo, path, commit}: a repo, a path inside it (or . for its root) and a full 40-hex commit.' };
    }
    if (paths !== undefined && (!Array.isArray(paths) || paths.length === 0 || !paths.every(p => isInsidePath(p) && !p.includes('\0')) || new Set(paths).size !== paths.length)) {
      return { tool: input.tool, why: 'bad-from', said: 'Direct paths must be distinct relative file paths inside the source folder.' };
    }
    const selection = paths === undefined ? {} : { paths: [...paths].sort() };
    // The record keeps an address every computer can reach (a local repo folder is recorded as its origin address); the
    // files are still read from the repo as given.
    let recorded: string;
    try { recorded = addressOf(repo); } catch (error) {
      if (error instanceof BadFrom) return { tool: input.tool, why: 'bad-from', said: error.message };
      throw error;
    }
    return { registry: null, root: { folder, from: { repo: recorded, path, commit, ...selection }, repo, path, commit, ...selection, files_blake3: null } };
  }
  const address = input.from ?? record.registry;
  if (typeof address !== 'string') return { tool: input.tool, why: 'bad-from', said: 'No from was given and the project record names no registry.' };
  let registry: Registry;
  try { registry = await readRegistry(address, clones); } catch (error) {
    if (error instanceof BadFrom) return { tool: input.tool, why: 'bad-from', said: error.message };
    throw error;
  }
  const pointer = registry.tools[input.tool];
  if (!pointer) return { tool: input.tool, why: 'not-in-registry', said: `${registry.address} holds no tool ${input.tool}.` };
  return { registry, root: wantedFromRegistry(registry, input.tool, folder) };
}

/** The tools the source folders a copy's files import name: in the registry, its pointer of that repository and folder
 *  (the one named as the folder when two are); beside a direct pointer, the sibling folder of the same commit. A folder
 *  the registry holds no pointer for is refused (not-in-registry), naming it. */
function toolsImported(registry: Registry | null, wanted: Wanted, folders: string[]): { needs: string[] } | Refusal {
  if (!registry) return { needs: folders.map(needName) };
  const needs: string[] = [];
  for (const folder of folders) {
    const pointing = Object.entries(registry.tools).filter(([, p]) => p.repo === wanted.repo && p.path === folder).map(([name]) => name);
    const name = pointing.includes(needName(folder)) ? needName(folder) : pointing.length === 1 ? pointing[0] : undefined;
    if (name === undefined) {
      return { tool: wanted.folder, why: 'not-in-registry', said: `${wanted.folder}'s files import ${folder}, which ${registry.address} holds ${pointing.length ? `${pointing.length} pointers to (${pointing.join(', ')})` : 'no pointer to'}.` };
    }
    if (name !== wanted.folder) needs.push(name);
  }
  return { needs: [...new Set(needs)].sort() };
}

const wantedFromRegistry = (registry: Registry, name: string, folder: string): Wanted => {
  const p = registry.tools[name];
  return { folder, from: { registry: registry.address, tool: name }, repo: p.repo, path: p.path, commit: p.commit,
    files_blake3: p.files_blake3, ...(p.paths ? { paths: p.paths } : {}) };
};

/** Adds the asked tool and every folder it needs to the project. See the invariants above. */
export async function add(input: AddInput, { reuseHeldDependencies = false } = {}): Promise<AddOutput> {
  if (typeof input.tool !== 'string' || !TOOL_NAME.test(input.tool)) return refusedOnly([{ tool: String(input.tool), why: 'bad-from', said: 'tool is not a tool name (a-z, 0-9 and -).' }]);
  if (input.as !== undefined && (typeof input.as !== 'string' || !TOOL_NAME.test(input.as))) return refusedOnly([{ tool: input.tool, why: 'bad-from', said: 'as is not a folder name (a-z, 0-9 and -).' }]);
  if (input.clones !== undefined && (!Array.isArray(input.clones) || !input.clones.every(c => typeof c === 'string' && c.length > 0))) return refusedOnly([{ tool: input.tool, why: 'bad-from', said: 'clones is a list of folder paths.' }]);
  const missingClone = (input.clones ?? []).find(clone => !existsSync(clone) || !lstatSync(realpathSync(clone)).isDirectory());
  if (missingClone !== undefined) return refusedOnly([{ tool: input.tool, why: 'bad-from', said: `The clone ${missingClone} is not a folder.` }]);
  const clones = (input.clones ?? []).map(clone => realpathSync(clone));
  const project = realpathSync(input.project);
  if (!lstatSync(project).isDirectory()) throw new Error(`${project} is not a folder.`);
  // Where the record is (the project's one record file, else record_at, else the project's top) and where new copies go.
  let recordAt: string;
  let into: string;
  try {
    const found = recordPlace(project);
    const asked = input.record_at === undefined ? undefined : placeOf(input.record_at, 'record_at');
    if (found !== null && asked !== undefined && asked !== found) {
      throw new BadPlace(`The project's record is in ${found || 'its top folder'}; record_at names ${asked || 'its top folder'}.`);
    }
    recordAt = found ?? asked ?? '';
    into = input.into === undefined ? recordAt : placeOf(input.into, 'into');
    noLinkOnTheWay(project, recordAt);
    noLinkOnTheWay(project, into);
  } catch (error) {
    if (error instanceof BadPlace) return refusedOnly([{ tool: input.tool, why: 'bad-place', said: error.message }]);
    throw error;
  }
  const recordFolder = join(project, recordAt);
  let held: ReturnType<typeof readProjectRecord>;
  try { held = readProjectRecord(recordFolder); } catch (error) {
    if (error instanceof BadPlace) return refusedOnly([{ tool: input.tool, why: 'bad-place', said: error.message }]);
    throw error;
  }
  if (input.module_requests !== undefined && input.module_requests !== 'names' && input.module_requests !== 'relative') {
    return refusedOnly([{ tool: input.tool, why: 'bad-place', said: 'module_requests is names or relative.' }]);
  }
  const { expected } = held;
  if (expected !== 'absent' && input.module_requests !== undefined && input.module_requests !== moduleRequestsOf(held.record)) {
    return refusedOnly([{ tool: input.tool, why: 'bad-place', said: `The project already records ${moduleRequestsOf(held.record)} module_requests; changing the projection requires a reviewed migration, not another add.` }]);
  }
  const record: RecordFile = { ...held.record, ...(input.module_requests !== undefined ? { module_requests: input.module_requests } : {}) };
  const moduleRequests = moduleRequestsOf(record);
  for (const [name, line] of Object.entries(record.tools)) {
    try { placeOf(line.at, `The record line ${name}'s at`); } catch (error) {
      if (error instanceof BadPlace) return refusedOnly([{ tool: name, why: 'bad-place', said: `${error.message} Every line names where its copy lives.` }]);
      throw error;
    }
  }
  const rooted = await rootOf(input, record, clones);
  if ('why' in rooted) return refusedOnly([rooted]);
  const { registry, root } = rooted;

  const madeRecordFolder = !existsSync(recordFolder);
  mkdirSync(recordFolder, { recursive: true });
  const staging = join(recordFolder, `.adding-${process.pid}-${Date.now()}`);
  mkdirSync(staging);
  let placed = false;
  let retainRecovery = false;
  try {
    const refused: Refusal[] = [];
    const already: string[] = [];
    const members = new Map<string, Member>();
    const fromOf = new Map<string, Wanted['from']>();
    const commits = new Map<string, FetchedCommit>();
    // The source folder (`tools/<name>`, or `tools/<file>` of a loose file) each need was read from.
    const sourceOf = new Map<string, string>();
    const commitOf = (repo: string, commit: string): FetchedCommit => {
      const key = `${repo}\n${commit}`;
      if (!commits.has(key)) commits.set(key, new FetchedCommit(staging, repo, commit, commits.size, clones));
      return commits.get(key)!;
    };
    const fetchFolder = (wanted: Wanted): Fetched => commitOf(wanted.repo, wanted.commit).folder(wanted.path, wanted.paths);
    const queue: Wanted[] = [root];
    while (queue.length) {
      const wanted = queue.shift()!;
      const seen = fromOf.get(wanted.folder);
      if (seen) {
        if (!sameFrom(seen, wanted.from)) refused.push({ tool: wanted.folder, why: 'name-clash', said: `Two folders of this add are both named ${wanted.folder}.` });
        continue;
      }
      fromOf.set(wanted.folder, wanted.from);
      const line = record.tools[wanted.folder];
      const source = { repo: 'repo' in wanted.from ? wanted.from.repo : recordedAddress(wanted.repo), path: wanted.path };
      const at = line ? line.at : posix.join(into || '.', wanted.folder);
      const here = join(project, at);
      let needs: string[] = [];
      const localNeeds = new Map<string, string>();
      if (line && (sameFrom(line.from, wanted.from) || (wanted !== root && sameDirectSource(line.from, wanted.from)))) {
        // A registry entry is a name, not a source location. Identical bytes at a
        // different repository or path cannot stand in for the old source's provenance:
        // an existing copy still names the source and commit it was taken from.
        // Its change of source belongs to the existing synchronization owner.
        if (line.source && (line.source.repo !== source.repo || line.source.path !== source.path)) {
          refused.push({ tool: wanted.folder, why: 'other-version-present', said: `${here} names a different source location; changing its source is a sync (tool:offer-changes-between-a-copied-tool-and-its-source).` });
          continue;
        }
        // A sync stages missing dependencies in its private checkout before it merges the existing copy.
        // These dependencies keep their receipts and bytes. The requested import targets are checked below.
        const held = reuseHeldDependencies && wanted !== root && line.synced &&
          Boolean(line.files && line.copied_at_commit && COMMIT.test(line.copied_at_commit) &&
            identityOfDigests(line.files) === line.copied_at_files_blake3);
        let same = held || (wanted.files_blake3 === null ? line.copied_at_commit === wanted.commit : (line.source_files_blake3 ?? line.copied_at_files_blake3) === wanted.files_blake3);
        const clean = held || unedited(here, line);
        // Adding a new tool does not upgrade a dependency the project already maintains. A later source commit may
        // still hold exactly the same runtime files. Reuse that clean copy only after checking its whole non-test file
        // set against the fetched source, its source location and its trustworthy baseline; otherwise it needs a sync.
        // A byte digest deliberately does not include Git's executable bit. At a
        // different commit, verify the retained execution modes as well as bytes
        // before reusing a copy; otherwise a newly executable file (or a removed
        // executable bit) would silently keep the old runtime behavior.
        const verifyModes = same && line.copied_at_commit !== wanted.commit;
        // For a legacy record at the exact same revision, the pinned tree is
        // also its original mode baseline. Check it without rewriting the record.
        const recoverModes = same && line.copied_at_commit === wanted.commit && line.executable_files === undefined;
        const compatibleDependency = !same && wanted !== root && line.synced && line.files && line.copied_at_files_blake3
          && identityOfDigests(line.files) === line.copied_at_files_blake3
          && line.source?.repo === source.repo && line.source?.path === source.path;
        if (!held && clean && (verifyModes || compatibleDependency || recoverModes)) {
          let fetched: Fetched;
          try { fetched = fetchFolder(wanted); } catch (error) { refused.push(fetchRefusal(wanted.folder, error)); continue; }
          if (wanted.files_blake3 !== null && fetched.files_blake3 !== wanted.files_blake3) {
            refused.push({ tool: wanted.folder, why: 'identity-mismatch', said: `The files at ${wanted.commit} have identity ${fetched.files_blake3}, not the pointer's ${wanted.files_blake3}.` });
            continue;
          }
          const runtime = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).filter(([path]) => !isTestFile(path)));
          if (!same) same = canonicalJson(runtime(line.files!)) === canonicalJson(runtime(fetched.digests));
          if (same) {
            const modes = new Map(fetched.files.map(([path, , executable]) => [path, executable]));
            const retained = Object.keys(line.files ?? {}).filter(path => recoverModes || wanted === root || !isTestFile(path));
            if (recoverModes) {
              // The original bytes must still be the bytes named by the record.
              // Compare every retained file, including its executable bit, with
              // the original pinned tree, not with a newer candidate's modes.
              same = line.files !== undefined && identityOfDigests(line.files) === line.copied_at_files_blake3 &&
                retained.every(path => fetched.digests[path] === line.files![path] && modes.has(path));
              if (same && retained.some(path => modes.get(path) !== Boolean(lstatSync(join(here, path)).mode & 0o111))) {
                refused.push({ tool: wanted.folder, why: 'edited-copy', said: `${here} has an execution mode different from its pinned original; nothing was written.` });
                continue;
              }
            } else {
              // Across revisions a legacy record needs the existing sync owner
              // to recover its original modes; the new tree is not that baseline.
              same = line.files !== undefined && line.executable_files !== undefined &&
                retained.every(path => modes.get(path) === line.executable_files!.includes(path));
            }
          }
        }
        if (same && clean) {
          already.push(wanted.folder);
          members.set(wanted.folder, { folder: wanted.folder, at, from: wanted.from, source, commit: line.copied_at_commit!, files_blake3: line.copied_at_files_blake3!,
            needs: line.needs_tools ?? [], fetched: null, prepare: null,
            ...(wanted.paths || (typeof line.from === 'object' && 'repo' in line.from && line.from.paths)
              ? { selectedSource: { repo: wanted.repo, path: wanted.path, commit: line.copied_at_commit! } } : {}) });
          needs = line.needs_tools ?? [];
        } else if (!clean) {
          let fetched: Fetched;
          try { fetched = fetchFolder(wanted); } catch (error) { refused.push(fetchRefusal(wanted.folder, error)); continue; }
          const compare = join(staging, 'pointer', wanted.folder);
          writeFolder(compare, fetched.files);
          const paths = [...new Set([...Object.keys(line.files ?? {}), ...Object.keys(fetched.digests)])].sort();
          refused.push({ tool: wanted.folder, why: 'edited-copy', said: `${here} was edited after it was copied; nothing was written.`, diff: unifiedDiff(compare, here, paths) });
          continue;
        } else {
          refused.push({ tool: wanted.folder, why: 'other-version-present', said: `${here} holds another version from the same source; moving it is a sync (tool:offer-changes-between-a-copied-tool-and-its-source).` });
          continue;
        }
      } else if (line || existsSync(here)) {
        const hint = wanted === root ? ' Give as to add it under another folder name.' : '';
        refused.push({ tool: wanted.folder, why: 'name-clash', said: `${here} is already ${line ? `another source's folder (${canonicalJson(line.from)})` : 'a folder the record does not name'}.${hint}` });
        continue;
      } else {
        let fetched: Fetched;
        try { fetched = fetchFolder(wanted); } catch (error) { refused.push(fetchRefusal(wanted.folder, error)); continue; }
        if (wanted.files_blake3 !== null && fetched.files_blake3 !== wanted.files_blake3) {
          refused.push({ tool: wanted.folder, why: 'identity-mismatch', said: `The files at ${wanted.commit} have identity ${fetched.files_blake3}, not the pointer's ${wanted.files_blake3}.` });
          continue;
        }
        let card;
        try { card = cardFacts(wanted.path, new Map(fetched.files.map(([path, bytes]) => [path, bytes]))); } catch (error) {
          if (error instanceof BadCard) { refused.push({ tool: wanted.folder, why: 'bad-card', said: error.message }); continue; }
          throw error;
        }
        // Source-local manifest edges are facts of this exact commit, not a second
        // registry selection. Other tool imports retain their normal registry semantics.
        const runtime = fetched.files.filter(([path]) => !isTestFile(path));
        const reachedFolders = foldersReached(runtime, wanted.path, fetched.imports);
        const localFolders = new Set(localSourceFoldersReached(runtime, wanted.path, fetched.imports));
        for (const folder of reachedFolders) sourceOf.set(needName(folder), folder);
        const reached = toolsImported(registry, wanted, reachedFolders.filter(folder => !localFolders.has(folder)));
        if ('why' in reached) { refused.push(reached); continue; }
        let invalidLocal = false;
        for (const folder of localFolders) {
          // An existing exact registry alias is useful as a name, but a source-local
          // reference still selects the source commit that contains the reference.
          const exact = registry ? Object.entries(registry.tools).filter(([, pointer]) =>
            pointer.repo === wanted.repo && pointer.path === folder && pointer.commit === wanted.commit) : [];
          const natural = needName(folder);
          const name = exact.some(([n]) => n === natural) ? natural : exact.length === 1 ? exact[0][0] : natural;
          if (!TOOL_NAME.test(name) || (localNeeds.has(name) && localNeeds.get(name) !== folder) ||
              (name === wanted.folder && wanted.path !== folder) ||
              (reached.needs.includes(name) && (registry ? registry.tools[name]?.path !== folder : reachedFolders.some(other => !localFolders.has(other) && needName(other) === name && other !== folder)))) {
            refused.push({tool:wanted.folder,why:'name-clash',said:'The source dependency ' + folder + ' cannot be recorded unambiguously as ' + name + '.'});
            invalidLocal = true; continue;
          }
          localNeeds.set(name, folder);
        }
        if (invalidLocal) continue;
        needs = [...new Set([...reached.needs, ...localNeeds.keys()])].sort();
        members.set(wanted.folder, { folder: wanted.folder, at, from: wanted.from, source, commit: wanted.commit, files_blake3: fetched.files_blake3, needs, fetched, prepare: card.prepare, ...(wanted.paths ? { selectedSource: { repo: wanted.repo, path: wanted.path, commit: wanted.commit } } : {}) });
      }
      for (const need of needs) {
        const recorded = 'repo' in wanted.from ? wanted.from.repo : recordedAddress(wanted.repo);
        const lineFrom = record.tools[need]?.from;
        const localPath = localNeeds.get(need) ??
          (registry && members.get(wanted.folder)?.fetched === null && lineFrom && typeof lineFrom === 'object' && 'repo' in lineFrom && lineFrom.repo === recorded
            ? lineFrom.path : undefined);
        if (localPath !== undefined) {
          // The requesting commit pins a source-local dependency. An identical registry
          // pointer can supply its name, not its future source selection: a later registry
          // update must not change the dependency of an unchanged parent. Keep the legacy
          // representation only for a copy already recorded through that exact pointer.
          const pointer = registry?.tools[need];
          const exactPointer = pointer && pointer.repo === wanted.repo && pointer.path === localPath &&
            pointer.commit === wanted.commit ? pointer : undefined;
          if (exactPointer && lineFrom && typeof lineFrom === 'object' && 'registry' in lineFrom &&
              lineFrom.registry === registry!.address && lineFrom.tool === need) {
            queue.push(wantedFromRegistry(registry!, need, need)); continue;
          }
          // A fresh source-local copy must not discard an exact pointer's selected
          // paths or digest. Retain its immutable selection, not the moving alias.
          const pinnedSelection = lineFrom === undefined ? exactPointer : undefined;
          const paths = lineFrom && typeof lineFrom === 'object' && 'repo' in lineFrom &&
            lineFrom.repo === recorded && lineFrom.path === localPath ? lineFrom.paths : pinnedSelection?.paths;
          queue.push({folder:need,from:{repo:recorded,path:localPath,commit:wanted.commit,...(paths ? {paths} : {})},
            repo:wanted.repo,path:localPath,commit:wanted.commit,paths,files_blake3:pinnedSelection?.files_blake3 ?? null});
          continue;
        }
        if (registry) {
          if (!registry.tools[need]) { refused.push({ tool: need, why: 'not-in-registry', said: `${wanted.folder} needs ${need}, which ${registry.address} does not hold.` }); continue; }
          queue.push(wantedFromRegistry(registry, need, need));
        } else {
          const lineFrom = record.tools[need]?.from;
          const path = sourceOf.get(need) ?? (lineFrom !== undefined && typeof lineFrom === 'object' && 'path' in lineFrom ? lineFrom.path : posix.join(posix.dirname(wanted.path), need));
          // A sibling is recorded by the address its asked folder is (the record keeps no local path), and is read from the repo as given.
          const recorded = 'repo' in wanted.from ? wanted.from.repo : wanted.repo;
          // The project already chose which files of this same dependency it keeps. Preserve that selection;
          // missingTargets below still refuses a new importer that reaches an unselected file.
          const paths = lineFrom !== undefined && typeof lineFrom === 'object' && 'repo' in lineFrom
            && lineFrom.repo === recorded && lineFrom.path === path ? lineFrom.paths : undefined;
          queue.push({ folder: need, from: { repo: recorded, path, commit: wanted.commit, ...(paths ? { paths } : {}) },
            repo: wanted.repo, path, commit: wanted.commit, paths, files_blake3: null });
        }
      }
    }
    if (refused.length) return refusedOnly(refused, already);

    const needsOf = new Map([...members.values()].map(member => [member.folder, member.needs]));
    const closureOf = (folder: string): Hex64 => identityOfDigests(reach(folder, needsOf).map((f): [string, string] => [f, members.get(f)!.files_blake3]));
    const fresh = [...members.values()].filter(member => member.fetched !== null);
    if (fresh.length === 0) return { added: [], already, refused: [], prepared: [], not_prepared: [], tests_left_out: [], import_map: importMapOf(record, recordAt), import_names: await writeImportNames(project, recordAt, clones) };

    const lines: Record<string, ToolRecord> = {};
    // Where each recorded copy actually came from. A registry pointer may have moved since a held
    // copy was installed; the incoming location is not a valid projection target until that copy is synchronized.
    // Older records without source provenance retain their existing direct/registry fallback.
    const known = new Map(Object.entries(record.tools).flatMap(([name, line]) => {
      const pointer = typeof line.from === 'object' && 'registry' in line.from && registry?.address === line.from.registry ? registry.tools[line.from.tool] : undefined;
      const source = line.source ?? (typeof line.from === 'object' && 'repo' in line.from ? line.from : pointer ? { repo: recordedAddress(pointer.repo), path: pointer.path } : undefined);
      return source ? [[name, { at: line.at, source }] as const] : [];
    }));
    for (const member of members.values()) known.set(member.folder, member);
    // Evidence belongs to the actual destination copy, not merely its source folder: aliases can retain different selections.
    // Use the same repository-scoped copy selection as projection; a copy's own requests always use its own files.
    const placesFor = (repo: string) => [...known].filter(([, item]) => item.source.repo === repo)
      .map(([name, item]) => ({ name, at: item.at, source: item.source.path }));
    const selectedName = (member: Member, folder: string) => folder === member.source.path ? member.folder
      : copyOf(folder, placesFor(member.source.repo))?.name;
    const holds = new Map<string, Set<string>>();
    const heldBy = (member: Member, folder: string) => holds.get(selectedName(member, folder) ?? '') ?? null;
    for (const [name, item] of known) {
      const member = members.get(name);
      const files = member?.fetched ? Object.keys(member.fetched.digests) : Object.keys(record.tools[name]?.files ?? {});
      const present = reuseHeldDependencies && !member?.fetched
        ? files.filter(path => isInsidePath(path) && lstatSync(join(project, item.at, path), { throwIfNoEntry: false })?.isFile())
        : files;
      holds.set(name, new Set(present));
    }
    // A test file comes in only when everything it imports, code or data, is in the closure. Leaving one out can leave out another
    // (it imports the first), so this runs until no test changes.
    const testsLeftOut: LeftOut[] = [];
    const everything = new Map(fresh.map(member => [member.folder, new Set(member.fetched!.files.map(([path]) => path))]));
    for (let changed = true; changed;) {
      changed = false;
      for (const member of fresh) {
        const kept = holds.get(member.folder)!;
        for (const [file, bytes] of member.fetched!.files) {
          if (!kept.has(file) || !isTestFile(file)) continue;
          const why = testReach(file, bytes, member.source.path, kept, everything.get(member.folder)!, folder => heldBy(member, folder), member.fetched!.imports);
          if (why === null) continue;
          kept.delete(file);
          testsLeftOut.push({ tool: member.folder, file, import: why });
          changed = true;
        }
      }
    }
    for (const member of fresh) {
      const kept = holds.get(member.folder)!;
      const files = member.fetched!.files.filter(([path]) => kept.has(path));
      const digests = Object.fromEntries(Object.entries(member.fetched!.digests).filter(([path]) => kept.has(path)));
      // The baseline names exactly the files retained. Keep a differing fetched pin separately so a repeated registry
      // add can still verify its source without mistaking omitted tests for a changed version.
      member.source_files_blake3 = member.files_blake3;
      member.files_blake3 = identityOfDigests(digests);
      member.fetched = { ...member.fetched!, files, digests, files_blake3: member.files_blake3 };
    }
    testsLeftOut.sort((a, b) => a.tool.localeCompare(b.tool) || a.file.localeCompare(b.file));
    // Reuse exact source tree names already fetched for this closure. A held selected copy
    // also needs its original tree names when a new importer reaches it; read only tree
    // metadata from its existing pinned source, never reacquire its file contents.
    const sourceTrees = new Map<string, ReadonlySet<string>>();
    for (const member of fresh) {
      const key = member.folder;
      const fetched = member.fetched!;
      holds.set(key, new Set(fetched.files.map(([file]) => file)));
      if (fetched.source_paths) sourceTrees.set(key, new Set(fetched.source_paths));
    }
    // Do not fetch anything on a no-op repeat (returned above). A selected dependency
    // already held by the project still needs the same original-target validation
    // when new source is being placed. Borrow the existing commit objects where possible.
    for (const member of members.values()) {
      if (!member.selectedSource) continue;
      const key = member.folder;
      if (sourceTrees.has(key)) continue;
      const pin = member.selectedSource;
      try {
        if (!COMMIT.test(pin.commit)) throw new NotAtCommit('The held selected copy has no exact source commit.');
        sourceTrees.set(key, new Set(commitOf(pin.repo, pin.commit).sourcePaths(pin.path)));
      } catch (error) {
        refused.push(fetchRefusal(member.folder, error));
      }
    }
    if (refused.length) return refusedOnly(refused, already);
    for (const member of fresh) {
      const places = placesFor(member.source.repo);
      const missing = missingTargets(member.fetched!.files, member.source.path, folder => heldBy(member, folder), member.fetched!.imports, new Set(member.fetched!.source_paths ?? Object.keys(member.fetched!.digests)), folder => sourceTrees.get(selectedName(member, folder) ?? ''), candidate => {
        const pin = member.selectedSource;
        if (!pin) return undefined;
        // Only a manifest already named by the exact source tree is requested.
        // This is evidence, not an expansion of the selected copy.
        return commitOf(pin.repo, pin.commit).folder(pin.path, [candidate]).files[0]?.[1].toString('utf8');
      });
      if (missing.length) {
        refused.push({ tool: member.folder, why: 'import-target-missing', missing_files: missing.map(one => one.target),
          said: `${missing.length === 1 ? '1 request' : `${missing.length} requests`} of ${member.folder} name a file its tool's copy does not hold (first: ${missing[0].file} imports ${missing[0].request}, which is ${missing[0].target}); nothing was written.` });
        continue;
      }
      const copy = projectCopy(member.fetched!, { source: member.source.path, at: member.at, root: importRootOf(recordAt), module_requests: moduleRequests }, places);
      if (copy.unplaced.length) {
        for (const missing of [...new Set(copy.unplaced.map(one => one.missing_tool))].sort()) {
          const reaching = copy.unplaced.filter(one => one.missing_tool === missing);
          refused.push({ tool: member.folder, why: 'import-reaches-no-copy', missing_tool: missing,
            said: `${reaching.length === 1 ? '1 request' : `${reaching.length} requests`} of ${member.folder} reach${reaching.length === 1 ? 'es' : ''} the tool ${missing}, which the project has no copy of (first: ${reaching[0].file} imports ${reaching[0].request}). Add ${missing}, or take a pointer whose paths leave those files out; nothing was written.` });
        }
        continue;
      }
      writeFolder(join(staging, 'tools', member.folder), copy.files);
      lines[member.folder] = { at: member.at, from: member.from, synced: true, copied_at_commit: member.commit, copied_at_files_blake3: member.files_blake3,
        ...(member.source_files_blake3 !== member.files_blake3 ? { source_files_blake3: member.source_files_blake3 } : {}),
        closure_blake3: closureOf(member.folder), needs_tools: member.needs, files: member.fetched!.digests,
        ...(isReachableAddress(member.source.repo) ? { source: member.source } : {}),
        executable_files: copy.files.filter(([, , executable]) => executable).map(([path]) => path).sort(),
        ...(Object.keys(copy.projected).length ? { projected_files: copy.projected } : {}),
        ...(moduleRequests === 'relative' ? { module_requests: moduleRequests } : {}) };
    }
    if (refused.length) return refusedOnly(refused, already);
    const next: RecordFile = { ...record, ...(registry && !record.registry ? { registry: registry.address } : {}), tools: { ...record.tools, ...lines } };
    try {
      const moved: Member[] = [];
      writeProjectRecord(recordFolder, next, expected, () => {
        const taken = fresh.filter(member => lstatExists(join(project, member.at)));
        if (taken.length) throw new RecordChanged(`${taken.map(member => member.at).join(', ')} appeared in ${project} during this add.`);
        for (const member of fresh) {
          mkdirSync(dirname(join(project, member.at)), { recursive: true });
          renameSync(join(staging, 'tools', member.folder), join(project, member.at));
          moved.push(member);
        }
      }, () => {
        const kept: string[] = [];
        for (const member of moved.reverse()) {
          const folder = join(project, member.at);
          if (!unchangedFreshFolder(folder, lines[member.folder])) { kept.push(member.at); continue; }
          try { renameSync(folder, join(staging, 'tools', member.folder)); } catch { kept.push(member.at); }
        }
        if (kept.length) {
          retainRecovery = true;
          throw new RecordChanged(`Add rollback preserved later changes in ${kept.join(', ')}; staged source remains in ${staging}.`);
        }
      });
      placed = true;
    } catch (error) {
      if (error instanceof RecordChanged) return refusedOnly([{ tool: input.tool, why: 'record-changed-meanwhile', said: error.message }], already);
      throw error;
    }

    const prepared: string[] = [];
    const notPrepared: Array<{ tool: string; said: string }> = [];
    if (input.prepare !== false) {
      for (const folder of needsFirst(root.folder, needsOf)) {
        const member = members.get(folder)!;
        if (!member.fetched || !member.prepare) continue;
        const [program, ...words] = member.prepare;
        const done = spawnSync(program, words, { cwd: join(project, member.at), maxBuffer: 1 << 28 });
        if (done.status === 0) prepared.push(folder);
        else notPrepared.push({ tool: folder, said: done.error ? String(done.error.message) : done.stderr.toString('utf8').trim().slice(-2000) });
      }
    }
    return {
      added: fresh.map(member => ({ tool: member.folder, commit: member.commit, files: member.fetched!.files.length, files_blake3: member.files_blake3,
        closure_blake3: lines[member.folder].closure_blake3! })),
      already, refused: [], prepared, not_prepared: notPrepared, tests_left_out: testsLeftOut, import_map: importMapOf(next, recordAt),
      import_names: await writeImportNames(project, recordAt, clones),
    };
  } finally {
    if (!retainRecovery) rmSync(staging, { recursive: true, force: true });
    if (madeRecordFolder && !placed && !retainRecovery) {
      // An owner may have created a record or other files during our refused add. Remove only an empty folder.
      try { rmdirSync(recordFolder); } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    }
  }
}

/** The project's TypeScript settings, at its top. */
const SETTINGS_FILE = 'tsconfig.json';

/** Writes the project's import names (invariant 11). Source bytes and the recorded digest prove the old and new baseline;
 *  renameRequests changes only import specifiers in the customer's current bytes, preserving their other edits. All
 *  fetching and parsing precede placement. The existing record lock serializes cooperating copy operations; observed
 *  files are checked again before replacement, and rollback refuses to overwrite a later arbitrary editor's bytes.
 *  Nothing is written for a project with no settings file, or one that is not plain JSON. */
export async function writeImportNames(project: string, recordAt: string, clones: string[] = []): Promise<ImportNames> {
  const settingsFile = join(project, SETTINGS_FILE);
  if (!existsSync(settingsFile)) return { settings: null, renamed: [], left: [] };
  noLinkOnTheWay(project, placeOf(recordAt, 'record folder'));
  if (!lstatSync(settingsFile).isFile()) throw new BadPlace(`${settingsFile} is not a regular file.`);
  const text = readFileSync(settingsFile, 'utf8');
  const recordFolder = join(project, recordAt);
  const { expected, record } = readProjectRecord(recordFolder);
  const moduleRequests = moduleRequestsOf(record);
  const written = settingsWithImportMap(text, record, recordAt);
  if (written === null) return { settings: null, renamed: [], left: [] };
  const renames = renamesOf(text, record, recordAt);
  if (!renames.length && written === text) return { settings: SETTINGS_FILE, renamed: [], left: [] };
  type Observed = { bytes: Buffer; mode: number };
  type Change = Observed & { path: string; next: Buffer; prepared?: string; backup?: string };
  const observed = new Map<string, Observed>();
  const changes = new Map<string, Change>();
  observed.set(SETTINGS_FILE, { bytes: Buffer.from(text), mode: lstatSync(settingsFile).mode & 0o777 });
  const observe = (path: string): Observed => {
    if (observed.has(path)) return observed.get(path)!;
    placeOf(path, 'file');
    noLinkOnTheWay(project, posix.dirname(path));
    const file = join(project, path);
    if (!lstatExists(file) || !lstatSync(file).isFile()) throw new ImportNamesRefused([path], 'a recorded file is absent or is not a regular file');
    const value = { bytes: readFileSync(file), mode: lstatSync(file).mode & 0o777 };
    observed.set(path, value);
    return value;
  };
  const change = (path: string, next: Buffer) => {
    const before = observe(path);
    if (!next.equals(before.bytes)) changes.set(path, { path, ...before, next });
  };
  const list = (): string[] => {
    const result = runGit(['-C', project, 'ls-files', '-z', '-c', '-o', '--exclude-standard'], { env: gitEnv(), maxBuffer: 1 << 28 });
    if (result.error || result.status !== 0) throw new Error(`git could not list the files of ${project}.`);
    return [...new Set(result.stdout.toString('utf8').split('\0').filter(Boolean))].filter(path =>
      !path.split('/').some(part => part.startsWith('.adding-') || part.startsWith('.naming-') || part === '.where-each-tool-comes-from.lock')
      && !path.startsWith(posix.join(recordAt, `${RECORD_FILE}.`))).sort();
  };
  const listed = renames.length ? list() : null;
  const staging = mkdtempSync(join(recordFolder, '.naming-'));
  let retainRecovery = false;
  try {
    if (renames.length) {
      const lines = Object.entries(record.tools);
      const root = importRootOf(recordAt);
      // The source path is only unique inside its own repository. Reproduce the
      // same source-scoped placement used by add and sync, never another repo's
      // similarly named copy while proving the old baseline.
      const placesFor = (repo: string) => lines.flatMap(([name, line]) =>
        line.source?.repo === repo ? [{ name, at: placeOf(line.at, 'copy'), source: line.source.path }] : []);
      const inverse = new Map<string, Set<string>>();
      for (const [before, after] of renames) {
        const name = after.replace(/\/\*$/u, '');
        if (!inverse.has(name)) inverse.set(name, new Set());
        inverse.get(name)!.add(before.replace(/\/\*$/u, ''));
      }
      const oldProjection = (path: string, next: Buffer): Buffer => {
        const back: Array<[string, string]> = [];
        for (const [name, old] of inverse) {
          if (old.size !== 1 && renameRequests(path, next, [[name, '__ambiguous_old_name__']]) !== next) {
            throw new ImportNamesRefused([path], 'the inverse alias map is ambiguous, so it cannot prove the old baseline');
          }
          if (old.size === 1) back.push([name, [...old][0]]);
        }
        return renameRequests(path, next, back);
      };
      const commits = new Map<string, FetchedCommit>();
      for (const [, line] of lines) {
        const candidates = Object.keys(line.files ?? {}).filter(isCode).filter(path => {
          const now = observe(posix.join(placeOf(line.at, 'copy'), placeOf(path, 'copied file'))).bytes;
          // Relative-copy baselines do not use the project's aliases. Their unchanged requests need no source fetch.
          return (moduleRequests === 'names' && line.projected_files?.[path] !== undefined) || renameRequests(path, now, renames) !== now;
        });
        if (!candidates.length) continue;
        if (!line.source || !line.copied_at_commit || !line.files || line.projection) {
          throw new ImportNamesRefused(candidates.map(path => `${line.at}/${path}`), 'the copy has no reproducible source baseline for this migration');
        }
        const key = `${line.source.repo}\n${line.copied_at_commit}`;
        if (!commits.has(key)) commits.set(key, new FetchedCommit(staging, line.source.repo, line.copied_at_commit, commits.size, clones));
        const fetched = commits.get(key)!.folder(line.source.path, candidates);
        for (const [path, raw] of fetched.files) {
          const file = posix.join(line.at, path);
          const now = observe(file).bytes;
          if (fileDigest(raw) !== line.files[path]) throw new ImportNamesRefused([file], 'the fetched source bytes do not match the recorded baseline');
          const projected = projectModule(path, raw, { source: line.source.path, at: line.at, root, module_requests: moduleRequests }, placesFor(line.source.repo), fetched.imports);
          if (projected.unplaced.length) throw new ImportNamesRefused([file], 'the source projection reaches a tool the project does not hold');
          const next = projected.bytes;
          const baseline = line.projected_files?.[path] ?? line.files[path];
          const old = [now, raw, next].find(bytes => fileDigest(bytes) === baseline) ?? oldProjection(path, next);
          if (fileDigest(old) !== baseline || !renameRequests(path, old, renames).equals(next)) {
            throw new ImportNamesRefused([file], 'the old baseline and the new source projection cannot be proved by these import-name replacements');
          }
          change(file, renameRequests(path, now, renames));
          if (fileDigest(next) !== baseline) line.projected_files = { ...line.projected_files, [path]: fileDigest(next) };
        }
      }
      for (const path of listed!) {
        // Customer-created files inside a copied folder also belong to the customer and use the same resolver.
        if (!isCode(path) || changes.has(path) || !lstatExists(join(project, path)) || !lstatSync(join(project, path)).isFile()) continue;
        const bytes = observe(path).bytes;
        change(path, renameRequests(path, bytes, renames));
      }
    }
    change(SETTINGS_FILE, Buffer.from(written));
    let index = 0;
    for (const one of changes.values()) {
      one.prepared = join(staging, `next-${index}`);
      one.backup = join(staging, `before-${index++}`);
      writeFileSync(one.prepared, one.next, { mode: one.mode });
      chmodSync(one.prepared, one.mode);
      writeFileSync(one.backup, one.bytes, { mode: one.mode });
      chmodSync(one.backup, one.mode);
    }
    const matches = (path: string, bytes: Buffer, mode: number): boolean => {
      try {
        noLinkOnTheWay(project, posix.dirname(path));
        const stat = lstatSync(join(project, path));
        return stat.isFile() && (stat.mode & 0o777) === mode && readFileSync(join(project, path)).equals(bytes);
      } catch { return false; }
    };
    const applied: Change[] = [];
    writeProjectRecord(recordFolder, record, expected, () => {
      if (listed && canonicalJson(list()) !== canonicalJson(listed)) throw new RecordChanged('The project file list changed during the import-name migration.');
      for (const [path, before] of observed) if (!matches(path, before.bytes, before.mode)) throw new RecordChanged(`${path} changed during the import-name migration.`);
      for (const one of changes.values()) {
        if (!matches(one.path, one.bytes, one.mode)) throw new RecordChanged(`${one.path} changed before its import names were placed.`);
        renameSync(one.prepared!, join(project, one.path));
        applied.push(one);
      }
    }, () => {
      const kept: string[] = [];
      for (const one of applied.reverse()) {
        if (!matches(one.path, one.next, one.mode)) { kept.push(one.path); continue; }
        try { renameSync(one.backup!, join(project, one.path)); } catch { kept.push(one.path); }
      }
      if (kept.length) {
        retainRecovery = true;
        throw new RecordChanged(`Rollback preserved changed files ${kept.join(', ')}; original bytes remain in ${staging}.`);
      }
    });
    return { settings: SETTINGS_FILE, renamed: [...changes.keys()].filter(path => path !== SETTINGS_FILE).sort(), left: [] };
  } finally {
    if (!retainRecovery) rmSync(staging, { recursive: true, force: true });
  }
}

function fetchRefusal(folder: string, error: unknown): Refusal {
  if (error instanceof NotAtCommit) return { tool: folder, why: 'tool-not-found-at-commit', said: error.message };
  if (error instanceof GitRefused) return { tool: folder, why: 'fetch-refused', said: error.message };
  throw error;
}

/** The project the input names, inside the granted folder; a project outside it is refused. */
export function projectInGrant(granted: string, project: string): string {
  const grant = realpathSync(granted);
  const at = realpathSync(resolve(grant, project));
  const inside = relative(grant, at);
  if (inside === '..' || inside.startsWith(`..${sep}`) || resolve(grant, inside) !== at) throw new Error(`${project} is not inside the granted folder.`);
  return at;
}

async function main(): Promise<void> {
  const [verb, granted] = process.argv.slice(2);
  if ((verb !== 'add' && verb !== 'names') || !granted) throw new Error('Usage: node do-work/add.ts (add | names) GRANTED-FOLDER < input.json');
  const input = JSON.parse(readFileSync(0, 'utf8')) as AddInput;
  if (verb === 'names') {
    const project = projectInGrant(granted, input.project ?? '.');
    const recordAt = recordPlace(project);
    if (recordAt === null) throw new Error(`${project} holds no where-each-tool-comes-from.json.`);
    const clones = Array.isArray(input.clones) ? input.clones.map(clone => projectInGrant(granted, clone)) : [];
    process.stdout.write(`${JSON.stringify({ import_names: await writeImportNames(project, recordAt, clones) })}\n`);
    return;
  }
  // Git addresses keep their transport. File URLs and local paths still have to stay inside the same grant.
  let from = input.from;
  if (typeof from === 'string' && !isReachableAddress(from)) {
    if (from.startsWith('file://')) {
      from = pathToFileURL(projectInGrant(granted, fileURLToPath(from))).href;
    } else {
      const at = resolve(realpathSync(granted), from);
      from = existsSync(at) ? projectInGrant(granted, at) : at;
    }
  }
  // A local clone is read only from inside the granted folder, as the project is.
  const clones = Array.isArray(input.clones) ? input.clones.map(clone => projectInGrant(granted, clone)) : input.clones;
  const output = await add({ ...input, from, ...(clones === undefined ? {} : { clones }), project: projectInGrant(granted, input.project ?? '.') });
  process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exitCode = output.refused.length ? 1 : 0;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { process.stdout.write(`${JSON.stringify({ error: String(error?.message ?? error) })}\n`); process.exitCode = 2; });
}


