// tools/keep-the-shared-checkout-current/do-work/keep-the-place-at-the-checkout.mjs
//
// After a pass, keeps the engine's place for this checkout when the checkout holds nothing unmerged, so keyed tools run the
// code the checkout holds without anyone asking.
//
// Why: the engine hands a held value to a tool of an account place only when the tool's code is code the place's owner kept
// (`tools:place` seals every tool's code digest). A checkout that is itself the place serves new code the moment a pass brings
// it to origin/main, and every keyed run is refused (tools_tool_place_code_not_approved) until the place is kept again.
//
// When the code is kept: HEAD is origin's main and the folder of tool folders (`packages`, default `tools`) has no changed,
// deleted, staged or untracked path. Anything else is someone's unmerged work: nothing is kept, and the paths that hold it back
// are recorded (the first 20, with the count). A checkout already kept at this commit, with the digest this program recorded and
// the engine's entry still carrying it, is not kept again.
//
// Everything that names a product or a computer is an argument: the engine command, the file of the engine's kept entry for
// this label (its `place` is the engine's own name for the folder; a first keeping uses the declared checkout), and the pin
// when the engine is another computer's.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { git, gitPathIn } from './git-in-a-declared-folder.mjs';

const RECORD_FILE = 'keep-the-shared-checkout-current.place.json';
const HELD_BACK_LISTED = 20;

function readJson(file) {
  if (!file || !existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// The paths under `packages` that differ from HEAD: changed, deleted, staged or untracked (each one is unmerged work).
function unmergedPaths(root, packages) {
  const status = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', packages]);
  return status.split('\0').filter(Boolean).map((entry) => entry.slice(3)).sort();
}

// The folder a kept place names: `home` under the home folder, `at` as it is.
const folderOf = (place) => (place.at ?? join(homedir(), place.home));

// The engine's own call: `COMMAND run-an-engine-operation tools:place JSON --address @tools [--pin PIN]`, answering the entry it kept.
function keepWithEngine({ command, pin }, input) {
  const printed = execFileSync(command, ['run-an-engine-operation', 'tools:place', JSON.stringify(input), '--address', '@tools', ...(pin ? ['--pin', pin] : [])], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26,
  });
  const start = printed.indexOf('{');
  if (start < 0) throw new Error(`the engine answered no place: ${printed.trim().slice(0, 300)}`);
  return JSON.parse(printed.slice(start));
}

// The record this program leaves beside the pass's state file: what it kept last, or what held the checkout back. It is
// written only when its content changes, so a checkout held back by the same paths is not rewritten every five minutes.
function writeRecord(root, record) {
  const file = gitPathIn(root, RECORD_FILE);
  const before = readJson(file);
  if (before && JSON.stringify({ ...before, at: null }) === JSON.stringify({ ...record, at: null })) return;
  const next = `${file}.next`;
  writeFileSync(next, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(next, file);
}

/**
 * Keeps the place for `root` when it holds nothing unmerged. `origin` is the commit the pass found as origin's main.
 * Returns { outcome: 'kept' | 'already-kept' | 'held-back' | 'refused', ... } and records it beside the pass's state file.
 */
export function keepThePlace(root, { command, entry, label = 'workshop', packages = 'tools', pin = null, origin, now = new Date(), keep = keepWithEngine }) {
  const at = now.toISOString();
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const settle = (result) => {
    writeRecord(root, { at, head, ...result });
    return { ...result, head };
  };
  if (origin !== head) {
    return settle({ outcome: 'held-back', why: 'HEAD is not origin/main', held_back: { count: 0, paths: [] } });
  }
  const held = unmergedPaths(root, packages);
  if (held.length) {
    return settle({ outcome: 'held-back', why: `${held.length} path(s) under ${packages} are not on origin/main`, held_back: { count: held.length, paths: held.slice(0, HELD_BACK_LISTED) } });
  }
  const kept = readJson(entry);
  if (kept?.place && realpathSync(folderOf(kept.place)) !== realpathSync(root)) {
    return settle({ outcome: 'refused', why: `the engine keeps ${label} at ${folderOf(kept.place)}, not at the declared checkout; moving a place is the place mover's work` });
  }
  const recorded = readJson(gitPathIn(root, RECORD_FILE));
  if (recorded?.outcome === 'kept' && recorded.kept?.commit === head && kept?.commit === head && kept.digests_blake3 === recorded.kept.digest) {
    return { outcome: 'already-kept', head, kept: recorded.kept };
  }
  const answer = keep({ command, pin }, { source: label, place: kept?.place ?? { at: root }, ...(packages === 'tools' ? {} : { packages }) });
  if (answer.commit !== head || answer.sealed !== true || typeof answer.digests_blake3 !== 'string') {
    return settle({ outcome: 'refused', why: `the engine kept commit ${answer.commit ?? 'none'} ${answer.sealed === true ? 'sealed' : 'unsealed'}, not the sealed commit ${head}` });
  }
  // A path edited while the engine read the code: the digest it sealed is of code that is not on origin, so the keeping is
  // reported as held back and the next pass keeps again once the checkout is clean.
  const after = unmergedPaths(root, packages);
  if (after.length) {
    return settle({ outcome: 'held-back', why: `${after.length} path(s) under ${packages} changed while the place was being kept`, held_back: { count: after.length, paths: after.slice(0, HELD_BACK_LISTED) } });
  }
  return settle({ outcome: 'kept', kept: { commit: head, digest: answer.digests_blake3 } });
}
