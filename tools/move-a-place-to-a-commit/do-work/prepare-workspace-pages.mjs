import { lstat, mkdir, mkdtemp, readFile, realpath, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The pin workflow calls this after laying packages. Build outside the place,
// then move only the reserved generated folder inside each owning tool.
export async function prepareWorkspacePages(place) {
  place = await realpath(place);
  const tools = join(place, 'tools');
  if (await realpath(tools) !== tools) throw new Error('The pinned place’s tools folder must stay inside the place.');
  const builder = join(tools, 'workspace-pieces/scripts/build-owned-workspace-pages.mjs');
  if (!await lstat(builder).catch(error => { if (error.code !== 'ENOENT') throw error; })) return { skipped: true };
  const { buildOwnedWorkspacePages, TOOL_CARD } = await import(pathToFileURL(builder).href);
  const stage = await mkdtemp(join(tmpdir(), 'workshop-owned-pages-'));
  const compiled = await buildOwnedWorkspacePages(place, stage);
  const plans = await Promise.all(compiled.owners.map(async owner => {
    const tool = join(tools, owner);
    if (await realpath(tool) !== tool) throw new Error(`${owner} must be a real owning tool folder.`);
    const card = await readFile(join(tool, TOOL_CARD), 'utf8').then(JSON.parse, error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (card) {
      const declared = card.records.find(({ payload }) => payload?.id === `tool:${owner}` && payload.invoke?.pages)?.payload.invoke.pages
        ?? card.invoke?.pages;
      if (declared?.package !== owner || declared.folder !== 'show') {
        throw new Error(`${owner} must declare its own show folder before its browser files can be placed.`);
      }
    } else {
      // A part (a folder under tools/ with no tool card) that declares workspace_pages in its own part.json is a page owner whose
      // browser files live in its show folder (the page build, build-owned-workspace-pages.mjs, reads that declaration, not a
      // card). Dec 9 2026, 4:45 PM CST: records-door lost its card (dec8-d5) and kept its pages, and every place move stopped here.
      const part = await readFile(join(tool, 'part.json'), 'utf8').then(JSON.parse, error => {
        if (error.code !== 'ENOENT') throw error;
        return {};
      });
      if (!part.workspace_pages || typeof part.workspace_pages !== 'object') {
        throw new Error(`${owner} has no tool card and declares no workspace_pages in its part.json, so its browser files have no owner.`);
      }
    }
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
