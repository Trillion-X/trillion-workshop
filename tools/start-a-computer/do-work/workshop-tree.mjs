#!/usr/bin/env node
// Which Workshop tree a run reads: one run, one tree.
//
//   node workshop-tree.mjs --place FOLDER --trees FOLDER
//
// It says `{"sha": COMMIT, "path": TREE}`: COMMIT is the commit the place is checked out at now, and TREE is the read-only
// folder of that commit under TREES that the engine keeps (move-a-workshop-place.mjs lays both out). It is for a driver that
// starts a Workshop program by path, not through wf (wf resolves each run's tree itself and keeps it as the run's
// `workshop_tree`): the driver runs TREE's programs, never the place's, so a move in the middle of its work does not mix two
// commits into one piece of work (Dec 2 2026, 11:19-11:49 PM CST, a build read files from two trees across a move). A move
// keeps a tree only while wf names it for a live run, so such a driver finishes within one move or goes through wf.
//
// PLACE and TREES are absolute, or relative to the home folder. A place with no commit, or a commit with no kept tree of
// its own, is refused: the run must not start on a folder that can change under it.

import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const refused = message => Object.assign(new Error(message), { refused: true });

export function readArguments(argv) {
  const fields = {};
  for (let at = 0; at < argv.length; at += 2) {
    const name = argv[at]?.startsWith('--') ? argv[at].slice(2) : undefined;
    if (!['place', 'trees'].includes(name) || argv[at + 1] === undefined || fields[name] !== undefined) {
      throw refused(`usage: workshop-tree.mjs --place FOLDER --trees FOLDER (read ${JSON.stringify(argv[at])})`);
    }
    fields[name] = argv[at + 1];
  }
  if (!fields.place || !fields.trees) throw refused('usage: workshop-tree.mjs --place FOLDER --trees FOLDER');
  return fields;
}

const commitOf = folder => execFileSync('git', ['-C', folder, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** The commit `place` is at and the kept tree of that commit under `trees`. */
export function workshopTree({ place, trees, home = homedir() }) {
  const full = folder => (isAbsolute(folder) ? folder : join(home, folder));
  let sha;
  try {
    sha = commitOf(full(place));
  } catch {
    throw refused(`the place ${full(place)} is no checkout`);
  }
  const path = join(full(trees), sha);
  if (!existsSync(path)) throw refused(`no tree is kept for ${sha} at ${path}`);
  if (commitOf(path) !== sha) throw refused(`the tree ${path} is not at ${sha}`);
  return { sha, path: realpathSync(path) };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(workshopTree(readArguments(process.argv.slice(2))))}\n`);
  } catch (error) {
    process.stderr.write(`workshop-tree: ${error.refused ? error.message : error.message.split('\n')[0]}\n`);
    process.exit(1);
  }
}
