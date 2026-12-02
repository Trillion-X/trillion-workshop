// tools/start-a-computer/do-work/move-a-workshop-place.mjs
//
// Moves a computer's Workshop place to another commit with no moment the engine refuses a keyed run.
//
//   node move-a-workshop-place.mjs --command CLI --pin PIN --commit SHA --checkout REPO --into FOLDER --move-variable NAME
//                                  [--label workshop] [--packages tools]
//   node move-a-workshop-place.mjs --command CLI --pin PIN --commit SHA --at COMMIT_FOLDER [--label workshop] [--packages tools]
//
// CLI is the person's engine command (it runs `CLI run-an-engine-operation tools:place JSON --address @tools --pin PIN`), and
// NAME the environment variable the place's ref guard admits a pin move by (set to 1 for this program's own git commands): a
// shared tool names no product, so both come from the person who runs it.
//
// Why (Dec 2 2026): the engine hands a held value to a tool of an account place only when the tool's code is code the place's
// owner kept (the engine's account_sources.rs, `tools:place` seals every tool's code digest). A place changed where it is
// (`git checkout` in the folder the engine reads, or a link switched under it) serves new code before anyone keeps it: on
// a server the tree switched at 2:45:44 PM CST and was kept at 2:47:26, and every keyed run between was refused, which stopped a
// video lane; on a Mac the same gap lasted seconds. A place is therefore never changed where it is. Each commit is a folder of
// its own that nothing writes once it is made, and the move is the owner keeping the new folder: `tools:place` reads and seals
// the new code before the engine's entry names it, and carries the digests of the place before (`before`), so a run resolving
// the old entry in the moment between the engine's two writes is still given its value.
//
// The two ways a commit folder is made:
//  - `--checkout REPO --into FOLDER` (a person's computer, run by its owner): the commit is checked out as a linked checkout of
//    REPO (`git worktree add --detach`, the objects shared, nothing copied) at `~/FOLDER/<commit>`, and the place kept is
//    `{"home": "FOLDER/<commit>"}`. FOLDER is relative to the home folder, so one place serves the same layout on any of the
//    person's computers. After the keeping, REPO's own checkout moves to the commit as well, for readers that name REPO by
//    path (it is no longer the engine's place, so moving it in place refuses nothing), and the linked checkouts under FOLDER
//    that are neither the new place nor the place the engine kept before (its answer's `before`) are removed (`git worktree
//    remove`, which refuses one with changes). An answer that names no place before removes none.
//  - `--at COMMIT_FOLDER` (a server): the computer's own row unit has laid the commit out already (a Workshop place unit lays
//    it out at <its state folder>/commits/<commit>, read-only to the engine, and keeps every folder a kept place names), so this only keeps it.
// Either way the engine's answer must name the commit and be sealed, or the move is refused (exit 1) and the summary says why.
// A branch or HEAD move in a Workshop place needs the ref guard's pin-move variable set to 1 (places.txt): this program is the
// pin owner's move and sets it (--move-variable) for its own git commands only.
//
// Prints one JSON summary: { commit, place, kept: <the engine's answer without approvals_kept>, removed: [folders] }.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const COMMIT = /^[0-9a-f]{40}$/;
const ORDINARY = text => typeof text === 'string' && text !== '' && !isAbsolute(text) &&
  text.split('/').every(part => part !== '' && part !== '.' && part !== '..');
const refused = message => Object.assign(new Error(message), { refused: true });

/** The command line as named fields; a field given twice, or one this program does not take, is refused. */
export function readArguments(argv) {
  const known = new Set(['command', 'pin', 'commit', 'checkout', 'into', 'at', 'label', 'packages', 'move-variable']);
  const fields = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index]?.replace(/^--/, '');
    if (!argv[index]?.startsWith('--') || !known.has(name) || fields[name] !== undefined || argv[index + 1] === undefined) {
      throw refused(`unknown or repeated argument ${argv[index]}`);
    }
    fields[name] = argv[index + 1];
  }
  const { command, pin, commit, checkout, into, at, label = 'workshop', packages = 'tools', 'move-variable': moveVariable } = fields;
  if (!command) throw refused('--command names the engine command that keeps the place');
  if (!pin) throw refused('--pin names the computer whose engine keeps the place');
  if (!COMMIT.test(commit ?? '')) throw refused('--commit is one 40-hex commit id');
  if ((at === undefined) === (checkout === undefined && into === undefined)) {
    throw refused('give --at COMMIT_FOLDER, or --checkout REPO with --into FOLDER');
  }
  if (at !== undefined && !isAbsolute(at)) throw refused('--at is one absolute folder');
  if (at === undefined && (!checkout || !ORDINARY(into))) throw refused('--checkout names a repository and --into a folder relative to the home folder');
  if (at === undefined && !/^[A-Z_][A-Z0-9_]*$/.test(moveVariable ?? '')) throw refused('--move-variable names the variable the ref guard admits a pin move by');
  return { command, pin, commit, checkout, into, at, label, packages, moveVariable };
}

/** git in `repo`; `move` names the ref guard's pin-move variable, set to 1 for this command only. */
const git = (repo, args, { move } = {}) => execFileSync('git', ['-C', repo, ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: move ? { ...process.env, [move]: '1' } : process.env,
}).trim();

/** A commit folder is whole and untouched: at the commit, with no change and no file git does not track. */
function whole(folder, commit) {
  const head = git(folder, ['rev-parse', 'HEAD']);
  if (head !== commit) throw refused(`${folder} is at ${head}, not ${commit}`);
  const changes = git(folder, ['status', '--porcelain', '--ignored']);
  if (changes) throw refused(`${folder} has changes and is not one commit's folder: ${changes.split('\n')[0]}`);
}

/** Lay the commit out as a linked checkout of `repo` at `folder`, unless it is there whole already. */
function layOut(repo, folder, commit, move) {
  if (!existsSync(folder)) {
    try {
      git(repo, ['cat-file', '-e', `${commit}^{commit}`]);
    } catch {
      git(repo, ['fetch', '-q', 'origin', commit]);
    }
    git(repo, ['worktree', 'add', '-q', '--detach', folder, commit], { move });
  }
  whole(folder, commit);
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

/** The linked checkouts of `repo` inside `parent`, by their folder. */
function linkedCheckouts(repo, parent) {
  const real = realpathSync(parent);
  return git(repo, ['worktree', 'list', '--porcelain']).split('\n')
    .filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length))
    .filter(folder => { const inside = relative(real, folder); return inside !== '' && !inside.startsWith('..') && !inside.includes(sep); });
}

export function move(options) {
  const { commit, checkout, into, at, moveVariable: move } = options;
  if (at !== undefined) {
    const place = { at };
    return { commit, place, kept: keep(options, place), removed: [] };
  }
  const parent = join(homedir(), into);
  const folder = join(parent, commit);
  layOut(checkout, folder, commit, move);
  const place = { home: `${into}/${commit}` };
  const kept = keep(options, place);
  try {
    git(checkout, ['checkout', '-q', '--detach', commit], { move });
  } catch (error) {
    throw refused(`the engine keeps ${JSON.stringify(place)} at ${commit}; ${checkout}'s own checkout did not move: ${String(error.stderr || error.message).trim()}`);
  }
  // Runs that resolved the place kept before may still be copying from it, so it stays; an engine that names no place before
  // (one older than `before`, or a keeping of the same place) leaves this move nothing it can tell is unread, so none goes.
  const removed = [];
  if (!kept.before) return { commit, place, kept, removed };
  const stay = new Set([folder, folderOf(kept.before.place)].map(path => (existsSync(path) ? realpathSync(path) : path)));
  for (const old of linkedCheckouts(checkout, parent)) {
    if (stay.has(old)) continue;
    git(checkout, ['worktree', 'remove', old], { move });
    removed.push(old);
  }
  return { commit, place, kept, removed };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(move(readArguments(process.argv.slice(2))), null, 1)}\n`);
  } catch (error) {
    process.stderr.write(`move-a-workshop-place: ${error.refused ? error.message : (error.stderr || error.message)}\n`);
    process.exit(1);
  }
}
