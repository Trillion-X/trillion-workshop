/**
 * live-namespace/do-work/the-placed-copy.mjs
 *
 * Purpose
 *   A program that reads the person's Files runs only as the placed Workshop's copy of itself. Before it reads one byte it
 *   compares its own files, byte for byte, with the same files in the Workshop place of this computer (the
 *   folder the engine runs Workshop tools from and only the pin owner moves, named by `placeFile`). A copy
 *   that differs (a scratch export, an old checkout, a lane's edit) refuses to start and names the placed file to run instead.
 *
 * Why (Dec 2 2026)
 *   Files read 157 GB from the byte store on Nov 29, 146 GB on Dec 1 and 496 GB on Dec 2 by 10 AM CST, which met the person's
 *   B2 cap at about 9:30 AM: the stream fetched a whole 2 MiB block for every request and up to 96 MiB of read-ahead for every
 *   open range. It was fixed on Workshop main (293e16a96), and copies kept reading the old way: git-archive exports under
 *   .git/scratch/<lane>/ (one still ran pre-fix code at 10:07 AM) and scratch builds of the program. A fix reaches every reader
 *   only when every reader is the placed one.
 *
 * Invariants
 *   - One place: the folder `placeFile` names is the only folder a reader may be the same as. It is not read from the environment
 *     or an argument, so a caller can not name another place to pass the check; a test gives its own place to
 *     `differenceFromPlaced`.
 *   - Bytes, not names or dates: a copy byte for byte the same as the placed file runs (an export of the placed commit is the
 *     same program); one byte different refuses.
 *   - A placed file that is missing refuses too: with no placed reader there is nothing a copy could be checked against.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The file that names this computer's Workshop place (the one copy of every Workshop file that runs): one line, the place's
 * absolute folder, written by the pin owner where it places the Workshop. The place is the computer's fact, so no shared tool
 * names it.
 */
export const placeFile = join(homedir(), '.config', 'workshop', 'place');

/** This computer's Workshop place, read from `placeFile`; refused when the computer names none. */
export function placedWorkshop() {
  let named;
  try { named = readFileSync(placeFile, 'utf8').trim(); } catch { named = ''; }
  if (!named.startsWith('/')) {
    throw Object.assign(new Error('Refused: this computer names no Workshop place (' + placeFile + ' holds its absolute folder, ' +
      'written by the pin owner); a Files reader runs only as the placed Workshop\'s copy'), { code: 'not_the_placed_reader', permanent: true });
  }
  return named;
}

/** The root of the Workshop this module is a file of (tools/live-namespace/do-work/ is three folders under it). */
const workshopRoot = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * The first of `files` (file: URLs of this Workshop) whose bytes differ from the same file in `place`, as
 * `{ own, placed, missing }`; null when every one is the same.
 */
export function differenceFromPlaced(files, place = placedWorkshop()) {
  for (const file of files) {
    const own = fileURLToPath(file);
    const at = relative(workshopRoot, own);
    if (at.startsWith('..') || at.startsWith(sep)) throw new Error(own + ' is not a file of this Workshop');
    const placed = join(place, at);
    let theirs;
    try { theirs = readFileSync(placed); } catch { return { own, placed, missing: true }; }
    if (!readFileSync(own).equals(theirs)) return { own, placed, missing: false };
  }
  return null;
}

/** Throws, naming the placed file to run, when any of `files` is not the placed Workshop's copy. */
export function refuseUnlessPlaced(files, place = placedWorkshop()) {
  const difference = differenceFromPlaced(files, place);
  if (!difference) return;
  const why = difference.missing
    ? 'the Workshop place has no ' + difference.placed
    : difference.own + ' differs from the placed ' + difference.placed;
  throw Object.assign(new Error('Refused: a copy of the Files reader never runs (' + why + '). Run ' + difference.placed +
    ' itself; a fix reaches the readers only through the place, which the pin owner moves.'),
  { code: 'not_the_placed_reader', permanent: true });
}
