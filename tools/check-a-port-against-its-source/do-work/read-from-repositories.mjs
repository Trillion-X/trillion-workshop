// tools/check-a-port-against-its-source/do-work/read-from-repositories.mjs
//
// What the contract validator reads when a contract names its source by repository, commit and path instead of by a
// path on disk, and what it searches when a contract says nothing older did the job. Everything goes through git in a
// checkout of the named repository, so the bytes judged are the committed bytes, never a half-edited file.
//
// A repository is named by its folder name (`tools-repo`, not a URL). Its checkout is `repositories[name]` when the
// caller names it, else the folder of that name beside the checkout that owns `root`'s history (the checkouts live
// side by side; a temporary worktree of `root` finds the same neighbours as `root` itself). A repository with no
// readable checkout here answers null, which the validator reports as deferred, never as a pass or a refusal.
//
//   gitReaders({ root, repositories?, tree? }) -> {
//     self                          the repository's name: its main checkout's folder name
//     pathOf(source)                string | null   source.path, or the path at source.commit whose BLAKE3 identity is
//                                                   source.path_multihash (a source in a private repository, named
//                                                   without printing its path into a public one)
//     readSource(source)            Buffer | null   the bytes of that path at source.commit
//     readTarget(path)              Buffer | null   the bytes of a path of `root` in `tree` (a commit, ':' for the staged
//                                                   index, or undefined for the file on disk)
//     readTargets(paths)            Map<path, Buffer | null>  many paths in one read: one scope check around it, one
//                                                   `git cat-file --batch` for the blobs
//     targetState(path)             { state, mode?, bytes? } absent, unreadable or regular; known leaf modes are Git mode strings
//     targetAtCommit(commit, path)  Buffer | null   the bytes of a path of `root` at a commit
//     baselineHistory(commit, paths) object | null ancestry and all earlier/parallel content, with explicit coverage
//     retirementOf(source)          { state: 'absent' | 'regular' | 'unreadable', bytes? } candidate for self, else published main
//     lives(repository, path)       boolean | null  whether the path is in that repository's main line now
//     prepareCodeSearch(requests)   runs each claim's own searches ([{ repositories, patterns }], a pattern only in
//                                                   the repositories its claim names) at once, side by side, on the
//                                                   same immutable scopes searchCode then reads
//     searchCode(repository, pattern)  string[] | null  paths in that repository's main line whose text or path matches
//     mainOf(repository)            string | null   the commit searched
//   }
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';

const { readVerifiedGitContext } = Object.hasOwn(process.env, 'QUALIFIED_COMMITTED_READER_PROBE')
  || Object.hasOwn(process.env, 'CANDIDATE_GIT_CONTEXT') ? await import('trillion:verified-git-context') : {};

const MAX_BUFFER = 1 << 28;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

// Caches belong to one reader/rights scope, with both entry and byte bounds. Returned bytes are copied below.
function boundedMemo(entries, bytes, sizeOf = (value) => value?.length ?? 0) {
  const values = new Map();
  let used = 0;
  return (key, read) => {
    if (values.has(key)) {
      const hit = values.get(key);
      values.delete(key); values.set(key, hit);
      return hit.value;
    }
    const value = read();
    if (value === null || value === undefined) return value;
    const size = sizeOf(value);
    if (size > bytes) return value;
    while (values.size && (values.size >= entries || used + size > bytes)) {
      const oldest = values.keys().next().value;
      used -= values.get(oldest).size; values.delete(oldest);
    }
    values.set(key, { value, size }); used += size;
    return value;
  };
}

function indexHistory(text) {
  const parents = new Map(), paths = new Map(), renames = [], outputs = new Map();
  const fields = text.split('\0');
  let revision = null;
  const remember = (path, content, introduced, object) => {
    if (!paths.has(path)) paths.set(path, new Map());
    const events = paths.get(path);
    const old = events.get(revision);
    events.set(revision, { revision, content: content || old?.content, introduced: introduced || old?.introduced });
    if (introduced) {
      const key = `${revision}\0${object}`;
      if (!outputs.has(key)) outputs.set(key, new Set());
      outputs.get(key).add(path);
    }
  };
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index].trim();
    if (/^@[0-9a-f]+(?: [0-9a-f ]*)?$/.test(field)) {
      const [one, ...older] = field.slice(1).split(' ');
      revision = one; parents.set(one, older.filter(Boolean));
    } else if (revision && /^:\d{6} \d{6} [0-9a-f]+ [0-9a-f]+ [AMDTURC]\d*$/.test(field)) {
      const [, , , object, status] = field.split(' ');
      const from = fields[++index];
      if (/^[RC]/.test(status)) {
        const to = fields[++index];
        remember(to, true, true, object);
        if (status.startsWith('R')) renames.push({ revision, from, to, object });
      } else remember(from, status !== 'D', status === 'A', object);
    }
  }
  // Git can assign a rename to the archive when the active output has identical bytes in that same commit.
  // Share candidate groups instead of expanding a quadratic set of edges for identical boilerplate files.
  const groups = new Map(), incoming = new Map();
  for (const edge of renames) {
    const key = `${edge.revision}\0${edge.object}`;
    if (!groups.has(key)) groups.set(key, { from: new Set(), outputs: outputs.get(key) });
    groups.get(key).from.add(edge.from);
  }
  for (const group of groups.values()) for (const path of group.outputs ?? []) {
    if (!incoming.has(path)) incoming.set(path, []);
    incoming.get(path).push(group);
  }
  // Copy groups help retain complete history, but never establish an in-place
  // identity. That needs the actual unique Git rename output at each step.
  const identityIncoming = new Map();
  for (const edge of renames) {
    const group = groups.get(`${edge.revision}\0${edge.object}`);
    if (!identityIncoming.has(edge.to)) identityIncoming.set(edge.to, new Map());
    identityIncoming.get(edge.to).set(`${edge.revision}\0${edge.from}`, {
      ...edge, unique: group?.from.size === 1 && group.outputs?.size === 1,
    });
  }
  return { parents, paths, incoming, identityIncoming };
}

// The environment one git read runs in. -C does not override Git's inherited repository/object/namespace selectors:
// every read is bound to its declared checkout; only self staged operations use the caller's private index, and self
// history overrides stay visible to the fresh shallow/graft guards but never reach another repository's source view.
function gitEnvironment(environment, { index = false, history = false, verifiedContext } = {}) {
  const env = { ...environment };
  for (const key of Object.keys(env)) {
    if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
      'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT'].includes(key)
      || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)
      || (key === 'GIT_INDEX_FILE' && !index)
      || (['GIT_GRAFT_FILE', 'GIT_SHALLOW_FILE'].includes(key) && !history)) delete env[key];
  }
  if (verifiedContext) {
    env.GIT_DIR = verifiedContext.admin;
    env.GIT_COMMON_DIR = verifiedContext.common;
    env.GIT_WORK_TREE = verifiedContext.root;
    if (index) env.GIT_INDEX_FILE = verifiedContext.index;
    else delete env.GIT_INDEX_FILE;
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'core.hooksPath';
    env.GIT_CONFIG_VALUE_0 = dirname(verifiedContext.hooks['reference-transaction'].path);
  }
  return env;
}

// One code search: the paths at `main` whose text matches `pattern` (-i -E, text files only), as git grep names them.
const searchArgs = (pattern, main) => ['grep', '-z', '-l', '-i', '-I', '-E', '-e', pattern, main, '--'];

// Each search ({ folder, main, pattern }: one pattern at one commit of one checkout), `parallel` git processes at a
// time, in this process's environment: [paths | null] in the same order, null where git could not answer. Run as a
// child (prepareCodeSearch), so the judge's synchronous readers can wait on searches that run side by side.
async function searchEach({ searches, parallel }) {
  const answers = new Array(searches.length);
  let next = 0;
  const one = () => new Promise((done) => {
    const at = next++;
    if (at >= searches.length) return done(false);
    const { folder, main, pattern } = searches[at];
    execFile('git', ['--no-replace-objects', '-C', folder, ...searchArgs(pattern, main)],
      { encoding: 'buffer', maxBuffer: MAX_BUFFER }, (error, stdout) => {
        answers[at] = !error ? stdout.toString('utf8').split('\0').filter(Boolean).map((line) => line.slice(main.length + 1))
          : error.code === 1 ? [] : null;
        done(true);
      });
  });
  const lane = async () => { while (await one()); };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(parallel, searches.length)) }, lane));
  return answers;
}

function repositoryGit(root, args, { bytes = false, index = false, history = false, environment, verifiedContext, maxBuffer = MAX_BUFFER, input } = {}) {
  try {
    const env = gitEnvironment(environment, { index, history, verifiedContext });
    const out = execFileSync('git', ['--no-replace-objects', '-C', root, ...args], { env, maxBuffer, input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'] });
    return bytes ? out : out.toString('utf8');
  } catch (error) {
    // git grep answers 1 when nothing matched; every other failure is "not readable here".
    if (error.status === 1 && args[0] === 'grep') return bytes ? Buffer.alloc(0) : '';
    return null;
  }
}

export function gitReaders({ root, repositories = {}, repositoryNames = [], tree } = {}) {
  const here = resolve(root ?? process.env.WF_WORK_PLACE ?? '.');
  const wantsContext = Object.hasOwn(process.env, 'QUALIFIED_COMMITTED_READER_PROBE') || Object.hasOwn(process.env, 'CANDIDATE_GIT_CONTEXT');
  if (wantsContext && typeof readVerifiedGitContext !== 'function') throw new Error('the verified reader context owner is unavailable');
  const initialContext = typeof readVerifiedGitContext === 'function' ? readVerifiedGitContext() : null;
  if (initialContext && tree !== ':') throw new Error('the verified reader scope requires its held staged tree');
  const contextStamp = initialContext && JSON.stringify(initialContext);
  const currentContext = () => {
    if (!initialContext) return null;
    const current = readVerifiedGitContext();
    if (current.root !== here || JSON.stringify(current) !== contextStamp) throw new Error('the verified reader root or scope changed');
    return current;
  };
  currentContext();
  const environment = { ...process.env };
  const git = (folder, args, options = {}) => repositoryGit(folder, args, { ...options, environment,
    verifiedContext: folder === here ? currentContext() : null, history: folder === here });
  // Every fixed location this reader stats or reads, from one git process: the common folder, then the git paths in
  // LOCATED's order (the index as the caller's private index names it).
  const LOCATED = ['info/grafts', 'shallow', 'index', 'MERGE_HEAD', 'HEAD'];
  const locations = git(here, ['rev-parse', '--path-format=absolute', '--git-common-dir',
    ...LOCATED.flatMap((name) => ['--git-path', name])], { index: true })?.split('\n');
  const common = locations?.[0];
  const located = Object.fromEntries(LOCATED.map((name, at) => [name, locations?.[at + 1] || undefined]));
  const owner = common && basename(common) === '.git' ? dirname(common) : here;
  const self = basename(owner);
  const repositoryLabel = (name) => typeof name === 'string' && name.length > 0
    && name.trim().length > 0 && !/[/\\:\x00-\x1f\x7f]/.test(name) && name !== '.' && name !== '..';
  const declaredNames = [self, ...Object.keys(repositories), ...repositoryNames].filter(repositoryLabel);
  const repositoryName = (reference, allowedNames = []) => {
    if (typeof reference === 'string') return repositoryLabel(reference) ? reference : null;
    if (!reference || Array.isArray(reference) || typeof reference !== 'object'
      || Reflect.ownKeys(reference).length !== 1 || !Object.hasOwn(reference, 'repository_multihash')
      || typeof reference.repository_multihash !== 'string' || !/^1f:[0-9a-f]{64}$/.test(reference.repository_multihash)) return null;
    // A content identity selects only a caller-declared name. It never discovers
    // siblings, decodes a path, or adds a checkout to the reader's scope.
    const names = [...new Set([...declaredNames, ...allowedNames].filter(repositoryLabel))];
    const matches = names.filter((name) => makeHashCodeHexFromBytes(Buffer.from(name)) === reference.repository_multihash);
    return matches.length === 1 ? matches[0] : null;
  };
  const checkout = (reference) => {
    const name = repositoryName(reference);
    if (!name) return null;
    const named = Object.hasOwn(repositories, name) ? repositories[name] : (name === self ? here : join(dirname(owner), name));
    if (typeof named !== 'string') return null;
    const folder = isAbsolute(named) ? named : resolve(here, named);
    return existsSync(join(folder, '.git')) ? folder : null;
  };
  const mains = new Map();
  const mainOf = (name) => {
    if (mains.has(name)) return mains.get(name);
    const folder = checkout(name);
    let main = null;
    // The first of these that names a commit; the later ones are asked only when it does not.
    for (const ref of folder ? ['refs/remotes/origin/main', 'refs/heads/main', 'HEAD'] : []) {
      main = git(folder, ['rev-parse', '--verify', '-q', `${ref}^{commit}`])?.trim() || null;
      if (main) break;
    }
    mains.set(name, main);
    return main;
  };
  const commits = boundedMemo(4096, 1 << 20), blobs = boundedMemo(8192, 1 << 26);
  const trees = boundedMemo(8, 1 << 26, (value) => value.size);
  const lineages = boundedMemo(4096, 1 << 24, (value) => value.names.reduce((sum, name) => sum + name.length * 2 + 32, 0));
  const ancestors = boundedMemo(8192, 1 << 20, () => 128);
  const searches = boundedMemo(4096, 1 << 24, (value) => value.reduce((sum, path) => sum + path.length * 2 + 32, 0));
  const resolveCommit = (folder, commit) => folder ? commits(`${folder}\0${commit}`, () => git(folder, ['rev-parse', '--verify', `${commit}^{commit}`])?.trim() ?? null) : null;
  let judgedRead = false, judged = null, historyRead = false, history = null;
  const judgedCommit = () => {
    if (!judgedRead) { judged = resolveCommit(here, tree === undefined || tree === ':' ? 'HEAD' : tree); judgedRead = true; }
    return judged;
  };
  // A file's generation: any rewrite (git writes refs by lock and rename) gives a new one.
  const generationOf = (path) => {
    try {
      const stat = lstatSync(path, { bigint: true });
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch (error) { return error.code === 'ENOENT' ? 'absent' : null; }
  };
  // HEAD's commit, asked of git again only when a file that can move it has a new generation: HEAD, the loose ref it
  // names, packed-refs, or a reftable's table list. The generations are taken before git is asked, so a move during
  // the ask is seen at the next call.
  let headGenerations, headCommit;
  const currentHead = () => {
    const files = [located.HEAD, join(common, 'packed-refs'), join(common, 'reftable', 'tables.list')];
    try {
      const named = /^ref: (refs\/[^\n]+)\n?$/.exec(readFileSync(located.HEAD, 'utf8'));
      if (named) files.push(join(common, named[1]));
    } catch { files.push('unreadable HEAD'); }
    const generations = files.map(generationOf);
    if (generations.includes(null) || generations.join('\0') !== headGenerations) {
      headCommit = git(here, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'])?.trim() ?? null;
      headGenerations = generations.includes(null) ? undefined : generations.join('\0');
    }
    return headCommit;
  };
  let parentSnapshot;
  const pendingParents = () => {
    const context = currentContext();
    if (context) return {stamp: JSON.stringify(context.parents), tips: [...context.parents]};
    if (!common || !located.HEAD) throw new Error('the staged parents could not be read');
    const head = currentHead();
    const location = located.MERGE_HEAD;
    if (!location) throw new Error('the staged merge parents could not be read');
    let raw = '', present = false;
    try {
      const path = resolve(here, location);
      if (!lstatSync(path).isFile()) throw new Error('the staged merge parents are not a regular file');
      raw = readFileSync(path, 'utf8');
      present = true;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const merge = raw ? raw.replace(/\n$/, '').split('\n') : [];
    if (present && !merge.length) throw new Error('the staged merge parents are empty');
    if (merge.some((one) => !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(one)
        || resolveCommit(here, one) !== one) || (merge.length && !head)) {
      throw new Error('the staged merge parents are not genuine commits');
    }
    return { stamp: `${head}\0${present}\0${raw}`, tips: [...new Set([...(head ? [head] : []), ...merge])] };
  };
  const historyTips = () => {
    if (tree !== ':') { const tip = judgedCommit(); return tip ? [tip] : []; }
    if (!parentSnapshot) {
      parentSnapshot = pendingParents();
      if ((parentSnapshot.tips[0] ?? null) !== judgedCommit()) throw new Error('the staged parents changed during the repository judgment');
    } else if (pendingParents().stamp !== parentSnapshot.stamp) throw new Error('the staged parents changed during the repository judgment');
    return [...parentSnapshot.tips];
  };
  const grafts = located['info/grafts'], shallow = located.shallow;
  const completeHistory = () => {
    try {
      return Boolean(grafts && shallow) && ![grafts, shallow].some((path) => existsSync(resolve(here, path)) && readFileSync(resolve(here, path), 'utf8').trim());
    } catch { return false; }
  };
  const historyIndex = () => {
    if (!completeHistory()) return null;
    if (!historyRead) {
      historyRead = true;
      const tips = historyTips();
      const text = tips.length && git(here, ['log', '--root', '--topo-order', '--full-history', '--always', '-m', '--find-renames', '-l0', '--raw', '--no-abbrev', '-z', '--format=%x00@%H %P%x00', ...tips]);
      history = text === null || !tips.length ? null : indexHistory(text);
    }
    return history;
  };
  const treeAt = (folder, commit) => {
    const id = resolveCommit(folder, commit);
    if (!id) return null;
    return trees(`${folder}\0${id}`, () => {
      const listed = git(folder, ['ls-tree', '-r', '-t', '-z', id]);
      if (listed === null) return null;
      const entries = new Map(), identities = new Map();
      let size = 0;
      for (const row of listed.split('\0').filter(Boolean)) {
        const match = /^(\d{6}) (\S+) ([0-9a-f]+)\t([\s\S]*)$/.exec(row);
        if (!match) return null;
        const [, mode, type, object, path] = match;
        entries.set(path, { mode, type, object });
        identities.set(makeHashCodeHexFromBytes(Buffer.from(path)), path);
        size += path.length * 2 + object.length * 2 + 256;
      }
      return { entries, identities, size };
    });
  };
  const blobAt = (folder, object) => blobs(`${folder}\0${object}`, () => git(folder, ['cat-file', 'blob', object], { bytes: true }));

  // Seeds the blob cache for many paths with one `git cat-file --batch`. An object ID names its bytes for good, so a
  // batch is as fresh as the tree or staged index that named the IDs (`staged`: that index, read once by the caller).
  // An unavailable or malformed batch seeds nothing, and each read then asks git for its own blob.
  const prepareTargetReads = (paths, staged) => {
    if (tree === undefined || paths.length > 4096) return;
    const objectOf = tree === ':'
      ? (path) => { const rows = staged?.entries.get(path); return rows?.length === 1 && rows[0].stage === '0' && /^100(?:644|755)$/.test(rows[0].mode) ? rows[0].object : null; }
      : ((metadata) => (path) => { const entry = metadata?.entries.get(path); return entry?.type === 'blob' && /^100(?:644|755)$/.test(entry.mode) ? entry.object : null; })(treeAt(here, judgedCommit()));
    const objects = [...new Set(paths.map(objectOf).filter(Boolean))];
    if (!objects.length) return;
    const wire = git(here, ['cat-file', '--batch'], {bytes: true, input: objects.join('\n') + '\n', maxBuffer: 1 << 26});
    if (wire === null) return;
    let at = 0;
    const values = [];
    for (const object of objects) {
      const end = wire.indexOf(10, at);
      if (end < at) return;
      const header = new RegExp('^' + object + ' blob ([0-9]+)$').exec(wire.subarray(at, end).toString('ascii'));
      if (!header) return;
      const size = Number(header[1]), start = end + 1;
      if (!Number.isSafeInteger(size) || start + size >= wire.length || wire[start + size] !== 10) return;
      values.push([object, wire.subarray(start, start + size)]);
      at = start + size + 1;
    }
    if (at !== wire.length) return;
    for (const [object, content] of values) blobs(here + '\0' + object, () => Buffer.from(content));
  };
  const regularAtCommit = (commit, path, folder = here) => {
    const entry = folder && treeAt(folder, commit)?.entries.get(path);
    return entry && /^100(?:644|755)$/.test(entry.mode) && entry.type === 'blob' ? blobAt(folder, entry.object) : null;
  };
  const copiedBytes = (bytes) => bytes === null ? null : Buffer.from(bytes);
  const ancestor = (before, after) => {
    if (!completeHistory()) return false;
    before = resolveCommit(here, before); after = resolveCommit(here, after);
    if (!before || !after) return false;
    return ancestors(`${before}\0${after}`, () => {
      const index = historyIndex();
      if (!index?.parents.has(after)) return git(here, ['merge-base', '--is-ancestor', before, after]) !== null;
      const pending = [after], seen = new Set();
      while (pending.length) {
        const one = pending.pop();
        if (one === before) return true;
        if (seen.has(one)) continue;
        seen.add(one); pending.push(...(index.parents.get(one) ?? []));
      }
      return false;
    });
  };
  const renameLineage = (commit, path) => {
    commit = resolveCommit(here, commit);
    const staged = tree === ':' ? stagedMoves() : null;
    if (tree === ':' && !staged) return null;
    return lineages(`${commit}\0${path}\0${staged?.generation ?? ''}`, () => {
      const index = historyIndex(), tips = historyTips();
      if (!index || !tips.some((tip) => ancestor(commit, tip))) return null;
      const names = new Set([path]), pending = [path];
      // The index is a view after its real parents, not a fabricated commit.
      // Project only this current path through the actual pending move.
      for (const group of staged?.incoming.get(path) ?? []) for (const from of group.from) {
        if (!names.has(from)) { names.add(from); pending.push(from); }
      }
      // Close over every historical name first, including merge parents and delete/reintroduce histories.
      while (pending.length) {
        for (const group of index.incoming.get(pending.pop()) ?? []) for (const from of group.from) {
          if (!names.has(from)) { names.add(from); pending.push(from); }
        }
      }
      const entries = treeAt(here, commit)?.entries;
      const regular = (name) => /^100(?:644|755)$/.test(entries?.get(name)?.mode ?? '');
      let then = path;
      if (!regular(path)) {
        const candidates = [...names].filter(regular);
        if (new Set(candidates.map((name) => entries.get(name).object)).size > 1) return null;
        then = candidates[0] ?? path;
      }
      return { then, names: [...names] };
    });
  };
  const targetAtCommit = (commit, path, { followRenames = true } = {}) => {
    const exact = regularAtCommit(commit, path);
    if (exact !== null || !followRenames) return copiedBytes(exact);
    const lineage = renameLineage(commit, path);
    return lineage ? copiedBytes(regularAtCommit(commit, lineage.then)) : null;
  };
  const sameFileIdentity = (commit, sourcePath, targetPath) => {
    if (!relativeParts(sourcePath) || !relativeParts(targetPath) || !completeHistory()) return false;
    const base = resolveCommit(here, commit), tips = historyTips(), index = historyIndex();
    if (!base || !index || !tips.some((tip) => ancestor(base, tip)) || regularAtCommit(base, sourcePath) === null) return false;
    if (sourcePath === targetPath) return true;
    // A historical name already occupied at the snapshot, or reused now,
    // cannot become an alias merely because some bytes happen to match.
    if (regularAtCommit(base, targetPath) !== null || inspectTarget(sourcePath).state !== 'absent') return false;
    const staged = tree === ':' ? stagedMoves() : null;
    if (tree === ':' && !staged) return false;
    const moves = staged?.renames.filter((edge) => edge.to === targetPath) ?? [];
    if (moves.some((edge) => !edge.unique || !edge.regular)) return false;
    if (!moves.length && !tips.some((tip) => regularAtCommit(tip, targetPath) !== null)) return false;
    const reaches = (revision, tips) => tips.some((tip) => ancestor(revision, tip));
    const introducedBetween = (path, from, tips, allowed = new Set()) => [...(index.paths.get(path)?.values() ?? [])]
      .some((event) => event.introduced && event.revision !== from
        && !allowed.has(event.revision) && ancestor(from, event.revision) && reaches(event.revision, tips));
    // Audit the original spelling too: a later A there is an unrelated copy,
    // while a real rename back must trace through its own earlier file version.
    const pending = [targetPath, sourcePath].map((path) => ({ path, later: tips, initial: true,
      moves: path === targetPath ? moves : [] })), seen = new Set();
    while (pending.length) {
      const { path, later, initial, moves = [] } = pending.pop();
      const original = path === sourcePath;
      if (!original && regularAtCommit(base, path) !== null) return false;
      const key = `${path}\0${[...later].sort().join('\0')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const edges = [...(index.identityIncoming.get(path)?.values() ?? [])]
        .filter((edge) => edge.revision !== base && ancestor(base, edge.revision)
          && later.some((after) => (initial || edge.revision !== after) && ancestor(edge.revision, after)));
      if ((!original && !edges.length && !moves.length) || edges.some((edge) => !edge.unique)) return false;
      // A merge can repeat a move, or combine independent moves of the same
      // original through different intermediate names. Every branch must
      // reach the declared original, without borrowing another baseline file.
      if (!original && [...(index.paths.get(path)?.values() ?? [])].some((event) => event.content
        && reaches(event.revision, later) && !edges.some((edge) => ancestor(edge.revision, event.revision)))) return false;
      if (introducedBetween(path, base, later, new Set(edges.map((edge) => edge.revision)))) return false;
      const origins = new Map();
      for (const edge of edges) {
        if (!origins.has(edge.from)) origins.set(edge.from, []);
        origins.get(edge.from).push(edge.revision);
      }
      for (const [from, revisions] of origins) pending.push({ path: from, later: revisions, initial: false });
      for (const edge of moves) pending.push({ path: edge.from, later: [edge.parent], initial: true });
    }
    return true;
  };
  const pathOf = (source) => {
    if (source?.path) return source.path;
    const folder = source?.repository && source?.commit && source?.path_multihash ? checkout(source.repository) : null;
    return folder ? treeAt(folder, source.commit)?.identities.get(source.path_multihash) ?? null : null;
  };
  const relativeParts = (path) => typeof path === 'string' && !isAbsolute(path) && !path.includes('\\') && !path.includes('\0')
    && path.split('/').every((part) => part && part !== '.' && part !== '..') ? path.split('/') : null;
  const parentPaths = (parts) => parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
  const inspectAtCommit = (folder, commit, path) => {
    const parts = relativeParts(path);
    if (!parts) return { state: 'unreadable' };
    const metadata = treeAt(folder, commit);
    if (!metadata) return { state: 'unreadable' };
    for (const parent of parentPaths(parts)) {
      const entry = metadata.entries.get(parent);
      if (entry && (entry.mode !== '040000' || entry.type !== 'tree')) return { state: 'unreadable' };
    }
    const entry = metadata.entries.get(path);
    if (!entry) return { state: 'absent' };
    if (!/^100(?:644|755)$/.test(entry.mode) || entry.type !== 'blob') return { state: 'unreadable', mode: entry.mode };
    const bytes = blobAt(folder, entry.object);
    return bytes === null ? { state: 'unreadable', mode: entry.mode } : { state: 'regular', mode: entry.mode, bytes };
  };
  let indexLocation, indexStamp, indexMetadata, judgedIndexStamp;
  const indexGeneration = () => {
    if (!indexLocation) {
      if (!located.index) return null;
      indexLocation = resolve(here, located.index);
    }
    try {
      const stat = statSync(indexLocation, { bigint: true });
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch (error) { return error.code === 'ENOENT' ? 'absent-index' : null; }
  };
  const assertScope = () => {
    currentContext();
    if (judgedIndexStamp !== undefined && indexGeneration() !== judgedIndexStamp) throw new Error('the staged index changed during the repository judgment');
    if (parentSnapshot && pendingParents().stamp !== parentSnapshot.stamp) throw new Error('the staged parents changed during the repository judgment');
  };
  let movesStamp, movesCache;
  const stagedMoves = () => {
    assertScope();
    const generation = indexGeneration();
    if (generation === null) return null;
    if (generation === movesStamp) return movesCache;
    const groups = new Map(), renames = [];
    const tips = historyTips();
    for (const parent of tips.length ? tips : [null]) {
      const raw = git(here, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color',
        '--find-renames', '-l0', '--raw', '--no-abbrev', '-z', ...(parent ? [parent] : [])], { index: true });
      if (raw === null) return null;
      const fields = raw.split('\0');
      for (let at = 0; at < fields.length; at += 1) {
        if (!fields[at]) continue;
        const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([AMDTURC]\d*)$/.exec(fields[at]);
        if (!match) return null;
        const [, oldMode, newMode, , object, status] = match, from = fields[++at];
        if (!from) return null;
        const to = /^[RC]/.test(status) ? fields[++at] : from;
        if (!to) return null;
        if (/^[ARC]/.test(status)) {
          const key = `${parent}\0${object}`;
          if (!groups.has(key)) groups.set(key, { from: new Set(), outputs: new Set() });
          const group = groups.get(key);
          group.outputs.add(to);
          if (status.startsWith('R')) {
            group.from.add(from);
            renames.push({ parent, from, to, group, regular: /^100(?:644|755)$/.test(oldMode) && /^100(?:644|755)$/.test(newMode) });
          }
        }
      }
    }
    assertScope();
    if (generation !== indexGeneration()) return null;
    const incoming = new Map();
    for (const group of groups.values()) if (group.from.size) for (const path of group.outputs) {
      if (!incoming.has(path)) incoming.set(path, []);
      incoming.get(path).push(group);
    }
    movesStamp = generation;
    movesCache = { generation, incoming, renames: renames.map(({ group, ...edge }) => ({ ...edge,
      unique: group.from.size === 1 && group.outputs.size === 1 })) };
    return movesCache;
  };
  const snapshotSpan = (span) => {
    if (span.staged) {
      assertScope();
      const generation = indexGeneration();
      if (generation === null) throw new Error('the staged index generation could not be read');
      judgedIndexStamp = generation;
      const head = historyTips()[0] ?? EMPTY_TREE;
      assertScope();
      return { ...span, head, ...(initialContext ? {parents: [...historyTips()]} : {}) };
    }
    return { ...span, to: judgedCommit(), ...(span.from === undefined ? {} : { from: resolveCommit(here, span.from) ?? (span.from === EMPTY_TREE ? EMPTY_TREE : null) }) };
  };
  const stagedIndex = () => {
    assertScope();
    const before = indexGeneration();
    if (before === null) return null;
    if (before === indexStamp) return indexMetadata;
    const listed = git(here, ['ls-files', '--stage', '-z'], { index: true });
    assertScope();
    if (listed === null || before !== indexGeneration()) return null;
    const entries = new Map(), directories = new Set();
    for (const record of listed.split('\0').filter(Boolean)) {
      const row = /^(\d{6}) ([0-9a-f]+) (\d)\t([\s\S]*)$/.exec(record);
      if (!row) return null;
      const [, mode, object, stage, path] = row;
      const parts = path.split('/');
      if (!path || isAbsolute(path) || parts.some((part) => !part || part === '.' || part === '..')) return null;
      if (!entries.has(path)) entries.set(path, []);
      entries.get(path).push({ mode, object, stage });
      for (const parent of parentPaths(parts)) directories.add(parent);
    }
    indexStamp = before; indexMetadata = { entries, directories };
    return indexMetadata;
  };
  const inspectTarget = (path, staged = stagedIndex) => {
    const parts = relativeParts(path);
    if (!parts) return { state: 'unreadable' };
    if (tree === undefined) {
      let file = here, mode;
      try {
        for (let index = 0; index < parts.length; index += 1) {
          file = join(file, parts[index]);
          const stat = lstatSync(file);
          if (index === parts.length - 1) mode = stat.isSymbolicLink() ? '120000' : stat.isDirectory() ? '040000'
            : stat.isFile() ? ((stat.mode & 0o100) ? '100755' : '100644') : undefined;
          if (stat.isSymbolicLink() || (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())) return { state: 'unreadable', ...(mode ? { mode } : {}) };
        }
        return { state: 'regular', mode, bytes: readFileSync(file) };
      } catch (error) { return error.code === 'ENOENT' ? { state: 'absent' } : { state: 'unreadable', ...(mode ? { mode } : {}) }; }
    }
    if (tree !== ':') return inspectAtCommit(here, judgedCommit(), path);
    const metadata = staged();
    if (!metadata) return { state: 'unreadable' };
    if (parentPaths(parts).some((parent) => metadata.entries.has(parent))) return { state: 'unreadable' };
    const rows = metadata.entries.get(path);
    if (!rows) return metadata.directories.has(path) ? { state: 'unreadable', mode: '040000' } : { state: 'absent' };
    if (rows.length !== 1) return { state: 'unreadable' };
    const mode = rows[0].mode;
    if (rows[0].stage !== '0' || !/^100(?:644|755)$/.test(mode)) return { state: 'unreadable', mode };
    const bytes = blobAt(here, rows[0].object);
    return bytes === null ? { state: 'unreadable', mode } : { state: 'regular', mode, bytes };
  };
  const targetState = (path) => {
    assertScope();
    const before = tree === ':' ? indexGeneration() : undefined;
    const state = inspectTarget(path);
    assertScope();
    if (tree === ':' && (before === null || before !== indexGeneration())) return { state: 'unreadable' };
    return state.state === 'regular' ? { ...state, bytes: copiedBytes(state.bytes) } : { ...state };
  };
  const listings = new Map();
  const preparedSearches = new Map();
  let preparedSearchBytes = 0;
  // Every claim's own searches, run once for the whole judgment: a pattern only in the repositories its claim names, all
  // of them side by side up to the core count (Dec 4 2026: one -i -E search joining 215 patterns ran 13.5 min over
  // a 400 MB main of a sibling repository; 37 of them took 129 s joined and 1.7-5.2 s each alone; the claims need 647 repository-pattern pairs,
  // not the 1,935 of every pattern in every repository). Each answer is the git grep searchCode runs for that pattern.
  const prepareCodeSearch = (requests) => {
    if (!Array.isArray(requests)) return;
    const scopes = new Map();
    for (const request of requests) {
      const patterns = (Array.isArray(request?.patterns) ? request.patterns : []).filter(pattern => typeof pattern === 'string' && pattern.length);
      for (const reference of Array.isArray(request?.repositories) ? request.repositories : []) {
        const folder = checkout(reference), main = mainOf(reference);
        if (!folder || !main) continue;
        const scope = JSON.stringify([folder, main]);
        if (!scopes.has(scope)) scopes.set(scope, { folder, main, patterns: new Set() });
        for (const pattern of patterns) scopes.get(scope).patterns.add(pattern);
      }
    }
    const searches = [...scopes.values()].filter(({ patterns }) => patterns.size <= 1024)
      .flatMap(({ folder, main, patterns }) => [...patterns].map(pattern => ({ folder, main, pattern })));
    // Self is read in its verified context, every other checkout with the selectors that would bind it stripped.
    const answers = new Map();
    for (const self of [true, false]) {
      const group = searches.filter(({ folder }) => (folder === here) === self);
      if (!group.length) continue;
      const ran = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--search-each'], {
        input: JSON.stringify({ searches: group, parallel: availableParallelism() }),
        env: gitEnvironment(environment, { history: self, verifiedContext: self ? currentContext() : null }),
        maxBuffer: MAX_BUFFER, stdio: ['pipe', 'pipe', 'ignore'] });
      let answered;
      try { answered = ran.status === 0 ? JSON.parse(ran.stdout.toString('utf8')) : null; } catch { answered = null; }
      if (!Array.isArray(answered) || answered.length !== group.length) continue;
      group.forEach(({ folder, main, pattern }, at) => {
        if (!Array.isArray(answered[at])) return;
        const scope = JSON.stringify([folder, main]);
        if (!answers.has(scope)) answers.set(scope, new Map());
        answers.get(scope).set(pattern, answered[at]);
      });
    }
    for (const [scope, found] of answers) {
      const size = [...found].reduce((sum, [pattern, paths]) => sum + pattern.length * 2 + 64
        + paths.reduce((one, path) => one + path.length * 2 + 32, 0), 0);
      if (size > 1 << 24) continue;
      if (preparedSearches.has(scope)) { preparedSearchBytes -= preparedSearches.get(scope).size; preparedSearches.delete(scope); }
      while (preparedSearches.size && (preparedSearches.size >= 16 || preparedSearchBytes + size > 1 << 24)) {
        const first = preparedSearches.keys().next().value;
        preparedSearchBytes -= preparedSearches.get(first).size; preparedSearches.delete(first);
      }
      preparedSearches.set(scope, { answers: found, size }); preparedSearchBytes += size;
    }
  };
  const searchText = (folder, main, pattern) => {
    const prepared = preparedSearches.get(JSON.stringify([folder, main]));
    if (!prepared?.answers.has(pattern)) return git(folder, searchArgs(pattern, main));
    return prepared.answers.get(pattern).map(path => main + ':' + path + '\0').join('');
  };
  // Many paths of the judged tree in one read: the scope is checked once before and once after, the staged index is
  // listed once, and the blobs come from one batch. Answers a Map of path to bytes (a copy), or null where not regular.
  const readTargets = (paths) => {
    assertScope();
    const before = tree === ':' ? indexGeneration() : undefined;
    const staged = tree === ':' ? stagedIndex() : undefined;
    prepareTargetReads(paths, staged);
    const states = paths.map((path) => inspectTarget(path, () => staged));
    assertScope();
    if (tree === ':' && (before === null || before !== indexGeneration())) throw new Error('the staged index changed during the repository judgment');
    return new Map(paths.map((path, at) => [path, states[at].state === 'regular' ? copiedBytes(states[at].bytes) : null]));
  };
  const api = {
    prepareCodeSearch,
    readTargets,
    self,
    repositoryName,
    checkout,
    mainOf,
    repositoryOrigin(name) {
      const folder = checkout(name);
      return folder ? git(folder, ['remote', 'get-url', 'origin'])?.trim() ?? null : null;
    },
    sourcePaths(source) {
      const folder = checkout(source?.repository);
      const prefix = relativeParts(source?.path);
      const metadata = folder && prefix && treeAt(folder, source?.commit);
      if (!metadata || metadata.entries.get(source.path)?.type !== 'tree') return null;
      return [...metadata.entries].filter(([path, entry]) => path.startsWith(`${source.path}/`)
        && entry.type === 'blob' && /^100(?:644|755)$/.test(entry.mode)).map(([path]) => path).sort();
    },
    repositoryCommit(name, commit) {
      if (!repositoryName(name) || !/^[0-9a-f]{7,64}$/.test(commit ?? '')) return null;
      // Historical captures can outlive a branch or a replacement of main.
      // Resolve their immutable object here; the fresh search binds main apart.
      return resolveCommit(checkout(name), commit);
    },
    publishedCommit(name) {
      const folder = checkout(name);
      return folder ? git(folder, ['rev-parse', '--verify', '-q', 'refs/remotes/origin/main^{commit}'])?.trim() ?? null : null;
    },
    pathOf,
    snapshotSpan,
    assertScope,
    targetState,
    isAncestor: ancestor,
    hasCommit(ref) { return Boolean(resolveCommit(here, ref)); },
    mergeBase(before, after) { return git(here, ['merge-base', before, after])?.trim() ?? null; },
    commitIsAncestor(before, after) { return git(here, ['merge-base', '--is-ancestor', before, after]) !== null; },
    listPaths({ untracked = false } = {}) {
      assertScope();
      const args = tree === undefined ? ['ls-files', '-z', '--cached', ...(untracked ? ['--others', '--exclude-standard'] : [])]
        : tree === ':' ? ['ls-files', '-z'] : ['ls-tree', '-r', '-z', '--name-only', judgedCommit()];
      // A staged listing is kept for the index generation it was read at; a commit's for good; files on disk are read each time.
      const generation = tree === ':' ? indexGeneration() : tree === undefined ? null : 'commit';
      const key = JSON.stringify(args);
      if (generation === null || listings.get(key)?.generation !== generation) {
        const listed = git(here, args, { index: tree === ':' });
        if (listed === null) throw new Error('the declared repository paths could not be read');
        listings.set(key, { generation, paths: listed.split('\0').filter(Boolean) });
      }
      assertScope();
      return [...listings.get(key).paths];
    },
    changesOf(span) {
      span = snapshotSpan(span);
      const diff = span.staged
        ? ['diff', '--cached', '--no-renames', '--numstat', '-z', '--diff-filter=AM', span.head]
        : ['diff', '--no-renames', '--numstat', '-z', '--diff-filter=AM', span.from, span.to];
      const read = (args) => {
        assertScope();
        const listed = git(here, args, { index: Boolean(span.staged) });
        assertScope();
        if (listed === null) throw new Error('the declared repository changes could not be read');
        return listed.split('\0').filter(Boolean);
      };
      // --raw gives each path's status (`:old new object object A\0path`), then --numstat its added lines.
      const fields = read([...diff, '--raw']);
      const added = new Set(), changes = [];
      for (let at = 0; at < fields.length; at += 1) {
        if (fields[at].startsWith(':')) {
          if (fields[at].endsWith(' A')) added.add(fields[at + 1]);
          at += 1;
          continue;
        }
        const [plus, , ...rest] = fields[at].split('\t');
        changes.push({ path: rest.join('\t'), lines_added: plus === '-' ? 0 : Number(plus) });
      }
      return changes.map((change) => ({ path: change.path, added: added.has(change.path), lines_added: change.lines_added }));
    },
    readSource(source) {
      const path = source?.repository && source?.commit ? pathOf(source) : null;
      return path ? copiedBytes(regularAtCommit(source.commit, path, checkout(source.repository))) : null;
    },
    readTarget(path) {
      const state = targetState(path);
      return state.state === 'regular' ? state.bytes : null;
    },
    retirementOf(source) {
      const path = pathOf(source);
      if (!path) return { state: 'unreadable' };
      // The local main/HEAD fallback used by searches is not proof of external publication.
      const sameRepository = repositoryName(source.repository) === self;
      const folder = sameRepository ? null : checkout(source.repository);
      const published = folder && resolveCommit(folder, 'refs/remotes/origin/main');
      const state = sameRepository ? inspectTarget(path)
        : published ? inspectAtCommit(folder, published, path) : { state: 'unreadable' };
      return state.state === 'regular' ? { state: 'regular', bytes: copiedBytes(state.bytes) } : { state: state.state };
    },
    targetAtCommit,
    sameFileIdentity,
    baselineHistory(commit, paths) {
      if (!completeHistory()) return null;
      const base = resolveCommit(here, commit);
      const tips = historyTips();
      if (!base && !tips.length && commit === 'HEAD' && (tree === undefined || tree === ':')
          && git(here, ['symbolic-ref', '--quiet', 'HEAD'])
          && git(here, ['rev-list', '--all', '--reflog', '--max-count=1']) === '') {
        return { ancestor: true, allEarlierOrParallelContent: true,
          targets: paths.map((path) => ({ path, atBaseline: null, before: [], parallel: [], contentBeforeBaseline: false,
            introductionsOrdered: true })) };
      }
      if (!base || !tips.length) return null;
      const index = historyIndex();
      if (!index) return null;
      if (!tips.some((tip) => ancestor(base, tip))) return { ancestor: false, targets: [] };
      const targets = paths.map((path) => {
        const lineage = renameLineage(base, path);
        if (!lineage) return null;
        const { then, names } = lineage;
        const events = names.flatMap((name) => [...(index.paths.get(name)?.values() ?? [])].map((event) => ({ ...event, name })));
        // A parallel branch may adapt and then revert or discard a path. Inspect its content events, not just
        // introduction or merge-tip bytes. Only strict descendants of the baseline are allowed to adapt freely.
        const earlierOrParallel = events.filter((one) => one.content && (one.revision === base || !ancestor(base, one.revision)));
        const before = earlierOrParallel.map((one) => copiedBytes(regularAtCommit(one.revision, one.name)));
        return {
          path,
          atBaseline: copiedBytes(regularAtCommit(base, then)),
          before,
          contentBeforeBaseline: earlierOrParallel.some((one) => one.revision !== base),
          parallel: earlierOrParallel.flatMap((one, index) => ancestor(one.revision, base) ? [] : [before[index]]),
          introductionsOrdered: events.filter((one) => one.introduced).every((one) => ancestor(one.revision, base) || ancestor(base, one.revision)),
        };
      });
      return targets.some((one) => one === null) ? null : { ancestor: true, allEarlierOrParallelContent: true, targets };
    },
    lives(repository, path) {
      const folder = checkout(repository);
      const main = mainOf(repository);
      if (!folder || !main) return null;
      return git(folder, ['cat-file', '-e', `${main}:${path}`]) !== null;
    },
    searchCode(repository, pattern) {
      const folder = checkout(repository);
      const main = mainOf(repository);
      if (!folder || !main) return null;
      const found = searches(`${folder}\0${main}\0${pattern}`, () => {
        const byText = searchText(folder, main, pattern);
        const metadata = treeAt(folder, main);
        if (byText === null || metadata === null) return null;
        const hits = new Set(byText.split('\0').filter(Boolean).map((line) => line.slice(main.length + 1)));
        const matcher = new RegExp(pattern, 'i');
        for (const [path, entry] of metadata.entries) if (entry.type !== 'tree' && matcher.test(path)) hits.add(path);
        return [...hits].sort();
      });
      return found === null ? null : [...found];
    },
  };
  if (initialContext) {
    for (const [name, method] of Object.entries(api)) if (typeof method === 'function') {
      api[name] = (...args) => {
        currentContext();
        const answer = method(...args);
        currentContext();
        return answer;
      };
    }
  }
  return api;
}

if (process.argv[1] && process.argv[2] === '--search-each' && import.meta.url === `file://${realpathSync(process.argv[1])}`) {
  process.stdout.write(JSON.stringify(await searchEach(JSON.parse(readFileSync(0, 'utf8')))));
}
