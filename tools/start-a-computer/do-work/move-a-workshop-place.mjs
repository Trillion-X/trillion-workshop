// tools/start-a-computer/do-work/move-a-workshop-place.mjs
//
// The one place step: moves a computer's Workshop place to another commit with no moment the engine refuses a keyed run, with
// no live place any other program can switch, and with the place path always a real folder.
//
//   node move-a-workshop-place.mjs --command CLI --pin PIN --commit SHA --repo REPO --trees FOLDER --place FOLDER
//                                  --modules FOLDER --check-import FILE [--check-run FILE --check-says TEXT] [--wf PROGRAM]
//                                  --move-variable NAME [--label workshop] [--packages tools]
//   node move-a-workshop-place.mjs --command CLI --pin PIN --commit SHA --at COMMIT_FOLDER --cards-repo REPO [--label workshop] [--packages tools]
//   node move-a-workshop-place.mjs --command CLI --pin PIN --commit SHA --repo REPO --store FOLDER --modules FOLDER [--label workshop] [--packages tools]
//
// CLI is the person's engine command (it runs `CLI run-an-engine-operation tools:place JSON --address @tools --pin PIN`), and
// NAME the environment variable the place's ref guard admits a pin move by (set to 1 for this program's own git commands): a
// shared tool names no product, so both come from the person who runs it.
//
// Why (Dec 2 2026): the engine hands a held value to a tool of an account place only when the tool's code is code the place's
// owner kept (the engine's account_sources.rs, `tools:place` seals every tool's code digest). A place changed where it is
// (`git checkout` in the folder the engine reads, or a link switched under it) serves new code before anyone keeps it: on a
// server the tree switched at 2:45:44 PM CST and was kept at 2:47:26, and every keyed run between was refused, which stopped a
// video lane; on a Mac the same gap lasted seconds, and the place was a checkout any program could switch (two did, 3:23 PM).
// And the place path is never a link: Node gives a program its own address (import.meta.url) with every link resolved and its
// command line (argv[1]) as typed, so the Workshop's programs that run only when the two are the same did nothing at all when
// run through a link (7:28-7:45 PM CST, the Files stream was down).
//
// The two ways a commit is laid out:
//  - `--repo REPO --trees FOLDER --place FOLDER` (a person's computer, run by its owner). REPO is a git repository with no
//    checkout of its own (bare), so nothing can be switched in it. Every commit folder is its linked checkout
//    (`git worktree add --detach`, objects shared, nothing copied), with its packages linked in (below), whole (at the commit,
//    with no change), and read-only: no write bit on any file or folder, nor on its HEAD and index in REPO (read-only files alone
//    do not hold a checkout still: git then leaves the files and still moves HEAD, exiting 0). A move:
//    1. lays the commit out at `~/TREES/<commit>`, prepares any tool-owned pages, and checks one import from it.
//       After both trees pass their checks the engine keeps this tree (`{"home":
//       "TREES/<commit>"}`). That folder never moves, so the engine's place never changes under it; the keeping seals the new
//       code before the engine's entry names it and carries the digests of the place before (`before`), so a run resolving the
//       old entry between the engine's two writes is still given its value.
//    2. lays the same commit out again at `~/PLACE.next-<commit>`, the folder every other reader will read by the place path,
//       and checks one import (`--check-import`) and, when given, that one program run from it (`--check-run FILE`, given `{}`
//       on its input) says `--check-says` within 20 s. If either check fails, neither tree is activated.
//    3. trades the names of that folder and `~/PLACE` in one step (swap-two-names.py: renamex_np RENAME_SWAP on macOS,
//       renameat2 RENAME_EXCHANGE on Linux), so the place path is never missing and never a link. The folder that was the
//       place gets the name `~/PLACE.was-<its commit>` (or `-<time>` when it is no checkout), and git is told where both
//       checkouts are now (`git worktree repair`). The checks run again through the place path.
//    The first move, with no folder at `~/PLACE`, renames the new folder into place. A PLACE that is a link is refused.
//    Packages: a checkout holds none of its own (git lays out only what it tracks), and a program run from it imports them
//    (Dec 2 2026, 7:38 PM CST: the first read-only tree had none, and every Node run from the place failed with
//    ERR_MODULE_NOT_FOUND). So they are installed once per lockfile identity, the BLAKE3 of every package-lock.json the checkout
//    tracks (each path and its bytes), into `~/MODULES/<identity>/<the lock's folder>/node_modules` with `npm ci` from the
//    checkout's own package.json and lock, and each checkout links `node_modules` beside each of its locks to that install
//    before it is made read-only (the package links and recorded tool-owned page folders are the only generated entries).
//    What goes after a move: commit folders under TREES that are neither the new one, nor the place the engine kept before (its
//    answer's `before`; an answer that names none removes none), nor a tree a live run reads (one run, one tree: wf names each
//    run's tree, {sha, path}, when the run starts, and every step of the run reads that tree, so a build that crosses a move
//    keeps reading the commit it began on; Dec 2 2026, 11:19-11:49 PM CST, a build mixed two trees across a move). With
//    `--wf PROGRAM`, `PROGRAM runs --live-trees` names those trees, and wf alone says which runs are live. Without `--wf`
//    or a whole list from it, no commit folder is removed in that move. `PLACE.was-*` checkouts of REPO but the newest; and installs
//    no checkout links to. A folder that is no checkout of REPO is never removed. TREES, PLACE and MODULES are relative to the
//    home folder, so one layout serves the same place on any of the person's computers.
//  - `--at COMMIT_FOLDER` (a server): the computer's row unit lays the commit out (a Workshop place unit lays it at
//    <its state folder>/commits/<commit>, read-only to the engine), and this keeps it.
//  - `--repo REPO --store FOLDER --modules FOLDER` (a person's computer that keeps no checkout as its place, Dec 9 2026, T18-14).
//    REPO is any git repository on this computer that holds the commit (its objects are read, its checkout is never touched), and
//    STORE and MODULES are absolute folders. The commit is laid out as one installed tree, `STORE/<identity>`, where identity is
//    the BLAKE3 of the files `git archive` makes (tools/content-identity manifestIdentity, the identity free Trillion's
//    installed_artefact keeps, so one tree is one folder however many times it is installed), with `STORE/records/<identity>.json`
//    naming it ({tool_id, source_commit, artefact_hash, store_path, read_only, pinned_by}, as installed_artefact reads it). It is
//    extracted into a folder of its own, its npm packages are linked as for the first form (installed once per lockfile identity
//    under MODULES), its tool-owned pages are built, then no file or folder of it keeps a write bit, and it is renamed to its
//    identity. A tree that is there already is checked against its record and left. The engine keeps `{at: STORE/<identity>}`
//    sealed (a tree made by git archive has no git folder, so the engine names no commit; the identity and the record's
//    source_commit say which bytes and which commit). Nothing is removed here: which old trees go is the caller's, who knows
//    which runs and which kept place still read them.
// Either way the engine's answer must be sealed (and, for a git folder, name the commit), or the move is refused (exit 1), the place stays as it
// was, and the summary says why. A branch or HEAD move in a Workshop place needs the ref guard's pin-move variable set to 1
// (places.txt): this program is the pin owner's move and sets it (--move-variable) for its own git commands only.
//
// Standing switches: before anything is kept, the engine's wake list (`CLI list-the-tool-wakes --pin PIN`) is read, and a move
// whose commit's cards add a needs_input name to the wake of a switch that stands is refused by name with exit 3, nothing kept
// (the engine would stop that switch standing until someone switches it on again with the new input, which this program cannot
// know). The cards are read from the repository's objects (--repo, or --cards-repo for a server move). After the move the list
// is read again, and the summary's `switches_fell` names every switch that stood before and stands no longer, except a switch
// someone switched off since the first read (the list's `switch_history` names who and when; `switches_switched_off` names those)
// and a switch whose tool the commit no longer declares (a deleted card or workflow recipe): `switches_retired` names those, but only a switch that
// wakes on `workflow-chosen` (the row router's fact); a deleted tool's other wake is refused like a changed one (exit 3).
// A wake that a card of a tool the commit keeps no longer declares is retired by the commit too (`switches_retired`); when the
// card gives the tool another wake on the same fact, the wake was renamed, and the move is refused (exit 3) with the exact
// `switch-on-a-tool-wake` command, because the engine shows a switch's input only as a hash and it cannot be carried.
//
// One mover per computer: a run that finds another run of this program for the same --pin on this computer is refused before
// it reads or lays out anything, with exit 4 and `{ refused, a_mover_is_running: { pid, target } }` on stdout, whoever started
// either run (a workflow, a person, a shell). The list of running processes is the lock: it cannot be left behind by a run that
// died, and two runs that start in the same instant each see the other and both stop, so two never move one place together
// (Dec 4 2026, 12:24 AM CST: a hand run and the place workflow's run moved the Mac's place at the same time).
// Prints one JSON summary: { commit, place, kept: <the engine's answer without approvals_kept>, modules?: {identity, home,
// made}, placed?: {folder, was}, removed: [folders] }.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, loadavg } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeHashCodeHexFromChunks } from '../../content-identity/read-data/identity.mjs';
import { manifestIdentity, tarFiles } from '../../content-identity/read-data/manifest.mjs';
import { readProcessSnapshotSync, checkedSnapshot } from '../../running-programs/read-data/process-snapshot.mjs';
export { readProcessSnapshotSync };

const COMMIT = /^[0-9a-f]{40}$/;
const ORDINARY = text => typeof text === 'string' && text !== '' && !isAbsolute(text) &&
  text.split('/').every(part => part !== '' && part !== '.' && part !== '..');
const refused = message => Object.assign(new Error(message), { refused: true });

/** The command line as named fields; a field given twice, or one this program does not take, is refused. */
export function readArguments(argv) {
  const known = new Set(['command', 'pin', 'commit', 'repo', 'trees', 'place', 'modules', 'check-import', 'check-run', 'check-says', 'wf',
    'at', 'label', 'packages', 'move-variable', 'cards-repo', 'store']);
  const fields = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index]?.replace(/^--/, '');
    if (!argv[index]?.startsWith('--') || !known.has(name) || fields[name] !== undefined || argv[index + 1] === undefined) {
      throw refused(`unknown or repeated argument ${argv[index]}`);
    }
    fields[name] = argv[index + 1];
  }
  const { command, pin, commit, repo, trees, place, modules, at, store, label = 'workshop', packages = 'tools' } = fields;
  const { 'move-variable': moveVariable, 'check-import': checkImport, 'check-run': checkRun, 'check-says': checkSays, wf } = fields;
  if (!command) throw refused('--command names the engine command that keeps the place');
  if (!pin) throw refused('--pin names the computer whose engine keeps the place');
  if (!COMMIT.test(commit ?? '')) throw refused('--commit is one 40-hex commit id');
  if (store !== undefined) {
    if ([at, trees, place, checkImport, checkRun, checkSays, wf, moveVariable].some(field => field !== undefined)) {
      throw refused('--store takes --repo and --modules only, not --at, --trees, --place, --check-import, --check-run, --check-says, --wf or --move-variable');
    }
    if (![repo, store, modules].every(folder => typeof folder === 'string' && isAbsolute(folder))) {
      throw refused('--store names one absolute folder, with --repo and --modules absolute folders as well');
    }
    return { command, pin, commit, repo, modules, store, label, packages, cardsRepo: fields['cards-repo'] ?? repo };
  }
  const local = [repo, trees, place, modules, checkImport, checkRun, checkSays, moveVariable].some(field => field !== undefined);
  if ((at === undefined) === !local) throw refused('give --at COMMIT_FOLDER, or --repo REPO with --trees, --place and --modules, or --repo REPO with --store and --modules');
  if (at !== undefined && !isAbsolute(at)) throw refused('--at is one absolute folder');
  if (at === undefined && (!repo || !ORDINARY(trees) || !ORDINARY(place) || !ORDINARY(modules))) {
    throw refused('--repo names a repository, and --trees, --place and --modules three folders relative to the home folder');
  }
  if (at === undefined && !ORDINARY(checkImport)) throw refused('--check-import names one file of the tree that must import');
  if ((checkRun === undefined) !== (checkSays === undefined) || (checkRun !== undefined && !ORDINARY(checkRun))) {
    throw refused('--check-run names one program of the tree, and --check-says what it must say');
  }
  if (wf !== undefined && (at !== undefined || !isAbsolute(wf))) throw refused('--wf names the workflow program by its absolute path, on a person\'s computer');
  if (at === undefined && !/^[A-Z_][A-Z0-9_]*$/.test(moveVariable ?? '')) throw refused('--move-variable names the variable the ref guard admits a pin move by');
  const cardsRepo = fields['cards-repo'] ?? repo;
  if (cardsRepo === undefined) throw refused('--cards-repo names a repository on this computer that holds the commit, to read its cards (a server move)');
  return { command, pin, commit, repo, trees, place, modules, checkImport, checkRun, checkSays, wf, at, label, packages, moveVariable, cardsRepo };
}

/** git in `repo`; `move` names the ref guard's pin-move variable, set to 1 for this command only. */
const git = (repo, args, { move } = {}) => execFileSync('git', ['-C', repo, ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: move ? { ...process.env, [move]: '1' } : process.env, maxBuffer: 256 * 1024 * 1024,
}).trim();

/** The folders a tree is made of: its files, and its own folder in the repository (its HEAD and index). */
const partsOf = folder => [folder, git(folder, ['rev-parse', '--absolute-git-dir'])];

/**
 * Give or take the write bits of every file and folder of a tree, its own git folder included. Read-only files alone do not
 * hold a tree still: git then leaves the files and still moves HEAD (it says it could not unlink them and exits 0), so HEAD
 * and the index are read-only too, and a checkout, reset or commit in the tree fails as a whole.
 */
const writable = (folder, yes) => {
  for (const part of partsOf(folder)) execFileSync('chmod', ['-R', yes ? 'u+w' : 'a-w', part], { stdio: ['ignore', 'pipe', 'pipe'] });
};

/** The folders (relative to the tree, '' for its top) holding a package-lock.json the tree tracks, sorted. */
function lockFolders(folder) {
  return git(folder, ['ls-files', '-z', '--', 'package-lock.json', '*/package-lock.json']).split('\0').filter(path => path === 'package-lock.json' || path.endsWith('/package-lock.json'))
    .map(path => dirname(path) === '.' ? '' : dirname(path)).sort();
}

/** The tree's own `node_modules` links, one beside each lock: the only untracked entries a tree holds. */
const moduleLinks = (folder, locks = lockFolders(folder)) => locks.map(lock => (lock ? `${lock}/node_modules` : 'node_modules'));

// The generated files belong to each tool. The receipt lives with this checkout's Git metadata.
const pageReceipt = folder => join(partsOf(folder)[1], 'workshop-pages.json');

function pageFolders(folder) {
  const receipt = pageReceipt(folder);
  if (!existsSync(receipt)) return [];
  const owners = JSON.parse(readFileSync(receipt, 'utf8'));
  if (!Array.isArray(owners) || owners.some(owner => typeof owner !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(owner))) {
    throw refused(`The generated Workshop page receipt is invalid in ${folder}`);
  }
  return [...new Set(owners)].map(owner => `tools/${owner}/show/built`);
}

function preparePages(folder, from) {
  const script = join(folder, 'tools/move-a-place-to-a-commit/do-work/prepare-workspace-pages.mjs');
  const receipt = pageReceipt(folder);
  if (!existsSync(script) || existsSync(receipt)) return;
  if (from) {
    for (const path of pageFolders(from)) cpSync(join(from, path), join(folder, path), { recursive: true, errorOnExist: true, force: false });
    if (existsSync(pageReceipt(from))) writeFileSync(receipt, readFileSync(pageReceipt(from)), { flag: 'wx' });
    return;
  }
  const ran = spawnSync(process.execPath, [script, realpathSync(folder)], { cwd: folder, encoding: 'utf8' });
  if (ran.status !== 0) throw refused(`Could not prepare tool-owned pages in ${folder}: ${(ran.stderr || '').trim().slice(0, 600)}`);
  const answer = JSON.parse(ran.stdout);
  if (!answer.skipped) writeFileSync(receipt, JSON.stringify(answer.owners), { flag: 'wx' });
}

/** A tree is at the commit, with only its package links and recorded page outputs. */
function whole(folder, commit) {
  const head = git(folder, ['rev-parse', 'HEAD']);
  if (head !== commit) throw refused(`${folder} is at ${head}, not ${commit}`);
  // A link is untracked (`??`), or ignored (`!!`) when an ignore rule names it as a file too: `node_modules/` names only folders.
  const links = new Set(moduleLinks(folder).flatMap(link => [`!! ${link}`, `!! ${link}/`, `?? ${link}`]));
  const pages = new Set(pageFolders(folder).map(path => {
    const output = join(folder, path);
    if (!lstatSync(output, { throwIfNoEntry: false })?.isDirectory()) throw refused(`The generated page folder is missing in ${folder}: ${path}`);
    return `!! ${path}/`;
  }));
  const changes = git(folder, ['status', '--porcelain', '--ignored=matching']).split('\n')
    .filter(line => line && !links.has(line) && !pages.has(line));
  if (changes.length) throw refused(`${folder} has changes and is not one commit's tree: ${changes[0]}`);
}

/**
 * What npm reads to install one lock's folder: its package.json and package-lock.json, and its npm settings (.npmrc) when the
 * folder keeps one (see-what-is-being-worked-on's says legacy-peer-deps, so npm installs no second React from its test
 * packages' peers; an install without it refuses that lock as missing React).
 */
const installInputs = (folder, lock) => ['package.json', 'package-lock.json', '.npmrc'].filter(name => name !== '.npmrc' || existsSync(join(folder, lock, name)));

/** The lockfile identity of a tree: the BLAKE3 (hex) of each tracked package-lock.json's path and bytes, and of the npm settings
 *  beside it when there are any, in path order. */
function lockIdentity(folder, locks = lockFolders(folder)) {
  const chunks = [];
  for (const lock of locks) {
    for (const name of installInputs(folder, lock).filter(name => name !== 'package.json')) {
      const path = lock ? `${lock}/${name}` : name;
      const bytes = readFileSync(join(folder, path));
      chunks.push(new TextEncoder().encode(`${path}\0${bytes.length}\0`), bytes);
    }
  }
  // The content-identity owner's BLAKE3, without its `1f:` prefix: the install folders keep the names they had.
  return makeHashCodeHexFromChunks(chunks).slice('1f:'.length);
}

/**
 * The packages for `folder`'s locks, installed once per lockfile identity under `modules`: each lock's folder gets the tree's
 * package.json, lock and npm settings (installInputs), then `npm ci`, all in a folder of its own that is renamed to the identity whole. Answers the install.
 */
function installed(folder, modules, locks = lockFolders(folder)) {
  const identity = lockIdentity(folder, locks);
  const home = join(modules, identity);
  if (existsSync(home)) return { identity, home, made: false };
  mkdirSync(modules, { recursive: true });
  const making = mkdtempSync(join(modules, `.making-${identity.slice(0, 12)}-`));
  try {
    for (const lock of locks) {
      const into = join(making, lock);
      mkdirSync(into, { recursive: true });
      for (const name of installInputs(folder, lock)) {
        if (!existsSync(join(folder, lock, name))) throw refused(`${join(lock, name)} is missing, so its packages can not be installed`);
        copyFileSync(join(folder, lock, name), join(into, name));
      }
      try {
        execFileSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: into, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        // npm prints its usage after the cause, and a caller keeps only the end of this text: say which lock and what npm said first.
        const said = String(error.stderr).split('\n').filter(line => line.startsWith('npm error') && !/^npm error\s*$/.test(line)).slice(0, 4).join(' ');
        throw refused(`npm ci failed for the lock in ${lock || 'the top folder'}: ${said.slice(0, 500)}`);
      }
    }
  } catch (error) {
    rmSync(making, { recursive: true, force: true });
    throw error;
  }
  renameSync(making, home);
  return { identity, home, made: true };
}

/** Link each lock's `node_modules` in the tree to the install; a link there already must name it. */
function linkModules(folder, home, locks = lockFolders(folder)) {
  for (const link of moduleLinks(folder, locks)) {
    const at = join(folder, link), target = join(home, link);
    let named = null;
    try { named = readlinkSync(at); } catch { /* none yet */ }
    if (named === target) continue;
    if (named !== null || existsSync(at)) throw refused(`${at} is not the link to ${target}`);
    symlinkSync(target, at);
  }
}

/** The install a tree's `link` names (the link's target without the link's own path), or null. */
function installOf(tree, link) {
  let target;
  try { target = readlinkSync(join(tree, link)); } catch { return null; }
  return target.endsWith(`/${link}`) ? target.slice(0, -(link.length + 1)) : null;
}

/** One Node import from the tree must succeed before anything moves. */
function importCheck(folder, file) {
  const ran = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import(process.argv[1])', pathToFileURL(join(folder, file)).href],
    { cwd: folder, encoding: 'utf8', timeout: 120_000 });
  if (ran.status !== 0) throw refused(`${file} does not import from ${folder}, so nothing moved: ${(ran.stderr || '').trim().split('\n').slice(0, 3).join(' ')}`);
}

/**
 * Lay the commit out as a read-only linked checkout of `repo` at `folder` (unless it is there whole already), with its
 * packages installed and linked. Answers the install.
 */
function layOut(repo, folder, commit, move, modules, pagesFrom) {
  if (git(repo, ['rev-parse', '--is-bare-repository']) !== 'true') {
    throw refused(`${repo} has a checkout of its own, which any program could switch; the trees come from a bare repository`);
  }
  if (!existsSync(folder)) {
    try {
      git(repo, ['cat-file', '-e', `${commit}^{commit}`]);
    } catch {
      git(repo, ['fetch', '-q', 'origin', commit]);
    }
    git(repo, ['worktree', 'add', '-q', '--detach', folder, commit], { move });
  }
  // Read-only from the moment it exists: a Python run from a tree that may write writes __pycache__ into it, and the tree
  // is then no commit's whole tree (Dec 3 2026: 8 __pycache__ folders in tree 78a813fed, one in the place, each failing a move).
  writable(folder, false);
  whole(folder, commit);
  const install = installed(folder, modules);
  // Writable only while this program links the packages and prepares the tool-owned pages, then read-only again.
  writable(folder, true);
  try {
    linkModules(folder, install.home);
    preparePages(folder, pagesFrom);
  } finally {
    writable(folder, false);
  }
  whole(folder, commit);
  return install;
}

/** Whether `commit` is in `repo`'s objects; a commit it lacks is fetched from origin once. */
function haveCommit(repo, commit) {
  try {
    git(repo, ['cat-file', '-e', `${commit}^{commit}`]);
  } catch {
    git(repo, ['fetch', '-q', 'origin', commit]);
  }
}

/** The record of an installed tree: free Trillion's installed_artefact record, `records/<identity>.json` under the store. */
const treeRecord = (commit, identity) => ({ tool_id: 'tool:the-workshop', source_commit: commit, artefact_hash: identity, store_path: identity, read_only: true, pinned_by: [] });

/**
 * Lay `commit` out as an installed tree (the third form, above): `store/<identity>` read-only, `store/records/<identity>.json`.
 * Answers { identity, folder, record, modules, made }. A tree already there is checked against its record and left; a record
 * for another commit or another identity is refused, never overwritten.
 */
export function installTree({ repo, commit, store, modules }) {
  haveCommit(repo, commit);
  const archive = execFileSync('git', ['-C', repo, 'archive', '--format=tar', commit], { maxBuffer: 2 ** 31 - 1 });
  const files = tarFiles(archive);
  const identity = manifestIdentity(files);
  const folder = join(store, identity), record = join(store, 'records', `${identity}.json`);
  const expected = treeRecord(commit, identity);
  if (existsSync(folder) || existsSync(record)) {
    const held = existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')) : null;
    if (!existsSync(folder) || JSON.stringify(held) !== JSON.stringify(expected)) {
      throw refused(`${folder} or its record is there but is not the tree of ${commit}: ${JSON.stringify(held)}`);
    }
    return { identity, folder, record, made: false };
  }
  mkdirSync(join(store, 'records'), { recursive: true });
  const making = mkdtempSync(join(store, '.installing-'));
  try {
    const extracted = spawnSync('tar', ['-x', '-C', making], { input: archive, maxBuffer: 64 * 1024 * 1024 });
    if (extracted.status !== 0) throw refused(`the files of ${commit} did not unpack: ${String(extracted.stderr).trim().slice(0, 300)}`);
    const locks = files.map(([path]) => path).filter(path => path === 'package-lock.json' || path.endsWith('/package-lock.json'))
      .map(path => (dirname(path) === '.' ? '' : dirname(path))).sort();
    const install = installed(making, modules, locks);
    linkModules(making, install.home, locks);
    const pages = join(making, 'tools/move-a-place-to-a-commit/do-work/prepare-workspace-pages.mjs');
    if (existsSync(pages)) {
      const ran = spawnSync(process.execPath, [pages, realpathSync(making)], { cwd: making, encoding: 'utf8' });
      if (ran.status !== 0) throw refused(`could not prepare tool-owned pages for ${commit}: ${(ran.stderr || '').trim().slice(0, 600)}`);
    }
    execFileSync('chmod', ['-R', 'a-w', making], { stdio: ['ignore', 'pipe', 'pipe'] });
    renameSync(making, folder);
    writeFileSync(record, `${JSON.stringify(expected, null, 2)}\n`, { mode: 0o444, flag: 'wx' });
    return { identity, folder, record, modules: install, made: true };
  } catch (error) {
    if (existsSync(making)) {
      execFileSync('chmod', ['-R', 'u+w', making], { stdio: ['ignore', 'pipe', 'pipe'] });
      rmSync(making, { recursive: true, force: true });
    }
    throw error;
  }
}

/** Keep the place with the engine at `pin`, and check the answer names the commit and is sealed. */
function keep({ command, pin, label, packages, commit }, place, { names = 'commit' } = {}) {
  const input = JSON.stringify({ source: label, place, packages });
  const printed = execFileSync(command, ['run-an-engine-operation', 'tools:place', input, '--address', '@tools', '--pin', pin], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const start = printed.indexOf('{');
  if (start < 0) throw refused(`the engine answered no place: ${printed.trim().slice(0, 300)}`);
  const { approvals_kept: _approvals, ...kept } = JSON.parse(printed.slice(start));
  if (names === 'commit' && kept.commit !== commit) throw refused(`the engine kept commit ${kept.commit}, not ${commit}: ${JSON.stringify(kept)}`);
  if (names === 'folder' && kept.place?.at !== place.at) throw refused(`the engine kept ${JSON.stringify(kept.place)}, not ${place.at}: ${JSON.stringify(kept)}`);
  if (kept.sealed !== true) throw refused(`the engine kept the place unsealed, so it holds no value: ${JSON.stringify(kept)}`);
  return kept;
}

/** The folder a kept place names: `home` under the home folder, `at` as it is. */
const folderOf = place => (place?.home !== undefined ? join(homedir(), place.home) : place?.at);

/** One program of the checkout, given `{}` on its input, must say `says` within 20 s (it may still be running then). */
function runCheck(folder, file, says) {
  const ran = spawnSync(process.execPath, [join(folder, file)], { input: '{}', cwd: '/', encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL' });
  const said = `${ran.stdout || ''}${ran.stderr || ''}`;
  if (!said.includes(says)) throw refused(`${file} run from ${folder} did not say "${says}": ${said.trim().split('\n').slice(0, 3).join(' ')}`);
}

/** `first` and `second` trade names in one step of the file system. */
function swap(first, second) {
  const helper = fileURLToPath(new URL('./swap-two-names.py', import.meta.url));
  const ran = spawnSync('python3', ['-I', helper, first, second], { encoding: 'utf8' });
  if (ran.status !== 0) throw refused(`the place path did not trade names: ${(ran.stderr || ran.stdout || '').trim()}`);
}

/**
 * Tell git where renamed checkouts of `repo` are now, in one `git worktree repair` of them all (it says what it fixed on its
 * error output, and can exit non-zero when one checkout's record named the other's folder), then check that git lists each
 * where it is. Their write bits are given back for the repair and taken again after.
 */
function repaired(repo, folders) {
  for (const folder of folders) writable(folder, true);
  try {
    spawnSync('git', ['-C', repo, 'worktree', 'repair', ...folders], { encoding: 'utf8' });
    const listed = new Set(git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter(line => line.startsWith('worktree '))
      .map(line => line.slice('worktree '.length)));
    for (const folder of folders) if (!listed.has(realpathSync(folder))) throw refused(`git does not list ${folder} after the repair`);
  } finally {
    for (const folder of folders) writable(folder, false);
  }
}

/**
 * The trees the runs that have not ended read: `WF runs --live-trees` prints one JSON array of `{run_id, sha, path}`, one per tree
 * a live run names. wf alone says which runs are live. Returns the paths, or `{ unknown: why }` when there is no whole list.
 */
export function liveTrees(wf) {
  if (wf === undefined) return { unknown: 'no wf program was given with --wf' };
  const ran = spawnSync(wf, ['runs', '--live-trees'], { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  if (ran.error || ran.status !== 0) return { unknown: `${wf} runs --live-trees ${ran.error ? ran.error.message : `exited ${ran.status}: ${String(ran.stderr).trim().split('\n').pop()}`}` };
  let listed;
  try {
    listed = JSON.parse(ran.stdout);
  } catch {
    return { unknown: `${wf} runs --live-trees printed no JSON` };
  }
  if (!Array.isArray(listed) || !listed.every(entry =>
    typeof entry?.run_id === 'string' && entry.run_id.length > 0 &&
    (entry.sha === null || (typeof entry.sha === 'string' && COMMIT.test(entry.sha.toLowerCase()))) &&
    typeof entry.path === 'string' && isAbsolute(entry.path))) {
    return { unknown: `${wf} runs --live-trees printed no list of {run_id, sha, path} with absolute paths` };
  }
  return listed.map(entry => entry.path);
}

/** Whether `folder` is a linked checkout of `repo` (its git folder is one of REPO's). */
/**
 * What running processes use, read once per move: every path a process holds (its working folder, its program and every
 * file it has open: `lsof -nP -F n`, the same set `lsof +D` gives one folder at a time, without walking each tree) and
 * every complete argv from the canonical process reader. Answers { paths, argv }, or { unknown: why } when either list cannot be read completely.
 * Why (Dec 3 2026): a move keeps one `PLACE.was-*` checkout and removes the one before it, and long-lived services run
 * from the place path (wake-sessions.mjs, send-files-from-this-computer.mjs); after a move they run from the .was folder,
 * and the next move removed it under them. A folder in use is kept and the summary says by what.
 */
export function processesUse({exec=spawnSync,snapshot=readProcessSnapshotSync}={}) {
  const files = exec('lsof', ['-nP', '-F', 'n'], { encoding: 'utf8', timeout: 120_000, maxBuffer: 512 * 1024 * 1024 });
  // A partial lsof result may prove use, but never proves that an old tree is free.
  if (files.error || files.status!==0 || String(files.stderr??'').trim() || !String(files.stdout).includes('\nn/')) return { unknown: 'The complete list of open files could not be read; old trees are retained.' };
  let listed;try {listed=checkedSnapshot(snapshot());}catch {return {unknown:'The process snapshot could not be read; old trees are retained.'};}
  if(listed?.list_complete!==true||!Array.isArray(listed.programs)||listed.programs.some(p=>!p.zombie&&!p.exited&&(p.command_complete!==true||!Array.isArray(p.argv))))
    return {unknown:'The complete process arguments could not be read; old trees are retained.'};
  const paths = String(files.stdout).split('\n').filter(line => line.startsWith('n/')).map(line => line.slice(1));
  return { paths, argv: listed.programs.filter(p=>!p.zombie&&!p.exited).flatMap(p=>p.argv) };
}

/** Who uses FOLDER (by its path now and its real path): the paths and command lines that name it or anything inside it. */
export function usersOf(folder, use) {
  const names = [...new Set([folder, existsSync(folder) ? realpathSync(folder) : folder])];
  const within = path => names.some(name => path === name || path.startsWith(name + sep));
  const named = names.map(name => new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[/\\s"'])`));
  return [...use.paths.filter(within).slice(0, 3).map(path => `open: ${path}`),
    ...use.argv.filter(line => named.some(pattern => pattern.test(line))).slice(0, 3).map(line => `argv: ${line.slice(0, 200)}`)];
}

/**
 * What COMMIT declares, read from REPO's objects (the same for a person's computer and a server): `tools`, the set of tool ids
 * it carries (each card's record payload id, and `workflow:<name>` for each tools/workflows/recipes/<name>.json), and `needs`,
 * a Map of `<tool> <wake id>` to its needs_input names. A card is a tools/<tool>/what-this-tool-does-and-how-to-run-it.json
 * whose records' payloads carry `wakes`.
 */
export function declarationsOf(repo, commit) {
  const paths = execFileSync('git', ['-C', repo, 'ls-tree', '-r', '--name-only', commit, 'tools'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).split('\n');
  const tools = new Set(paths.flatMap(path => {
    const recipe = /^tools\/workflows\/recipes\/([^/]+)\.json$/.exec(path);
    return recipe ? [`workflow:${recipe[1]}`] : [];
  }));
  const needs = new Map();
  const cards = new Map();  // tool id -> Map(wake id -> what it wakes on, see wakesOn), for each tool a card declares
  for (const card of paths.filter(path => /^tools\/[^/]+\/what-this-tool-does-and-how-to-run-it\.json$/.test(path))) {
    let records;
    try {
      records = JSON.parse(execFileSync('git', ['-C', repo, 'show', `${commit}:${card}`], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })).records ?? [];
    } catch {
      continue;  // a card that does not read declares nothing this check can use; the engine refuses it on its own
    }
    for (const { payload } of records) {
      if (typeof payload?.id === 'string') {
        tools.add(payload.id);
        if (!cards.has(payload.id)) cards.set(payload.id, new Map());
      }
      for (const wake of payload?.wakes ?? []) {
        if (typeof payload.id !== 'string' || typeof wake?.id !== 'string') continue;
        cards.get(payload.id).set(wake.id, wakesOn(wake.on?.fact));
        if (Array.isArray(wake.needs_input)) needs.set(`${payload.id} ${wake.id}`, wake.needs_input);
      }
    }
  }
  return { tools, needs, cards };
}

/** What a wake wakes on, as one comparable string: the fact kind and what it must match. A card declares exactly these two (the
 * engine's wake list adds its own derived fields, so a renamed wake is told by these alone). */
export function wakesOn(fact) {
  const sorted = value => (value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value);
  return JSON.stringify(sorted({ kind: fact?.kind ?? null, match: fact?.match ?? null }));
}

/** The switches that stand on the engine now (`CLI list-the-tool-wakes --pin PIN`): each { tool, id, needs_input, kind } (the fact kind it wakes on). */
// A failed read is read once more before the move is put back: on Dec 17 2026 two Mac moves were put back on one failed
// read each (place_moves 7576, a Node crash at 7:30 AM CST, and 7579, no answer in time at 8:03 AM CST), while the same
// list read whole at 7:38 AM CST.
export function standingSwitches(command, pin, options = {}) {
  return standingOf(wakeList(command, pin, options));
}

/** The standing switches of one read of the engine's wake list: switched on, and still standing on what their rows declare. */
const standingOf = listed => listed.wakes.filter(wake => wake.switched_on && wake.switch_stands)
  .map(wake => ({ tool: wake.tool, id: wake.id, needs_input: wake.needs_input ?? [], kind: wake.on?.fact?.kind, wakes_on: wakesOn(wake.on?.fact) }));

/**
 * What became of the switches that stood before a move (`standing`, read at `since_ms`), from one read of the wake list after
 * it (`listed`): `fell` names each that stands no longer, and `switched_off` each that someone switched off since, by the
 * engine's own note of that switch (the list's `switch_history`: who, and when), which is a person's choice and never the
 * move's doing. Dec 17 2026: a lane switched a wake off during the Mac's move and place_moves 7585 was put back for it.
 */
export function switchesFell(standing, listed, sinceMs) {
  const still = new Set(standingOf(listed).map(wake => `${wake.tool} ${wake.id}`));
  const offSince = new Map();
  for (const note of listed.switch_history ?? []) {
    const key = `${note.tool} ${note.id}`;
    if (note.at_ms >= sinceMs) offSince.set(key, note.on ? null : note);
  }
  const gone = standing.filter(wake => !still.has(`${wake.tool} ${wake.id}`));
  const off = wake => offSince.get(`${wake.tool} ${wake.id}`);
  return {
    fell: gone.filter(wake => !off(wake)).map(({ tool, id }) => ({ tool, wake: id })),
    switched_off: gone.filter(off).map(({ tool, id }) => ({ tool, wake: id, by: off({ tool, id }).by, at_ms: off({ tool, id }).at_ms })),
  };
}

/**
 * One read of the engine's wake list, asked up to `reads` times, each given `read_ms` and `between_ms` apart. A read takes
 * seconds (1.6 s on the Mac at load 32, 11:18 AM CST Dec 17 2026), so a read that has not answered in WAKE_LIST_READ_MS is
 * an engine that is not there, and the next read, a little later, finds the engine started again. Until Dec 17 2026 each read
 * waited 300 s: place_moves 7593 spent 11:03 to 11:13 AM CST on two reads while the Mac app was quit and opened again
 * (keep-the-mac-engine-running.log: not running at 11:07:09, its engine up at 11:07:24), and refused the move.
 */
const WAKE_LIST_READ_MS = 30_000, WAKE_LIST_READS = 8, WAKE_LIST_BETWEEN_MS = 15_000;
function wakeList(command, pin, { run = spawnSync, reads = WAKE_LIST_READS, read_ms: readMs = WAKE_LIST_READ_MS,
  between_ms: betweenMs = WAKE_LIST_BETWEEN_MS, sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } = {}) {
  let ran, listed;
  for (let read = 1; read <= reads; read += 1) {
    if (read > 1) sleep(betweenMs);
    ran = run(command, ['list-the-tool-wakes', '--pin', pin], { encoding: 'utf8', timeout: readMs, maxBuffer: 256 * 1024 * 1024 });
    const printed = String(ran.stdout ?? '');
    try {
      listed = JSON.parse(printed.slice(printed.indexOf('{')));
    } catch {
      listed = null;
    }
    if (ran.status === 0 && Array.isArray(listed?.wakes)) break;
  }
  if (ran.status !== 0 || !Array.isArray(listed?.wakes)) {
    throw refused(`the engine's wake list could not be read in ${reads} reads, so whether a switch would stop standing cannot be told: ${(ran.error?.message ?? String(ran.stderr)).trim().split('\n').pop()}`);
  }
  return listed;
}

/**
 * Standing switches whose wake the new cards give a needs_input name the wake does not need now: the engine's
 * declaration-change judge stops such a switch standing, and no fact starts that wake until someone switches it on again
 * with the new input. A switch's own id may carry a computer after a slash (a-workflow-was-chosen/elestio).
 */
export function switchesThatWouldFall(standing, needs) {
  return standing.flatMap(wake => {
    const declared = needs.get(`${wake.tool} ${wake.id.split('/')[0]}`) ?? [];
    const missing = declared.filter(name => !wake.needs_input.includes(name));
    return missing.length ? [{ tool: wake.tool, wake: wake.id, missing }] : [];
  });
}

/**
 * Standing switches whose tool the new commit does not declare at all (a card or a workflow recipe it deletes). The commit
 * retires the tool, so nothing of it runs from the new tree. A retired wake on `workflow-chosen` is no fall: that fact is
 * told by the row router for a workflow that lives on as a `workflow_recipes` row, and the standing `a-workflow-was-chosen`
 * (on `workflow-chosen-from-rows`) runs it from the row (Dec 9 2026, 1:30 AM CST: Workshop 0417a393 deleted the installed
 * copy of five such workflows; the readback counted their switches as fallen and put Elestio back, which blocked every
 * Workshop change). Any other retired wake is an entry (a-row-changed of the router, a-tool-ran, a-piece-to-run): nothing
 * but its own switch starts that work, so retiring it stops the work, and the move is refused by name (Dec 9 2026, 2:13 AM
 * CST: a move retired the router's two entry wakes, and no row change was routed on Elestio from 2:10 AM CST).
 * Answers { retired, entries, standing }: the chosen wakes the commit retires, the entry wakes it would stop, and the
 * rest, which must still stand after the move.
 */
export function switchesRetiredBy(standing, tools) {
  const undeclared = standing.filter(wake => !tools.has(wake.tool));
  return {
    retired: undeclared.filter(wake => wake.kind === 'workflow-chosen'),
    entries: undeclared.filter(wake => wake.kind !== 'workflow-chosen'),
    standing: standing.filter(wake => tools.has(wake.tool)),
  };
}

/**
 * Standing switches of a tool the commit still declares, whose wake (the switch's id before any slash) the tool's card no
 * longer declares: the engine drops such a switch with its declaration, so it stops standing on the move whatever is done.
 * Two cases (Dec 9 2026, place_moves 6355 and 6357: Workshop d28126cbf took two row-change wakes off a card that stays, and
 * their three switches were read as fallen, so Elestio was put back twice):
 * - the wake was removed: the card's owner retired it on purpose, so the commit retires the switch (`retired`), no fall;
 * - the wake was renamed: the card gives the same tool a wake under another id that wakes on the same fact and that no standing
 *   switch covers (`renamed`, with that id). The engine keeps no switch's input where this program can read it (the wake list
 *   shows only its hash), so the switch cannot be carried and the move is refused by name, with the exact command, exit 3.
 * Only tools a card declares are judged: a workflow recipe's wakes are not read here. Answers { retired, renamed, standing }.
 */
export function switchesOfRemovedWakes(standing, cards) {
  const covered = new Set(standing.map(wake => `${wake.tool} ${wake.id.split('/')[0]}`));
  const retired = [], renamed = [];
  const kept = standing.filter(wake => {
    const declared = cards.get(wake.tool);
    if (!declared || declared.has(wake.id.split('/')[0])) return true;
    const to = [...declared].find(([id, on]) => on === wake.wakes_on && !covered.has(`${wake.tool} ${id}`));
    (to ? renamed : retired).push(to ? { ...wake, to: to[0] } : wake);
    return false;
  });
  return { retired, renamed, standing: kept };
}

/** The command that switches a renamed wake on under its new id, the input being the switch's own (its names are `needs_input`). */
export function switchOnCommand({ tool, to, id }, command, pin) {
  const computer = id.includes('/') ? `/${id.split('/').slice(1).join('/')}` : '';
  return `${command} switch-on-a-tool-wake ${tool} ${to}${computer} --input - --pin ${pin}`;
}

function checkoutOf(repo, folder) {
  try {
    return dirname(dirname(git(folder, ['rev-parse', '--absolute-git-dir']))) === realpathSync(repo);
  } catch {
    return false;
  }
}

/** Take a laid-out checkout of `repo` down: the generated pages its receipt names, its package links, then git's removal. A
 * removal that fails leaves the folder read-only again, never writable and half taken apart, and throws. */
function takeDown(repo, folder, move) {
  writable(folder, true);
  try {
    for (const path of pageFolders(folder)) rmSync(join(folder, path), { recursive: true, force: true });
    for (const link of moduleLinks(folder)) if (lstatSync(join(folder, link), { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(join(folder, link));
    git(repo, ['worktree', 'remove', folder], { move });
  } catch (error) {
    if (existsSync(folder)) writable(folder, false);
    throw error;
  }
}

/** The linked checkouts of `repo` inside `parent`, by their folder. */
function linkedCheckouts(repo, parent) {
  const real = realpathSync(parent);
  return git(repo, ['worktree', 'list', '--porcelain']).split('\n')
    .filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length))
    .filter(folder => { const inside = relative(real, folder); return inside !== '' && !inside.startsWith('..') && !inside.includes(sep); });
}

/**
 * Why (Dec 3 2026, 6:52-9:45 PM CST): a place move brought a card that added needs_input ["this_computer"] to
 * tool:run-a-workflow's a-workflow-was-chosen; the standing switch lacked it, stopped standing, and no kept workflow started
 * for three hours, with no alarm. The mover cannot know the right new value, so it switches nothing on: it refuses the move
 * by name (exit 3, nothing kept), and after a move it names every switch that stood before and no longer stands.
 */
function switchesBefore(options) {
  const sinceMs = Date.now();
  const everything = standingSwitches(options.command, options.pin);
  const { tools, needs, cards } = declarationsOf(options.cardsRepo, options.commit);
  const { retired: ofDeletedTools, entries, standing: ofKeptTools } = switchesRetiredBy(everything, tools);
  const { retired: ofRemovedWakes, renamed, standing } = switchesOfRemovedWakes(ofKeptTools, cards);
  const retired = [...ofDeletedTools, ...ofRemovedWakes];
  const falling = [...switchesThatWouldFall(standing, needs),
    ...entries.map(({ tool, id }) => ({ tool, wake: id, missing: ['a card or workflow recipe that declares its tool (the commit deletes it)'] })),
    ...renamed.map(wake => ({ tool: wake.tool, wake: wake.id, missing: [`the wake ${wake.to} (renamed; switch it on with its old input: ${switchOnCommand(wake, options.command, options.pin)})`] }))];
  if (falling.length) {
    throw Object.assign(refused(`moving to ${options.commit} would stop ${falling.length} standing switch(es): ${falling
      .map(({ tool, wake, missing }) => `${tool} ${wake} needs ${missing.join(', ')}`).join('; ')}. Switch each on again with its new input, or give its work a wake that stays, then move.`),
    { exit: 3, switches_would_fall: falling });
  }
  return { standing, since_ms: sinceMs, retired: retired.map(({ tool, id }) => ({ tool, wake: id })) };
}

/** `switches_fell` and `switches_switched_off` of a move's summary (switchesFell), from the wake list read after it. */
function switchesAfter(options, { standing, since_ms: sinceMs }) {
  const { fell, switched_off: switchedOff } = switchesFell(standing, wakeList(options.command, options.pin), sinceMs);
  return { switches_fell: fell, switches_switched_off: switchedOff };
}

/**
 * Other runs of this program for PIN on this computer, from the complete canonical argv snapshot: a process whose program is
 * node and whose first argument is a move-a-workshop-place.mjs, with `--pin PIN`. A shell or a caller whose own command line
 * only names the program is not a mover. Answers [{ pid, target }], or throws when the process list cannot be read.
 */
export function moversRunning(pin, listed = readProcessSnapshotSync()) {
  // Every refusal says what made the list unavailable: the reader's reason and detail, how long it ran, the load on this
  // computer, or the one program whose command could not be read (Dec 11 2026: the same bare sentence refused the Mac's moves
  // for an hour and nothing said whether the reader timed out, failed, or met one program it could not describe).
  const uncertain=(why)=>{throw refused(`A complete process snapshot is unavailable (${why}; read took ${listed?.elapsed_ms??'an unknown number of'} ms; `
    +`load averages ${loadavg().map(x=>x.toFixed(1)).join('/')}), so another mover of this place cannot be ruled out.`);};
  listed=checkedSnapshot(listed);
  if(listed?.list_complete!==true||!Array.isArray(listed.programs))
    uncertain(`${listed?.reason??'the list was not complete'}${listed?.detail===undefined?'':` ${JSON.stringify(listed.detail)}`}`);
  const named=program=>`pid ${program.pid} ${JSON.stringify({name:program.name,executable:program.executable,exec_name:program.exec_name??null,existence:program.existence??null,existence_errno:program.existence_errno??null,command_complete:program.command_complete})}`;
  const node=program=>/^node(\.exe)?$/.test(String(program??'').replace(/ \(deleted\)$/,'').split('/').pop());
  const movers=[];
  for(const program of listed.programs) {
    if(program.pid===process.pid||program.zombie===true||program.exited===true)continue;
    if(program.command_complete!==true||!Array.isArray(program.argv)||!program.argv.length) {
      // An executable path may rule out Node, and so may the name the kernel gave the program at exec (Mac p_comm, which no
      // process can change); a display name or clipped argv may not. Dec 7 2026: one root Apple service libproc would not
      // describe (com.apple.NRD.UpdateBrainService) refused every move on the Mac, though the kernel named it at exec.
      // A script started by its #! line is named for the script (cut to 16 bytes), so a name the mover's own file name begins
      // with stays unknown.
      const executed=typeof program.executable==='string'&&program.executable?program.executable
        :typeof program.exec_name==='string'&&program.exec_name&&!'move-a-workshop-place.mjs'.startsWith(program.exec_name)
          ?program.exec_name:null;
      if(!executed||node(executed)||node(program.name))uncertain(`${named(program)} could not be ruled out as a Node program`);
      continue;
    }
    const [binary,file,...rest]=program.argv;
    if(!node(program.executable)&&!node(binary)&&!node(program.name))continue;
    if(file?.split('/').pop()!=='move-a-workshop-place.mjs') {
      // Unknown Node flag/loader forms that mention a mover are not proof of absence.
      if(rest.some(word=>word.split('/').pop()==='move-a-workshop-place.mjs'))uncertain(`${named(program)} names a mover through a form this guard does not read`);
      continue;
    }
    if(!rest.includes('--pin')||rest.some((word,index)=>word==='--pin'&&(typeof rest[index+1]!=='string'||rest[index+1].startsWith('--'))))uncertain(`${named(program)} is a mover with no readable --pin`);
    if(rest.some((word,index)=>word==='--pin'&&rest[index+1]===pin))
      movers.push({pid:program.pid,target:rest[rest.indexOf('--commit')+1]??null});
  }
  return movers;
}

export function move(options) {
  const { commit, repo, trees, place, modules, checkImport, checkRun, checkSays, wf, at, moveVariable: move } = options;
  const [running] = moversRunning(options.pin);
  if (running) {
    throw Object.assign(refused(`a mover for ${options.pin} is running (pid ${running.pid}, moving to ${running.target}); this run moves nothing`),
      { exit: 4, a_mover_is_running: running });
  }
  if (options.store !== undefined) {
    const tree = installTree(options);
    const standing = switchesBefore(options);
    const kept = { at: tree.folder };
    const summary = { commit, tree, place: kept, kept: keep(options, kept, { names: 'folder' }), removed: [], ...switchesAfter(options, standing) };
    summary.switches_retired = standing.retired;
    return summary;
  }
  if (at !== undefined) {
    const standing = switchesBefore(options);
    const kept = { at };
    const summary = { commit, place: kept, kept: keep(options, kept), removed: [], ...switchesAfter(options, standing) };
    summary.switches_retired = standing.retired;
    return summary;
  }
  const parent = join(homedir(), trees), tree = join(parent, commit), placed = join(homedir(), place), installs = join(homedir(), modules);
  let facts = null;
  try { facts = lstatSync(placed); } catch { /* no place yet: the first move */ }
  if (facts && !facts.isDirectory()) throw refused(`${placed} is not a folder (a link or a file): the place path is a real folder`);
  const checks = folder => {
    importCheck(folder, checkImport);
    if (checkRun !== undefined) runCheck(folder, checkRun, checkSays);
  };
  // 1. Prepare the engine's tree and generate its per-tool pages.
  const install = layOut(repo, tree, commit, move, installs);
  importCheck(tree, checkImport);
  // 2. Prepare and check the public path's tree before switching the engine to the new tree.
  const next = `${placed}.next-${commit}`;
  // Whatever refuses the move before the swap takes the public-path folder down with it.
  let standing, kept;
  try {
    layOut(repo, next, commit, move, installs, tree);
    checks(next);
    standing = switchesBefore(options);
    kept = keep(options, { home: `${trees}/${commit}` });
  } catch (error) {
    if (checkoutOf(repo, next)) {
      try {
        takeDown(repo, next, move);
      } catch (left) {
        error.message = `${error.message} (${next} stayed: ${left.message.split('\n')[0]})`;
      }
    }
    throw error;
  }
  // 3. One step of the file system trades the names; the folder that was the place keeps a name of its own.
  let was = null;
  if (facts) {
    const named = checkoutOf(repo, placed) ? git(placed, ['rev-parse', 'HEAD']).slice(0, 12) : String(Date.now());
    was = `${placed}.was-${named}`;
    if (existsSync(was)) was = `${was}-${Date.now()}`;
    swap(next, placed);
    renameSync(next, was);
    repaired(repo, [placed, was].filter(folder => checkoutOf(repo, folder)));
  } else {
    renameSync(next, placed);
    repaired(repo, [placed]);
  }
  whole(placed, commit);
  checks(placed);
  const summary = { commit, place: { home: `${trees}/${commit}` }, kept, modules: install, placed: { folder: placed, was }, removed: [],
    ...switchesAfter(options, standing), switches_retired: standing.retired };
  // What no one reads any more goes. Runs that resolved the place the engine kept before may still be copying from it, so it
  // stays; an engine that names no place before leaves nothing this move can tell is unread among the commit folders.
  const real = path => (existsSync(path) ? realpathSync(path) : path);
  const use = (options.processes ?? processesUse)();
  if (use.unknown) summary.trees_kept_because = use.unknown;
  // A folder a running process uses stays, with what uses it; with no whole list of what processes use, nothing goes.
  const free = folder => {
    if (use.unknown) return false;
    const users = usersOf(folder, use);
    if (users.length) (summary.kept_in_use ??= []).push({ folder, users });
    return users.length === 0;
  };
  const removeCheckout = old => {
    if (!free(old)) return;
    // A folder that is no longer its commit's whole tree holds something no commit has, so it stays, and is named. Removal
    // runs after the place is kept and traded, so it never fails the move (Dec 3 2026, 10:53 PM CST: a __pycache__ that a
    // Python run wrote into an older tree stopped a finished move here with exit 1, and its caller put the old place back).
    try {
      whole(old, git(old, ['rev-parse', 'HEAD']));
    } catch (error) {
      (summary.kept_not_whole ??= []).push({ folder: old, why: error.message.split('\n')[0] });
      return;
    }
    try {
      takeDown(repo, old, move);
    } catch (error) {
      (summary.kept_not_whole ??= []).push({ folder: old, why: `its removal failed: ${error.message.split('\n')[0]}` });
      return;
    }
    summary.removed.push(old);
  };
  if (kept.before) {
    const live = liveTrees(wf);
    if (live.unknown) summary.trees_kept_because = [summary.trees_kept_because, live.unknown].filter(Boolean).join('; ');
    else {
      summary.live_run_trees = live;
      const stay = new Set([tree, folderOf(kept.before.place), ...live].filter(Boolean).map(real));
      for (const old of linkedCheckouts(repo, parent)) if (!stay.has(old)) removeCheckout(old);
    }
  }
  const prefixes = ['was', 'next'].map(kind => `${placed.split(sep).pop()}.${kind}-`);
  const olds = linkedCheckouts(repo, dirname(placed))
    .filter(folder => prefixes.some(prefix => folder.split(sep).pop().startsWith(prefix)) && folder !== real(was ?? ''));
  for (const old of olds) removeCheckout(old);
  const linked = new Set(git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length)).filter(folder => existsSync(folder))
    .flatMap(folder => moduleLinks(folder).map(link => installOf(folder, link))).filter(Boolean));
  for (const name of readdirSync(installs)) {
    const home = join(installs, name);
    if (name.startsWith('.') || linked.has(home) || !free(home)) continue;
    rmSync(home, { recursive: true, force: true });
    summary.removed.push(home);
  }
  return summary;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(move(readArguments(process.argv.slice(2))), null, 1)}\n`);
  } catch (error) {
    process.stderr.write(`move-a-workshop-place: ${error.refused ? error.message : `${error.message.split('\n')[0]} ${error.stderr || ''}`}\n`);
    if (error.switches_would_fall) process.stdout.write(`${JSON.stringify({ refused: error.message, switches_would_fall: error.switches_would_fall })}\n`);
    if (error.a_mover_is_running) process.stdout.write(`${JSON.stringify({ refused: error.message, a_mover_is_running: error.a_mover_is_running })}\n`);
    process.exit(error.exit ?? 1);
  }
}
