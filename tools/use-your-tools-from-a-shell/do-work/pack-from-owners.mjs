#!/usr/bin/env node
// tools/use-your-tools-from-a-shell/do-work/pack-from-owners.mjs
//
// Writes the files this program carries from their owners (command.json `packs.files`): each owner's bytes, unchanged, to
// the place the program imports them from. Run it after an owner's file changes; nothing here is copied by hand. It is
// not an install file: the installed command only reads the packed bytes.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import settings from './command.json' with { type: 'json' };

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOLS = join(HERE, '..', '..');

/** Copies every packed file from its owner; answers the packed paths written. */
export function packFromOwners({ rules = settings, tools = TOOLS, here = HERE } = {}) {
  return rules.packs.files.map(row => {
    const to = join(here, row.packed);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(tools, row.owner), to);
    return to;
  });
}

if (startedAsThisProgram()) for (const path of packFromOwners()) process.stdout.write(`${path}\n`);

// Whether node was started with this file, compared by real path: a run through a linked folder (the Workshop place is a link to
// its tree) is this program too. A string compare of argv[1] with this file's URL made such runs exit 0 having done nothing.
function startedAsThisProgram() {
  const fs = process.getBuiltinModule('node:fs');
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)); } catch { return false; }
}
