// tools/start-a-computer/do-work/move-a-workshop-place.mjs
//
// The one place step: moves a computer's Workshop place to another commit with no moment the engine refuses a keyed run, and
// with no live place any other program can switch.
//
//   node move-a-workshop-place.mjs --command CLI --pin PIN --commit SHA --repo REPO --trees FOLDER --current LINK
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
// So every placed tree is its commit's own folder, read-only and never changed once made; the engine keeps that folder
// (`tools:place` seals its code before the engine's entry names it, and carries the digests of the place before, `before`, so a
// run resolving the old entry between the engine's two writes is still given its value); and `current`, the one name every
// other reader follows, is a link only this step moves, in one rename, after the engine keeps the tree. A proof that needs
// another commit lays out a tree of its own (this step with another --current, or none of its own) and never moves `current`.
//
// The two ways a tree is made:
//  - `--repo REPO --trees FOLDER --current LINK` (a person's computer, run by its owner): REPO is a git repository with no
//    checkout of its own (bare), so nothing can be switched in it. The commit is laid out as its linked checkout
//    (`git worktree add --detach`, objects shared, nothing copied) at `~/FOLDER/<commit>` and made read-only (no write bit on
//    any file or folder, nor on its HEAD and index in REPO, so a checkout, reset or edit in it fails); the engine keeps `{"home": "FOLDER/<commit>"}`; then
//    `~/LINK` is replaced by a link to the tree in one rename. FOLDER and LINK are relative to the home folder, so one place
//    serves the same layout on any of the person's computers. A LINK that is a folder (a checkout from before) is refused:
//    it is moved aside once, by hand, in a window its owner picks. Trees under FOLDER that are neither the new one, nor the place
//    the engine kept before (its answer's `before`), nor the one `current` named before are removed (write bits given back,
//    then `git worktree remove`, which refuses one with changes). An answer that names no place before removes none.
//  - `--at COMMIT_FOLDER` (a server): the computer's row unit lays the commit out (a Workshop place unit lays it at
//    <its state folder>/commits/<commit>, read-only to the engine), and this keeps it. The unit moves the server's `current`
//    link itself: it runs again when the engine's kept entry changes (a path unit on that file) and points the link at the
//    folder the engine keeps.
// Either way the engine's answer must name the commit and be sealed, or the move is refused (exit 1), `current` stays where it
// was, and the summary says why. A branch or HEAD move in a Workshop place needs the ref guard's pin-move variable set to 1
// (places.txt): this program is the pin owner's move and sets it (--move-variable) for its own git commands only.
//
// Prints one JSON summary: { commit, place, kept: <the engine's answer without approvals_kept>, current?, removed: [folders] }.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const COMMIT = /^[0-9a-f]{40}$/;
const ORDINARY = text => typeof text === 'string' && text !== '' && !isAbsolute(text) &&
  text.split('/').every(part => part !== '' && part !== '.' && part !== '..');
const refused = message => Object.assign(new Error(message), { refused: true });

/** The command line as named fields; a field given twice, or one this program does not take, is refused. */
export function readArguments(argv) {
  const known = new Set(['command', 'pin', 'commit', 'repo', 'trees', 'current', 'at', 'label', 'packages', 'move-variable']);
  const fields = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index]?.replace(/^--/, '');
    if (!argv[index]?.startsWith('--') || !known.has(name) || fields[name] !== undefined || argv[index + 1] === undefined) {
      throw refused(`unknown or repeated argument ${argv[index]}`);
    }
    fields[name] = argv[index + 1];
  }
  const { command, pin, commit, repo, trees, current, at, label = 'workshop', packages = 'tools', 'move-variable': moveVariable } = fields;
  if (!command) throw refused('--command names the engine command that keeps the place');
  if (!pin) throw refused('--pin names the computer whose engine keeps the place');
  if (!COMMIT.test(commit ?? '')) throw refused('--commit is one 40-hex commit id');
  const local = [repo, trees, current, moveVariable].some(field => field !== undefined);
  if ((at === undefined) === !local) throw refused('give --at COMMIT_FOLDER, or --repo REPO with --trees FOLDER and --current LINK');
  if (at !== undefined && !isAbsolute(at)) throw refused('--at is one absolute folder');
  if (at === undefined && (!repo || !ORDINARY(trees) || !ORDINARY(current))) {
    throw refused('--repo names a repository, and --trees and --current a folder and a link relative to the home folder');
  }
  if (at === undefined && !/^[A-Z_][A-Z0-9_]*$/.test(moveVariable ?? '')) throw refused('--move-variable names the variable the ref guard admits a pin move by');
  return { command, pin, commit, repo, trees, current, at, label, packages, moveVariable };
}

/** git in `repo`; `move` names the ref guard's pin-move variable, set to 1 for this command only. */
const git = (repo, args, { move } = {}) => execFileSync('git', ['-C', repo, ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: move ? { ...process.env, [move]: '1' } : process.env,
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

/** A tree is whole and untouched: at the commit, with no change and no file git does not track. */
function whole(folder, commit) {
  const head = git(folder, ['rev-parse', 'HEAD']);
  if (head !== commit) throw refused(`${folder} is at ${head}, not ${commit}`);
  const changes = git(folder, ['status', '--porcelain', '--ignored']);
  if (changes) throw refused(`${folder} has changes and is not one commit's tree: ${changes.split('\n')[0]}`);
}

/** Lay the commit out as a read-only linked checkout of `repo` at `folder`, unless it is there whole already. */
function layOut(repo, folder, commit, move) {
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
  writable(folder, false);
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

/** The folder `link` names now (null when there is no link), refusing a `link` that is a folder or a file. */
function linkTarget(link) {
  let facts;
  try {
    facts = lstatSync(link);
  } catch {
    return null;
  }
  if (!facts.isSymbolicLink()) throw refused(`${link} is not a link (a checkout from before): move it aside once, in a window its owner picks`);
  return resolve(dirname(link), readlinkSync(link));
}

/** Point `link` at `folder` in one rename of a new link over the old one. */
function pointAt(link, folder) {
  const next = join(dirname(link), `.${link.split(sep).pop()}.next-${process.pid}`);
  try { unlinkSync(next); } catch { /* none left */ }
  symlinkSync(relative(dirname(link), folder), next);
  renameSync(next, link);
}

/** The linked checkouts of `repo` inside `parent`, by their folder. */
function linkedCheckouts(repo, parent) {
  const real = realpathSync(parent);
  return git(repo, ['worktree', 'list', '--porcelain']).split('\n')
    .filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length))
    .filter(folder => { const inside = relative(real, folder); return inside !== '' && !inside.startsWith('..') && !inside.includes(sep); });
}

export function move(options) {
  const { commit, repo, trees, current, at, moveVariable: move } = options;
  if (at !== undefined) {
    const place = { at };
    return { commit, place, kept: keep(options, place), removed: [] };
  }
  const parent = join(homedir(), trees);
  const folder = join(parent, commit);
  const link = join(homedir(), current);
  const before = linkTarget(link);
  layOut(repo, folder, commit, move);
  const place = { home: `${trees}/${commit}` };
  const kept = keep(options, place);
  pointAt(link, folder);
  // Runs that resolved the place kept before may still be copying from it, so it stays, and so does the tree `current` named
  // until now; an engine that names no place before (one older than `before`, or a keeping of the same place) leaves this move
  // nothing it can tell is unread, so none goes.
  const removed = [];
  const summary = { commit, place, kept, current: { link, was: before, now: folder }, removed };
  if (!kept.before) return summary;
  const real = path => (existsSync(path) ? realpathSync(path) : path);
  const stay = new Set([folder, folderOf(kept.before.place), before].filter(Boolean).map(real));
  for (const old of linkedCheckouts(repo, parent)) {
    if (stay.has(old)) continue;
    writable(old, true);
    git(repo, ['worktree', 'remove', old], { move });
    removed.push(old);
  }
  return summary;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(move(readArguments(process.argv.slice(2))), null, 1)}\n`);
  } catch (error) {
    process.stderr.write(`move-a-workshop-place: ${error.refused ? error.message : (error.stderr || error.message)}\n`);
    process.exit(1);
  }
}
