#!/usr/bin/env node
// tools/move-code-between-trees/do-work/move-inside-one-tree.mjs
//
// Move files inside one tree (read-data/move-inside-one-tree.mjs). Two ways to run it, from the repository's root:
//   node tools/move-code-between-trees/do-work/move-inside-one-tree.mjs ROW_FILE plan [COMMIT]
//     prints { write: [paths], remove: [old places], unread: [code files the reader could not parse] } as one JSON line.
//   node tools/move-code-between-trees/do-work/move-inside-one-tree.mjs ROW_FILE write PATH [COMMIT]  < BYTES
//     prints the bytes PATH holds after the move, given its bytes before on standard input (for a new place, the bytes at
//     its old place). This is the shape a landing's edit command takes (land_paths --edit PATH=COMMAND): each file is
//     written from the base commit's own bytes, never from a working copy.
//   node tools/move-code-between-trees/do-work/move-inside-one-tree.mjs ROW_FILE apply [COMMIT]
//     makes the move in the run's work place, a checkout of COMMIT (WF_WORK_PLACE; the folder it runs from outside a run), then prints { written, removed, unread }.
// ROW_FILE is a path inside this tool's folder (move-rows/<id>.json) or an absolute path. COMMIT is the tree read to
// resolve requests, origin/main when not given.
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { openTreeAt, MoveRefusal } from '../read-data/code-tree.mjs';
import { movedText, movesOf, planInsideOneTree } from '../read-data/move-inside-one-tree.mjs';

const here = resolve(import.meta.dirname, '..');
// The folder the move is made in: the run's recorded work place, the folder wf hands every tool in WF_WORK_PLACE, and the start folder only outside a run.
const workPlace = resolve(process.env.WF_WORK_PLACE ?? '.');
const [rowFile, step, ...rest] = process.argv.slice(2);

try {
  if (!rowFile || !['plan', 'write', 'apply'].includes(step)) throw new MoveRefusal('step_unknown', 'Run: ROW_FILE plan [COMMIT], ROW_FILE apply [COMMIT], or ROW_FILE write PATH [COMMIT] with the bytes on standard input.');
  const row = JSON.parse(readFileSync(isAbsolute(rowFile) ? rowFile : join(here, rowFile), 'utf8'));
  if (step === 'plan') {
    const tree = openTreeAt(workPlace, rest[0] ?? 'origin/main');
    process.stdout.write(`${JSON.stringify(planInsideOneTree({ tree, row }))}\n`);
  } else if (step === 'apply') {
    // Make the move in the run's work place (a checkout of the tree's commit): every new place and every
    // rewritten importer is written from the commit's own bytes, and every old place is removed.
    const tree = openTreeAt(workPlace, rest[0] ?? 'origin/main');
    const { write, remove, unread } = planInsideOneTree({ tree, row });
    const { back } = movesOf(tree, row);
    for (const path of write) {
      const text = tree.read(back.get(path) ?? path).toString('utf8');
      const file = join(workPlace, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, movedText({ tree, row, path, text }));
    }
    for (const path of remove) unlinkSync(join(workPlace, path));
    process.stdout.write(`${JSON.stringify({ written: write.length, removed: remove.length, unread })}\n`);
  } else {
    const [path, commit] = rest;
    if (!path) throw new MoveRefusal('path_missing', 'Name the PATH whose bytes after the move are wanted.');
    const tree = openTreeAt(workPlace, commit ?? 'origin/main');
    // A landing's --edit gives origin's bytes of PATH on standard input, empty for a new place or one the move replaces:
    // those are written from the file's old place, read from the same commit, never from a working copy.
    const { back } = movesOf(tree, row);
    let text = '';
    for await (const chunk of process.stdin) text += chunk;
    if (back.has(path)) text = tree.read(back.get(path)).toString('utf8');
    process.stdout.write(movedText({ tree, row, path, text }));
  }
} catch (error) {
  process.stderr.write(`${error.code ?? 'refused'}: ${error.message}\n`);
  process.exitCode = 1;
}
