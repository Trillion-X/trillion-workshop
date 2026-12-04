// tools/start-a-computer/do-work/move-a-workshop-place.mjs
//
// The one place step: moves a computer's Workshop place to another commit with no moment the engine refuses a keyed run, with
// no live place any other program can switch, and with the place path always a real folder.
//
//   node move-a-workshop-place.mjs --command CLI --pin PIN --commit SHA --repo REPO --trees FOLDER --place FOLDER
//                                  --modules FOLDER --check-import FILE [--check-run FILE --check-says TEXT] [--wf PROGRAM]
//                                  --move-variable NAME [--label workshop] [--packages tools]
//   node move-a-workshop-place.mjs --command CLI --pin PIN --commit SHA --at COMMIT_FOLDER [--label workshop] [--packages tools]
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
// Either way the engine's answer must name the commit and be sealed, or the move is refused (exit 1), the place stays as it
// was, and the summary says why. A branch or HEAD move in a Workshop place needs the ref guard's pin-move variable set to 1
// (places.txt): this program is the pin owner's move and sets it (--move-variable) for its own git commands only.
//
// Prints one JSON summary: { commit, place, kept: <the engine's answer without approvals_kept>, modules?: {identity, home,
// made}, placed?: {folder, was}, removed: [folders] }.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeHashCodeHexFromChunks } from '../../content-identity/read-data/identity.mjs';

const COMMIT = /^[0-9a-f]{40}$/;
const ORDINARY = text => typeof text === 'string' && text !== '' && !isAbsolute(text) &&
  text.split('/').every(part => part !== '' && part !== '.' && part !== '..');
const refused = message => Object.assign(new Error(message), { refused: true });

/** The command line as named fields; a field given twice, or one this program does not take, is refused. */
export function readArguments(argv) {
  const known = new Set(['command', 'pin', 'commit', 'repo', 'trees', 'place', 'modules', 'check-import', 'check-run', 'check-says', 'wf',
    'at', 'label', 'packages', 'move-variable']);
  const fields = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index]?.replace(/^--/, '');
    if (!argv[index]?.startsWith('--') || !known.has(name) || fields[name] !== undefined || argv[index + 1] === undefined) {
      throw refused(`unknown or repeated argument ${argv[index]}`);
    }
    fields[name] = argv[index + 1];
  }
  const { command, pin, commit, repo, trees, place, modules, at, label = 'workshop', packages = 'tools' } = fields;
  const { 'move-variable': moveVariable, 'check-import': checkImport, 'check-run': checkRun, 'check-says': checkSays, wf } = fields;
  if (!command) throw refused('--command names the engine command that keeps the place');
  if (!pin) throw refused('--pin names the computer whose engine keeps the place');
  if (!COMMIT.test(commit ?? '')) throw refused('--commit is one 40-hex commit id');
  const local = [repo, trees, place, modules, checkImport, checkRun, checkSays, moveVariable].some(field => field !== undefined);
  if ((at === undefined) === !local) throw refused('give --at COMMIT_FOLDER, or --repo REPO with --trees, --place and --modules');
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
  return { command, pin, commit, repo, trees, place, modules, checkImport, checkRun, checkSays, wf, at, label, packages, moveVariable };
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
const moduleLinks = folder => lockFolders(folder).map(lock => (lock ? `${lock}/node_modules` : 'node_modules'));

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

/** The lockfile identity of a tree: the BLAKE3 (hex) of each tracked package-lock.json's path and bytes, in path order. */
function lockIdentity(folder) {
  const chunks = [];
  for (const lock of lockFolders(folder)) {
    const path = lock ? `${lock}/package-lock.json` : 'package-lock.json';
    const bytes = readFileSync(join(folder, path));
    chunks.push(new TextEncoder().encode(`${path}\0${bytes.length}\0`), bytes);
  }
  // The content-identity owner's BLAKE3, without its `1f:` prefix: the install folders keep the names they had.
  return makeHashCodeHexFromChunks(chunks).slice('1f:'.length);
}

/**
 * The packages for `folder`'s locks, installed once per lockfile identity under `modules`: each lock's folder gets the tree's
 * package.json and lock, then `npm ci`, all in a folder of its own that is renamed to the identity whole. Answers the install.
 */
function installed(folder, modules) {
  const identity = lockIdentity(folder);
  const home = join(modules, identity);
  if (existsSync(home)) return { identity, home, made: false };
  mkdirSync(modules, { recursive: true });
  const making = mkdtempSync(join(modules, `.making-${identity.slice(0, 12)}-`));
  for (const lock of lockFolders(folder)) {
    const into = join(making, lock);
    mkdirSync(into, { recursive: true });
    for (const name of ['package.json', 'package-lock.json']) {
      if (!existsSync(join(folder, lock, name))) throw refused(`${join(lock, name)} is missing, so its packages can not be installed`);
      copyFileSync(join(folder, lock, name), join(into, name));
    }
    execFileSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: into, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  renameSync(making, home);
  return { identity, home, made: true };
}

/** Link each lock's `node_modules` in the tree to the install; a link there already must name it. */
function linkModules(folder, home) {
  for (const link of moduleLinks(folder)) {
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
  whole(folder, commit);
  const install = installed(folder, modules);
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

/** Keep the place with the engine at `pin`, and check the answer names the commit and is sealed. */
function keep({ command, pin, label, packages, commit }, place) {
  const input = JSON.stringify({ source: label, place, packages });
  const printed = execFileSync(command, ['run-an-engine-operation', 'tools:place', input, '--address', '@tools', '--pin', pin], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const start = printed.indexOf('{');
  if (start < 0) throw refused(`the engine answered no place: ${printed.trim().slice(0, 300)}`);
  const { approvals_kept: _approvals, ...kept } = JSON.parse(printed.slice(start));
  if (kept.commit !== commit) throw refused(`the engine kept commit ${kept.commit}, not ${commit}: ${JSON.stringify(kept)}`);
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
 * every command line (`ps -axww -o args=`). Answers { paths, argv }, or { unknown: why } when either list cannot be read.
 * Why (Dec 3 2026): a move keeps one `PLACE.was-*` checkout and removes the one before it, and long-lived services run
 * from the place path (wake-sessions.mjs, send-files-from-this-computer.mjs); after a move they run from the .was folder,
 * and the next move removed it under them. A folder in use is kept and the summary says by what.
 */
export function processesUse() {
  const files = spawnSync('lsof', ['-nP', '-F', 'n'], { encoding: 'utf8', timeout: 120_000, maxBuffer: 512 * 1024 * 1024 });
  const lines = spawnSync('ps', ['-axww', '-o', 'args='], { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  // lsof exits 1 when it could not read some process it may not see; what it printed of the others still counts.
  if (files.error || !String(files.stdout).includes('\nn/')) return { unknown: `lsof gave no list of open files: ${files.error?.message ?? String(files.stderr).trim().split('\n').pop()}` };
  if (lines.error || lines.status !== 0) return { unknown: `ps gave no list of command lines: ${lines.error?.message ?? lines.status}` };
  const paths = String(files.stdout).split('\n').filter(line => line.startsWith('n/')).map(line => line.slice(1));
  return { paths, argv: String(lines.stdout).split('\n').filter(Boolean) };
}

/** Who uses FOLDER (by its path now and its real path): the paths and command lines that name it or anything inside it. */
export function usersOf(folder, use) {
  const names = [...new Set([folder, existsSync(folder) ? realpathSync(folder) : folder])];
  const within = path => names.some(name => path === name || path.startsWith(name + sep));
  const named = names.map(name => new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[/\\s"'])`));
  return [...use.paths.filter(within).slice(0, 3).map(path => `open: ${path}`),
    ...use.argv.filter(line => named.some(pattern => pattern.test(line))).slice(0, 3).map(line => `argv: ${line.slice(0, 200)}`)];
}

function checkoutOf(repo, folder) {
  try {
    return dirname(dirname(git(folder, ['rev-parse', '--absolute-git-dir']))) === realpathSync(repo);
  } catch {
    return false;
  }
}

/** The linked checkouts of `repo` inside `parent`, by their folder. */
function linkedCheckouts(repo, parent) {
  const real = realpathSync(parent);
  return git(repo, ['worktree', 'list', '--porcelain']).split('\n')
    .filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length))
    .filter(folder => { const inside = relative(real, folder); return inside !== '' && !inside.startsWith('..') && !inside.includes(sep); });
}

export function move(options) {
  const { commit, repo, trees, place, modules, checkImport, checkRun, checkSays, wf, at, moveVariable: move } = options;
  if (at !== undefined) {
    const kept = { at };
    return { commit, place: kept, kept: keep(options, kept), removed: [] };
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
  layOut(repo, next, commit, move, installs, tree);
  checks(next);
  const kept = keep(options, { home: `${trees}/${commit}` });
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
  const summary = { commit, place: { home: `${trees}/${commit}` }, kept, modules: install, placed: { folder: placed, was }, removed: [] };
  // What no one reads any more goes. Runs that resolved the place the engine kept before may still be copying from it, so it
  // stays; an engine that names no place before leaves nothing this move can tell is unread among the commit folders.
  const real = path => (existsSync(path) ? realpathSync(path) : path);
  const use = processesUse();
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
    whole(old, git(old, ['rev-parse', 'HEAD']));
    writable(old, true);
    // The receipt names the generated folders this checkout owns.
    for (const path of pageFolders(old)) rmSync(join(old, path), { recursive: true, force: true });
    for (const link of moduleLinks(old)) if (lstatSync(join(old, link), { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(join(old, link));
    git(repo, ['worktree', 'remove', old], { move });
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
  const prefix = `${placed.split(sep).pop()}.was-`;
  const olds = linkedCheckouts(repo, dirname(placed)).filter(folder => folder.split(sep).pop().startsWith(prefix) && folder !== real(was ?? ''));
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
    process.exit(1);
  }
}
