// tools/add-a-tool-to-a-project/read-data/project-files.ts
//
// PURPOSE
//   The one rule for how a copied tool's code names another copied tool in a project. Inside the Workshop, tools reach
//   each other by relative paths (../../ui/show/...), which hold only while every tool sits beside the others. A project
//   places each copy wherever its record line's `at` says, so at copy time (tool:add-a-tool-to-a-project) and at sync time
//   (tool:offer-changes-between-a-copied-tool-and-its-source) every module request that leaves the file's own tool for another tool is written by its
//   import name, the project's import root (its tools folder, read-data/import-names.mjs importRootOf) + <record line> + the
//   rest of the path (the name the record's import map reaches, importMapOf), so a copy never depends on where another copy
//   is, and no name depends on where a copy came from. renameRequests writes any file's requests of copies by a new name
//   (the one rewrite of a project's own code when names change). A file path a module builds from its own
//   address (`new URL('../../<tool>/...', import.meta.url)`) is no module request and no import map reaches it: it is written
//   as the relative path from the copy's place to the other copy's place.
//
// NON-NEGOTIABLE INVARIANTS
//   1. A request inside the file's own tool, one that names neither a relative path nor a recorded source-project import,
//      and one that leaves every tool folder (a test helper of the source repository) stays byte for byte as it is.
//      When the source is itself a copied project, its record at the pinned source commit resolves its import names to
//      source folders before the same dependency discovery and projection. A registry's copy is an ordinary source.
//   2. The source folders a copy's code and recognized manifests reference are its needs (foldersReached), read by
//      the same parser as the rewrite. A source-format adapter exposes semantic path references; the copy graph is generic.
//      The add brings each reachable source folder in the same call. A request reaching a folder the project has no
//      one copy of is listed as Unplaced, naming that tool: the copy would not run, so the sync refuses it
//      (import-reaches-no-copy). Only runtime files make needs: a test file (isTestFile) never does, so a tool's closure is
//      what its code imports, never what its tests import.
//   2a. A loose file of the tools folder (`tools/json-expansion.mjs`: isLooseFile, a name with an extension, which a tool
//      folder never has) is a need like a folder. Its copy is a folder named without the extension holding the one file, so a
//      request of it is written `<import root><name>/<file>`; the import map's `<root><name>/*` reaches it.
//   2b. A test file is copied only when every request it makes, of code or data, reaches a file the project holds a copy of
//      after this add (testReach): a request that leaves the tools folder, names a tool or loose file outside the closure,
//      or names a file of a copy that is not there is the reason it is left out, and the reason is the request as written.
//   3. Only the specifier's characters change; every other byte of the file is kept (the shared import parser's offsets,
//      tools/move-code-between-trees/read-data/imports.mjs). Comments and strings that are not requests never change.
//   4. The same bytes, place and record give the same output, so the digest a copy is recorded with (projected_files) is
//      the digest a fresh copy has, and a fresh copy is never reported as edited.
//
//   A project that explicitly records module_requests: relative uses the same relative path calculation as literal
//   file URLs for its module requests too. Its code then runs with Node's own resolver after the copied layout is
//   staged elsewhere. Add, synchronization and reverse proposals all use this same recorded projection.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { posix } from 'node:path';
import { fileDigest } from '../../content-identity/read-data/manifest.mjs';
import { isCode, isRelative, replaceRequests, requestsIn, resolveRequest } from '../../move-code-between-trees/read-data/imports.mjs';
import { isManifest, manifestRequestsIn } from '../../move-code-between-trees/read-data/manifest-requests.mjs';
import type { Fetched, FileMap, SourceImports } from './fetch-folder.ts';
import type { ModuleRequests } from './record.ts';

/** One copy the project records: its record line's name, its place (`at`) and its folder in the source repository. */
export type CopyPlace = { name: string; at: string; source: string };
/** The copy being written: its place, its folder in the source repository, and the project's import root (importRootOf of
 *  the folder its record is in). */
export type OwnPlace = { at: string; source: string; root: string; module_requests?: ModuleRequests };

/** A request of a tool the project has no copy of (or more than one copy of): the file, the request as written in the
 *  source, and the tool folder it reaches. */
export type Unplaced = { file: string; request: string; missing_tool: string };
export type Projected = { bytes: Buffer; unplaced: Unplaced[]; reached: string[] };

/** One relative or source-recorded request that leaves its own tool: the request, its path part (no query),
 *  the source folder it reaches (`tools/<name>`, or `tools/<file>` for a loose file) and the rest of the path inside that folder. */
type CrossRequest = { request: { specifier: string; start: number; end: number; how: string }; path: string; folder: string; rest: string; target: string };

/** A test file of a tool, by its place inside the tool's folder: a `test`, `tests` or `__tests__` folder at any depth, or a
 *  `.test.` file. Everything else of a folder is runtime. */
export const isTestFile = (file: string): boolean => /(^|\/)(tests?|__tests__)\//u.test(file) || /\.test\.[cm]?[jt]sx?$/u.test(file);

/** A source path that is a loose file of the tools folder: its name has an extension, a tool folder's name never has. */
export const isLooseFile = (folder: string): boolean => folder !== '.' && posix.basename(folder).includes('.');

/** The name a copy of a source folder is recorded by: the folder's name; for a loose file, its name without the extension. */
export const needName = (folder: string): string => {
  const name = posix.basename(folder);
  return isLooseFile(folder) ? name.slice(0, name.lastIndexOf('.')) : name;
};

/** The files a copy of `folder` holds as paths inside it: a loose file's one file is named as the file. */
const insideOf = (folder: string): string => (isLooseFile(folder) ? posix.basename(folder) : '');

/** A path inside the source, including a copy of the repository root. */
function withinSource(source: string, target: string): string | null {
  if (target === source) return '';
  if (source === '.') return target === '..' || target.startsWith('../') ? null : target;
  return target.startsWith(`${source}/`) ? target.slice(source.length + 1) : null;
}

function requestsOf(file: string, bytes: Buffer, source: string, imports: SourceImports = {}): { text: string; requests: Array<CrossRequest & { kind: 'own' | 'tool' | 'outside' }> } | null {
  const manifest = isManifest(file);
  if (!manifest && (!isCode(file) || (!bytes.includes('./') && !Object.keys(imports).some(name => bytes.includes(name))))) return null;
  const text = bytes.toString('utf8');
  if (bytes.includes(0) || !Buffer.from(text).equals(bytes)) {
    if (manifest) throw new Error(source + '/' + file + ': manifest is not valid UTF-8 text');
    return null;
  }
  const sourceDir = posix.dirname(posix.join(source, file));
  const tools = posix.dirname(source);
  const top = tools === '.' ? '' : `${tools}/`;
  const requests: Array<CrossRequest & { kind: 'own' | 'tool' | 'outside'; target: string }> = [];
  let found: ReturnType<typeof requestsIn>;
  try { found = manifest ? manifestRequestsIn(file, text) : requestsIn(text); } catch (error) {
    // A declaration file (.d.ts, .d.mts) holds ambient types the module grammar does not take (`export const x: T;`): no request is read from it.
    if (/\.d\.[cm]?ts$/u.test(file)) return null;
    throw error;
  }
  for (const request of found) {
    const sourcePath = request.how === 'manifest-path';
    const path = sourcePath ? request.specifier : request.specifier.split(/[?#]/u, 1)[0];
    if (sourcePath && (posix.isAbsolute(path) || /^[A-Za-z]:/u.test(path) || /[\\\x00-\x1f\x7f]/u.test(path))) {
      throw new Error(source + '/' + file + ': dependency path leaves the pinned source: ' + path);
    }
    if (!sourcePath && !isRelative(request.specifier)) {
      // Only the source project's recorded names are aliases. External/builtin requests and URL paths remain untouched.
      if (request.how === 'url') continue;
      const named = Object.entries(imports).find(([name]) => path === name || path.startsWith(`${name}/`));
      if (!named) continue;
      const [name, folder] = named;
      const rest = path.slice(name.length);
      if (rest.split('/').includes('..')) continue;
      const target = posix.normalize(folder + rest);
      requests.push({request, path, folder, rest, target, kind: folder === source ? 'own' : 'tool'});
      continue;
    }
    const target = posix.normalize(posix.join(sourceDir, path));
    if (withinSource(source, target) !== null) { requests.push({ request, path, folder: source, rest: '', kind: 'own', target }); continue; }
    if (sourcePath && (target === '.' || target === '..' || target.startsWith('../') || source.startsWith(target + '/'))) {
      throw new Error(source + '/' + file + ': dependency path needs an enclosing or outside source: ' + path);
    }
    // A copied project's own record is the source of truth for its layout. A
    // relative dependency may reach a copy nested below a sibling directory,
    // not the entire sibling directory. Select the most specific recorded
    // source place before using the conventional tools-folder fallback.
    const recordedFolder = [...new Set(Object.values(imports))]
      .filter(folder => folder !== source && withinSource(folder, target) !== null)
      .sort((a, b) => b.length - a.length || a.localeCompare(b))[0];
    if (recordedFolder !== undefined) {
      requests.push({ request, path, folder: recordedFolder, rest: target.slice(recordedFolder.length), kind: 'tool', target });
      continue;
    }
    if (sourcePath && source !== '.' && (!target.startsWith(top) || target.length === top.length)) {
      // A manifest path names the dependency's actual directory, including a standalone
      // source beyond sibling tools. The existing pinned-source copy graph owns it.
      requests.push({request,path,folder:target,rest:'',target,kind:'tool'}); continue;
    }
    if (source === '.' || !target.startsWith(top) || target.length === top.length) { requests.push({ request, path, folder: '', rest: '', kind: 'outside', target }); continue; }
    const folder = top + target.slice(top.length).split('/')[0];
    requests.push({ request, path, folder, rest: target.slice(folder.length), kind: 'tool', target });
  }
  return { text, requests };
}

/** The file's text and its requests of other tool folders (the shared import parser's, tools/move-code-between-trees);
 *  null for a file that is not code, holds no relative or recorded request, or is not text. `source` is the tool's folder in its repository. */
function crossRequests(file: string, bytes: Buffer, source: string, imports: SourceImports = {}): { text: string; requests: CrossRequest[] } | null {
  const found = requestsOf(file, bytes, source, imports);
  return found === null ? null : { text: found.text, requests: found.requests.filter(one => one.kind === 'tool') };
}

/** The source folders (`tools/<name>`) the files of a tool at `source` import: the tool's needs, read by the same parser
 *  as the rewrite, so a copy that takes only some files (a pointer's `paths`) needs only what those files reach. */
export function foldersReached(files: Fetched['files'], source: string, imports: SourceImports = {}): string[] {
  const reached = new Set<string>();
  for (const [path, bytes] of files) for (const one of crossRequests(path, bytes, source, imports)?.requests ?? []) reached.add(one.folder);
  return [...reached].sort();
}

/** Local source edges from a manifest refer to the exact same pinned repository/commit,
 *  not to a second independently chosen registry version. The existing graph consumes
 *  them together with module imports; no additional caller dependency list is needed. */
export function localSourceFoldersReached(files: Fetched['files'], source: string, imports: SourceImports = {}): string[] {
  const reached = new Set<string>();
  for (const [file, bytes] of files) {
    if (!isManifest(file)) continue;
    for (const one of crossRequests(file, bytes, source, imports)?.requests ?? []) {
      if (one.request.how === 'manifest-path') reached.add(one.folder);
    }
  }
  return [...reached].sort();
}

/** A request of another tool whose file that tool's copy does not hold: the file, the request, and the path it names. */
export type MissingTarget = { file: string; request: string; target: string };

/** A whole-folder copy retains its internal Cargo glob layout. A selected copy must
 *  not silently shrink a workspace merely because Cargo expands a pattern against
 *  what happens to be present after copying. Compare against the exact pinned
 *  tree names already supplied by the source owner. Literal components and ordinary
 *  filename stars/question marks match one path component. Recursive stars and character
 *  classes are left to Cargo on complete trees; when manifest names have been omitted
 *  we cannot prove their membership and refuse instead of inventing a relocation.
 */
function missingWorkspaceMembers(file: string, bytes: Buffer, source: string,
  original: ReadonlySet<string>, selected: ReadonlySet<string>): MissingTarget[] {
  const missing: MissingTarget[] = [];
  const originalManifests = [...original].filter(name => isManifest(name));
  const omitted = originalManifests.filter(name => !selected.has(name));
  const requests = manifestRequestsIn(file, bytes.toString('utf8'), {workspacePatterns:true});
  // An exact, source-local exclusion can remove a glob member, but never a
  // path dependency or a default-member requirement. Do not guess wildcard
  // exclusion semantics or allow an exclusion to authorize another source.
  const excluded = new Set(requests.filter(request =>
    request.how === 'manifest-member-exclude' &&
    !/[*?\[\]\\]/u.test(request.specifier) &&
    !posix.isAbsolute(request.specifier) && !/^[A-Za-z]:/u.test(request.specifier) &&
    !request.specifier.split('/').includes('..')
  ).map(request => posix.normalize(posix.join(posix.dirname(file),request.specifier)).replace(/\/$/u,'')));
  for (const request of requests) {
    if (request.how !== 'manifest-member-pattern') continue;
    const specifier = request.specifier;
    const parts = specifier.split('/');
    const pattern = posix.normalize(posix.join(posix.dirname(file),specifier));
    // A pattern outside the acquired source needs an actual cross-root
    // workspace placement; do not claim a whole-folder copy satisfies it.
    if (posix.isAbsolute(specifier) || /^[A-Za-z]:/u.test(specifier) ||
        specifier.includes('\\') || parts.includes('..') && parts.some((part,index)=>part==='..' && parts.slice(0,index).some(p=>/[*?\[\]]/u.test(p))) ||
        pattern === '..' || pattern.startsWith('../')) {
      missing.push({file,request:specifier,target:posix.join(source,pattern)});
      continue;
    }
    const components = pattern.split('/');
    // Cargo's ordinary filename globs match within one component. Do not
    // reinterpret recursive stars or bracket classes as ordinary filenames.
    const simple = components.some(part=>/[*?]/u.test(part)) &&
      components.every(part=>!part.includes('**') && !/[\[\]]/u.test(part));
    if (!simple) {
      if (omitted.length) missing.push({file,request:specifier,target:posix.join(source,pattern)});
      continue;
    }
    const matchers = components.map(part => new RegExp('^' + [...part].map(char =>
      char === '*' ? '.*' : char === '?' ? '.' : char.replace(/[.*+?^${}()|[\]\\]/gu, '\\    const components = pattern.split('/');
    const simple = components.some(part=>part==='*') &&
      components.every(part=>part==='*'||! /[*?\[\]]/u.test(part));
    if (!simple) {
      if (omitted.length) missing.push({file,request:specifier,target:posix.join(source,pattern)});
      continue;
    }')
    ).join('') + '
    for (const name of omitted) {
      const member = posix.dirname(name);
      if (request.workspaceKey === 'members' && excluded.has(member)) continue;
      const directory = member.split('/');
      if (directory.length===components.length &&
          matchers.every((matcher,index)=>matcher.test(directory[index]))) {
        missing.push({file,request:specifier,target:posix.join(source,name)});
      }
    }
  }
  return missing;
}

/** Every request in `files` (a tool at `source`) of another tool's file that the copy of that tool will not hold, found the
 *  way a bundler finds it (the endings and index files the shared parser's resolveRequest tries; a `new URL` path may name a
 *  folder). `held(folder)` is the set of paths inside that tool's folder its copy holds, or null when there is no copy
 *  (that is a missing tool, not a missing file). */
export function missingTargets(files: Fetched['files'], source: string, held: (folder: string) => ReadonlySet<string> | null, imports: SourceImports = {}, sourcePaths?: ReadonlySet<string>, targetSourcePaths?: (folder: string) => ReadonlySet<string> | undefined): MissingTarget[] {
  const missing: MissingTarget[] = [];
  for (const [file, bytes] of files) {
    const requests = requestsOf(file, bytes, source, imports)?.requests ?? [];
    const selected = held(source);
    if (isManifest(file) && sourcePaths && selected) missing.push(...missingWorkspaceMembers(file, bytes, source, sourcePaths, selected));
    for (const { request, path, folder, target, kind } of requests) {
      // A selected pointer may omit a file that its own literal module import or exact data-file URL
      // resolves to in the pinned source. Use tree names, not extra source bytes;
      // generated outputs absent from the source tree are not guessed here.
      if (kind === 'own' && sourcePaths && request.how !== 'manifest-path') {
        const from = posix.join(source, file);
        const original = request.how === 'url'
          ? (sourcePaths.has(withinSource(source, target)!) ? target : null)
          : resolveRequest(from, relativeFrom(posix.dirname(from), target), candidate => {
            const rel = withinSource(source, candidate);
            return rel !== null && sourcePaths.has(rel);
          });
        const selected = held(folder);
        if (original !== null && selected !== null && !selected.has(withinSource(source, original)!)) {
          missing.push({ file, request: request.specifier, target: original });
        }
        continue;
      }
      if (kind !== 'tool' && !(kind === 'own' && request.how === 'manifest-path')) continue;
      const inside = held(folder);
      if (inside === null) continue;
      // A different copied folder can also be a selected pointer. If its exact
      // pinned tree is already known, do not substitute a similarly named file
      // for the literal target that actually exists in that tree.
      const originalPaths = kind === 'tool' && !isLooseFile(folder) ? targetSourcePaths?.(folder) : undefined;
      if (originalPaths && request.how !== 'manifest-path') {
        const from = posix.join(source, file);
        const original = request.how === 'url'
          ? (originalPaths.has(withinSource(folder, target)!) ? target : null)
          : resolveRequest(from, relativeFrom(posix.dirname(from), target), candidate => {
            const rel = withinSource(folder, candidate);
            return rel !== null && originalPaths.has(rel);
          });
        if (original !== null && !inside.has(withinSource(folder, original)!)) {
          missing.push({ file, request: request.specifier, target: original });
          continue;
        }
      }
      const exists = (candidate: string) => {
        const rel = withinSource(folder, candidate);
        return rel !== null && inside.has(rel);
      };
      const relative = relativeFrom(posix.dirname(posix.join(source, file)), target);
      const found = request.how === 'manifest-path' ? exists(posix.join(target, 'Cargo.toml')) : isLooseFile(folder) ? target === folder && inside.has(posix.basename(folder)) : request.how === 'url'
        ? exists(target) || [...inside].some(one => `${folder}/${one}`.startsWith(`${target.replace(/\/$/u, '')}/`))
        : resolveRequest(posix.join(source, file), relative, exists) !== null;
      if (!found) missing.push({ file, request: request.specifier, target });
    }
  }
  return missing;
}

/** The one copy of a source folder: the line named as the folder, else the only line copied from it; null for none or two. */
function copyOf(folder: string, copies: CopyPlace[]): CopyPlace | null {
  const holding = copies.filter(copy => copy.source === folder);
  const named = holding.filter(copy => copy.name === needName(folder));
  const chosen = named.length === 1 ? named : holding;
  return chosen.length === 1 ? chosen[0] : null;
}

/** A copied file's bytes as they belong in the project, the record lines it reaches, and its requests of tools the
 *  project has no one copy of: see the invariants above. `file` is relative to the tool folder. */
export function projectModule(file: string, bytes: Buffer, own: OwnPlace, copies: CopyPlace[], imports: SourceImports = {}): Projected {
  const unplaced: Unplaced[] = [];
  const reached = new Set<string>();
  const found = requestsOf(file, bytes, own.source, imports);
  if (found === null) return { bytes, unplaced, reached: [] };
  const { text } = found;
  const projectDir = posix.dirname(posix.join(own.at, file));
  const edits: Array<{ start: number; end: number; specifier: string }> = [];
  for (const { request, path, folder, rest, kind } of found.requests) {
    const ownAlias = kind === 'own' && request.how !== 'manifest-path' && !isRelative(request.specifier);
    if (kind !== 'tool' && !ownAlias) continue;
    const copy = ownAlias ? { name: '', at: own.at, source: own.source } : copyOf(folder, copies);
    if (copy === null) { unplaced.push({ file, request: request.specifier, missing_tool: posix.basename(folder) }); continue; }
    if (!ownAlias) reached.add(copy.name);
    const slash = path.endsWith('/') && !rest.endsWith('/') && !isLooseFile(folder) ? '/' : '';
    const inFolder = isLooseFile(folder) ? `/${insideOf(folder)}` : rest;
    if (request.how === 'manifest-path') {
      const destination = posix.join(copy.at, rest);
      if (posix.normalize(posix.join(projectDir, request.specifier)) !== destination) {
        edits.push({start:request.start,end:request.end,specifier:JSON.stringify(relativeFrom(projectDir,destination))});
      }
      continue;
    }
    const named = ownAlias || request.how === 'url' || own.module_requests === 'relative'
      ? relativeFrom(projectDir, posix.join(copy.at, inFolder)) : `${own.root}${copy.name}${inFolder}`;
    const quote = text[request.start - 1];
    let written = JSON.stringify(named + slash + request.specifier.slice(path.length)).slice(1, -1);
    if (quote !== '"') written = written.replaceAll(quote, `\\${quote}`);
    if (quote === '`') written = written.replaceAll('${', '\\${');
    if (written !== text.slice(request.start, request.end)) edits.push({ start: request.start, end: request.end, specifier: written });
  }
  return { bytes: edits.length ? Buffer.from(replaceRequests(text, edits)) : bytes, unplaced, reached: [...reached].sort() };
}

/** `bytes` of `file` with every module request of an old name written by its new name: `renames` is [old, new] pairs of import
 *  names (import-names.mjs renamesOf; a `/*` entry names the same rename). A request is renamed when it is the old name or
 *  starts with it and a slash; only the specifier's characters change (invariant 3). A file that is not code, or not text,
 *  is returned as it is. */
export function renameRequests(file: string, bytes: Buffer, renames: Array<[string, string]>): Buffer {
  // A more specific alias wins over a containing one, irrespective of settings insertion order.
  const names = [...new Map(renames.map(([from, to]) => [from.replace(/\/\*$/u, ''), to.replace(/\/\*$/u, '')])).entries()]
    .sort(([a], [b]) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  if (!isCode(file) || bytes.includes(0) || !names.length) return bytes;
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes) || !names.some(([from]) => text.includes(from))) return bytes;
  let found: ReturnType<typeof requestsIn>;
  try { found = requestsIn(text); } catch (error) {
    if (/\.d\.[cm]?ts$/u.test(file)) return bytes;
    throw error;
  }
  const edits: Array<{ start: number; end: number; specifier: string }> = [];
  for (const request of found) {
    const rename = names.find(([from]) => request.specifier === from || request.specifier.startsWith(`${from}/`));
    if (rename) edits.push({ start: request.start, end: request.end, specifier: rename[1] + request.specifier.slice(rename[0].length) });
  }
  return edits.length ? Buffer.from(replaceRequests(text, edits)) : bytes;
}

const relativeFrom = (from: string, to: string): string => {
  const path = posix.relative(from, to);
  return path.startsWith('../') ? path : `./${path}`;
};

/** Every fetched file as it belongs in the project, the digest of each one that changed (a line's projected_files), every
 *  request of a tool the project has no one copy of, and the record lines its files reach (the copy's needs_tools). */
export function projectCopy(fetched: Fetched, own: OwnPlace, copies: CopyPlace[]): { files: Fetched['files']; projected: FileMap; unplaced: Unplaced[]; reached: string[] } {
  const projected: FileMap = {};
  const unplaced: Unplaced[] = [];
  const reached = new Set<string>();
  const files: Fetched['files'] = fetched.files.map(([path, bytes, executable]) => {
    const placed = projectModule(path, bytes, own, copies, fetched.imports);
    unplaced.push(...placed.unplaced);
    for (const name of placed.reached) reached.add(name);
    if (placed.bytes !== bytes) projected[path] = fileDigest(placed.bytes);
    return [path, placed.bytes, executable];
  });
  return { files, projected, unplaced, reached: [...reached].sort() };
}

/** Why a test file stays out of the copies, or null when it comes in: the first request of its that reaches nothing the project
 *  will hold, as written in the file. `held(folder)` is the paths a copy of that source folder (a tool, or a loose file) will hold,
 *  or null when there is none; `own` is the paths the test's own tool will still hold. */
export function testReach(file: string, bytes: Buffer, source: string, own: ReadonlySet<string>, ownAll: ReadonlySet<string>,
  held: (folder: string) => ReadonlySet<string> | null, imports: SourceImports = {}): string | null {
  const found = requestsOf(file, bytes, source, imports);
  if (found === null) return null;
  for (const { request, path, kind, folder, target } of found.requests) {
    const from = posix.join(source, file);
    const relative = relativeFrom(posix.dirname(from), target);
    if (kind === 'outside') return request.specifier;
    if (kind === 'own') {
      const inside = (set: ReadonlySet<string>) => (candidate: string) => {
        const relative = withinSource(source, candidate);
        return relative !== null && set.has(relative);
      };
      const there = request.how === 'manifest-path' ? inside(ownAll)(posix.join(target,'Cargo.toml')) : request.how === 'url' ? inside(ownAll)(target) : resolveRequest(from, relative, inside(ownAll)) !== null;
      const kept = request.how === 'manifest-path' ? inside(own)(posix.join(target,'Cargo.toml')) : request.how === 'url' ? inside(own)(target) : resolveRequest(from, relative, inside(own)) !== null;
      if (there && !kept) return request.specifier;
      continue;
    }
    const inside = held(folder);
    if (inside === null) return request.specifier;
    if (isLooseFile(folder)) { if (target !== folder || !inside.has(posix.basename(folder))) return request.specifier; continue; }
    const exists = (candidate: string) => candidate.startsWith(`${folder}/`) && inside.has(candidate.slice(folder.length + 1));
    const found2 = request.how === 'manifest-path' ? exists(posix.join(target,'Cargo.toml')) : request.how === 'url'
      ? exists(target) || [...inside].some(one => `${folder}/${one}`.startsWith(`${target.replace(/\/$/u, '')}/`))
      : resolveRequest(from, relative, exists) !== null;
    if (!found2) return request.specifier;
  }
  return null;
}
, 'su'));
    for (const name of omitted) {
      const member = posix.dirname(name);
      if (request.workspaceKey === 'members' && excluded.has(member)) continue;
      const directory = member.split('/');
      if (directory.length===components.length &&
          components.every((part,index)=>part==='*'||part===directory[index])) {
        missing.push({file,request:specifier,target:posix.join(source,name)});
      }
    }
  }
  return missing;
}

/** Every request in `files` (a tool at `source`) of another tool's file that the copy of that tool will not hold, found the
 *  way a bundler finds it (the endings and index files the shared parser's resolveRequest tries; a `new URL` path may name a
 *  folder). `held(folder)` is the set of paths inside that tool's folder its copy holds, or null when there is no copy
 *  (that is a missing tool, not a missing file). */
export function missingTargets(files: Fetched['files'], source: string, held: (folder: string) => ReadonlySet<string> | null, imports: SourceImports = {}, sourcePaths?: ReadonlySet<string>, targetSourcePaths?: (folder: string) => ReadonlySet<string> | undefined): MissingTarget[] {
  const missing: MissingTarget[] = [];
  for (const [file, bytes] of files) {
    const requests = requestsOf(file, bytes, source, imports)?.requests ?? [];
    const selected = held(source);
    if (isManifest(file) && sourcePaths && selected) missing.push(...missingWorkspaceMembers(file, bytes, source, sourcePaths, selected));
    for (const { request, path, folder, target, kind } of requests) {
      // A selected pointer may omit a file that its own literal module import or exact data-file URL
      // resolves to in the pinned source. Use tree names, not extra source bytes;
      // generated outputs absent from the source tree are not guessed here.
      if (kind === 'own' && sourcePaths && request.how !== 'manifest-path') {
        const from = posix.join(source, file);
        const original = request.how === 'url'
          ? (sourcePaths.has(withinSource(source, target)!) ? target : null)
          : resolveRequest(from, relativeFrom(posix.dirname(from), target), candidate => {
            const rel = withinSource(source, candidate);
            return rel !== null && sourcePaths.has(rel);
          });
        const selected = held(folder);
        if (original !== null && selected !== null && !selected.has(withinSource(source, original)!)) {
          missing.push({ file, request: request.specifier, target: original });
        }
        continue;
      }
      if (kind !== 'tool' && !(kind === 'own' && request.how === 'manifest-path')) continue;
      const inside = held(folder);
      if (inside === null) continue;
      // A different copied folder can also be a selected pointer. If its exact
      // pinned tree is already known, do not substitute a similarly named file
      // for the literal target that actually exists in that tree.
      const originalPaths = kind === 'tool' && !isLooseFile(folder) ? targetSourcePaths?.(folder) : undefined;
      if (originalPaths && request.how !== 'manifest-path') {
        const from = posix.join(source, file);
        const original = request.how === 'url'
          ? (originalPaths.has(withinSource(folder, target)!) ? target : null)
          : resolveRequest(from, relativeFrom(posix.dirname(from), target), candidate => {
            const rel = withinSource(folder, candidate);
            return rel !== null && originalPaths.has(rel);
          });
        if (original !== null && !inside.has(withinSource(folder, original)!)) {
          missing.push({ file, request: request.specifier, target: original });
          continue;
        }
      }
      const exists = (candidate: string) => {
        const rel = withinSource(folder, candidate);
        return rel !== null && inside.has(rel);
      };
      const relative = relativeFrom(posix.dirname(posix.join(source, file)), target);
      const found = request.how === 'manifest-path' ? exists(posix.join(target, 'Cargo.toml')) : isLooseFile(folder) ? target === folder && inside.has(posix.basename(folder)) : request.how === 'url'
        ? exists(target) || [...inside].some(one => `${folder}/${one}`.startsWith(`${target.replace(/\/$/u, '')}/`))
        : resolveRequest(posix.join(source, file), relative, exists) !== null;
      if (!found) missing.push({ file, request: request.specifier, target });
    }
  }
  return missing;
}

/** The one copy of a source folder: the line named as the folder, else the only line copied from it; null for none or two. */
function copyOf(folder: string, copies: CopyPlace[]): CopyPlace | null {
  const holding = copies.filter(copy => copy.source === folder);
  const named = holding.filter(copy => copy.name === needName(folder));
  const chosen = named.length === 1 ? named : holding;
  return chosen.length === 1 ? chosen[0] : null;
}

/** A copied file's bytes as they belong in the project, the record lines it reaches, and its requests of tools the
 *  project has no one copy of: see the invariants above. `file` is relative to the tool folder. */
export function projectModule(file: string, bytes: Buffer, own: OwnPlace, copies: CopyPlace[], imports: SourceImports = {}): Projected {
  const unplaced: Unplaced[] = [];
  const reached = new Set<string>();
  const found = requestsOf(file, bytes, own.source, imports);
  if (found === null) return { bytes, unplaced, reached: [] };
  const { text } = found;
  const projectDir = posix.dirname(posix.join(own.at, file));
  const edits: Array<{ start: number; end: number; specifier: string }> = [];
  for (const { request, path, folder, rest, kind } of found.requests) {
    const ownAlias = kind === 'own' && request.how !== 'manifest-path' && !isRelative(request.specifier);
    if (kind !== 'tool' && !ownAlias) continue;
    const copy = ownAlias ? { name: '', at: own.at, source: own.source } : copyOf(folder, copies);
    if (copy === null) { unplaced.push({ file, request: request.specifier, missing_tool: posix.basename(folder) }); continue; }
    if (!ownAlias) reached.add(copy.name);
    const slash = path.endsWith('/') && !rest.endsWith('/') && !isLooseFile(folder) ? '/' : '';
    const inFolder = isLooseFile(folder) ? `/${insideOf(folder)}` : rest;
    if (request.how === 'manifest-path') {
      const destination = posix.join(copy.at, rest);
      if (posix.normalize(posix.join(projectDir, request.specifier)) !== destination) {
        edits.push({start:request.start,end:request.end,specifier:JSON.stringify(relativeFrom(projectDir,destination))});
      }
      continue;
    }
    const named = ownAlias || request.how === 'url' || own.module_requests === 'relative'
      ? relativeFrom(projectDir, posix.join(copy.at, inFolder)) : `${own.root}${copy.name}${inFolder}`;
    const quote = text[request.start - 1];
    let written = JSON.stringify(named + slash + request.specifier.slice(path.length)).slice(1, -1);
    if (quote !== '"') written = written.replaceAll(quote, `\\${quote}`);
    if (quote === '`') written = written.replaceAll('${', '\\${');
    if (written !== text.slice(request.start, request.end)) edits.push({ start: request.start, end: request.end, specifier: written });
  }
  return { bytes: edits.length ? Buffer.from(replaceRequests(text, edits)) : bytes, unplaced, reached: [...reached].sort() };
}

/** `bytes` of `file` with every module request of an old name written by its new name: `renames` is [old, new] pairs of import
 *  names (import-names.mjs renamesOf; a `/*` entry names the same rename). A request is renamed when it is the old name or
 *  starts with it and a slash; only the specifier's characters change (invariant 3). A file that is not code, or not text,
 *  is returned as it is. */
export function renameRequests(file: string, bytes: Buffer, renames: Array<[string, string]>): Buffer {
  // A more specific alias wins over a containing one, irrespective of settings insertion order.
  const names = [...new Map(renames.map(([from, to]) => [from.replace(/\/\*$/u, ''), to.replace(/\/\*$/u, '')])).entries()]
    .sort(([a], [b]) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  if (!isCode(file) || bytes.includes(0) || !names.length) return bytes;
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes) || !names.some(([from]) => text.includes(from))) return bytes;
  let found: ReturnType<typeof requestsIn>;
  try { found = requestsIn(text); } catch (error) {
    if (/\.d\.[cm]?ts$/u.test(file)) return bytes;
    throw error;
  }
  const edits: Array<{ start: number; end: number; specifier: string }> = [];
  for (const request of found) {
    const rename = names.find(([from]) => request.specifier === from || request.specifier.startsWith(`${from}/`));
    if (rename) edits.push({ start: request.start, end: request.end, specifier: rename[1] + request.specifier.slice(rename[0].length) });
  }
  return edits.length ? Buffer.from(replaceRequests(text, edits)) : bytes;
}

const relativeFrom = (from: string, to: string): string => {
  const path = posix.relative(from, to);
  return path.startsWith('../') ? path : `./${path}`;
};

/** Every fetched file as it belongs in the project, the digest of each one that changed (a line's projected_files), every
 *  request of a tool the project has no one copy of, and the record lines its files reach (the copy's needs_tools). */
export function projectCopy(fetched: Fetched, own: OwnPlace, copies: CopyPlace[]): { files: Fetched['files']; projected: FileMap; unplaced: Unplaced[]; reached: string[] } {
  const projected: FileMap = {};
  const unplaced: Unplaced[] = [];
  const reached = new Set<string>();
  const files: Fetched['files'] = fetched.files.map(([path, bytes, executable]) => {
    const placed = projectModule(path, bytes, own, copies, fetched.imports);
    unplaced.push(...placed.unplaced);
    for (const name of placed.reached) reached.add(name);
    if (placed.bytes !== bytes) projected[path] = fileDigest(placed.bytes);
    return [path, placed.bytes, executable];
  });
  return { files, projected, unplaced, reached: [...reached].sort() };
}

/** Why a test file stays out of the copies, or null when it comes in: the first request of its that reaches nothing the project
 *  will hold, as written in the file. `held(folder)` is the paths a copy of that source folder (a tool, or a loose file) will hold,
 *  or null when there is none; `own` is the paths the test's own tool will still hold. */
export function testReach(file: string, bytes: Buffer, source: string, own: ReadonlySet<string>, ownAll: ReadonlySet<string>,
  held: (folder: string) => ReadonlySet<string> | null, imports: SourceImports = {}): string | null {
  const found = requestsOf(file, bytes, source, imports);
  if (found === null) return null;
  for (const { request, path, kind, folder, target } of found.requests) {
    const from = posix.join(source, file);
    const relative = relativeFrom(posix.dirname(from), target);
    if (kind === 'outside') return request.specifier;
    if (kind === 'own') {
      const inside = (set: ReadonlySet<string>) => (candidate: string) => {
        const relative = withinSource(source, candidate);
        return relative !== null && set.has(relative);
      };
      const there = request.how === 'manifest-path' ? inside(ownAll)(posix.join(target,'Cargo.toml')) : request.how === 'url' ? inside(ownAll)(target) : resolveRequest(from, relative, inside(ownAll)) !== null;
      const kept = request.how === 'manifest-path' ? inside(own)(posix.join(target,'Cargo.toml')) : request.how === 'url' ? inside(own)(target) : resolveRequest(from, relative, inside(own)) !== null;
      if (there && !kept) return request.specifier;
      continue;
    }
    const inside = held(folder);
    if (inside === null) return request.specifier;
    if (isLooseFile(folder)) { if (target !== folder || !inside.has(posix.basename(folder))) return request.specifier; continue; }
    const exists = (candidate: string) => candidate.startsWith(`${folder}/`) && inside.has(candidate.slice(folder.length + 1));
    const found2 = request.how === 'manifest-path' ? exists(posix.join(target,'Cargo.toml')) : request.how === 'url'
      ? exists(target) || [...inside].some(one => `${folder}/${one}`.startsWith(`${target.replace(/\/$/u, '')}/`))
      : resolveRequest(from, relative, exists) !== null;
    if (!found2) return request.specifier;
  }
  return null;
}
