import { lstat, mkdir, mkdtemp, realpath, rename } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The pin workflow calls this after laying packages. Build outside the place,
// then move only the reserved generated folder inside each owning tool.
export async function prepareWorkspacePages(place) {
  place = await realpath(place);
  const tools = join(place, 'tools');
  if (await realpath(tools) !== tools) throw new Error('The pinned place’s tools folder must stay inside the place.');
  const builder = join(tools, 'workspace-pieces/scripts/build-owned-workspace-pages.mjs');
  if (!await lstat(builder).catch(error => { if (error.code !== 'ENOENT') throw error; })) return { skipped: true };
  const { buildOwnedWorkspacePages } = await import(pathToFileURL(builder).href);
  // Stage beside the checkout so publishing by rename stays on the same mount.
  const stage = await mkdtemp(join(dirname(place), '.workshop-owned-pages-'));
  const compiled = await buildOwnedWorkspacePages(place, stage);
  const plans = await Promise.all(compiled.owners.map(async owner => {
    const tool = join(tools, owner);
    if (await realpath(tool) !== tool) throw new Error(`${owner} must be a real owning tool folder.`);
    // What an owner may declare, and which files it owns, is the page build's own rule (build-owned-workspace-pages.mjs reads each
    // part.json's workspace_pages and refuses what it does not read); the owners it names are the owners here. This program only
    // places each owner's built files in the owner's own show folder. It once also required each owner's tool card to declare
    // its show folder; the page build stopped reading cards, so a tool that lost its card (records-door, admit-attachments-to-a-
    // message, dec8-d5, Dec 9 2026) stopped every place move with a refusal no declaration could now satisfy.
    return { owner, show: join(tool, 'show'), from: join(stage, owner, 'show') };
  }));
  const rollback = join(stage, 'preceding');
  await mkdir(rollback);
  const changed = [];
  try {
    for (const { owner, show, from } of plans) {
      await mkdir(show, { recursive: true });
      if (!(await lstat(show)).isDirectory()) throw new Error(`${show} is not an owning show folder.`);
      const active = join(show, 'built');
      const before = join(rollback, owner);
      const moved = await rename(active, before).then(() => true, error => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      const change = { active, before, from, moved, installed: false };
      changed.push(change);
      await rename(from, active);
      change.installed = true;
    }
  } catch (error) {
    for (const { active, before, from, moved, installed } of changed.reverse()) {
      if (installed) await rename(active, from);
      if (moved) await rename(before, active);
    }
    throw error;
  }
  return { ...compiled, recovery: rollback };
}

if (process.argv[1] && startedAsThisProgram()) {
  if (!process.argv[2]) throw new Error('Give the path to the pinned Workshop place.');
  console.log(JSON.stringify(await prepareWorkspacePages(resolve(process.argv[2]))));
}

// Whether node was started with this file, compared by real path: a run through a linked folder (the Workshop place is a link to
// its tree) is this program too. A string compare of argv[1] with this file's URL made such runs exit 0 having done nothing.
function startedAsThisProgram() {
  const fs = process.getBuiltinModule('node:fs');
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)); } catch { return false; }
}
