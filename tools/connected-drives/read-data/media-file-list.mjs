// tool:list-the-media-files-on-a-drive: the video, audio and picture files on one connected drive or camera card, by
// name, size and time only. No file's bytes are read and nothing on the drive is written.
//
// A file modified within settle_seconds is still being written (a copy under way, a card being filled): it is counted
// in `settling` and left out, and a later look lists it once it has been still that long, so a half-copied file is never
// offered. The key is the path under the drive with its size and modified time, so a file that changes is a new key.
// What is media, and which folders a drive keeps for itself, are file-kinds.json's (DATA); a link is never followed.
import fs from 'node:fs';
import path from 'node:path';
import { driveOf } from './drive-folder.mjs';
import { connectedDrives } from './drives.mjs';
import { fileKinds, kindOf } from './file-kinds.mjs';

const MEDIA_KINDS = ['video', 'audio', 'pictures'];
const fail = message => new Error(message);

/** The media under `root`: {files, settling, skipped, truncated}. Pure over its deps (list, stat, now) so it tests without a drive. */
export function listMediaFiles(root, { kinds, settle_seconds, limit } = {}, { list = fs.readdirSync, stat = fs.lstatSync, now = Date.now() } = {}) {
  const wanted = new Set(Array.isArray(kinds) && kinds.length ? kinds : MEDIA_KINDS);
  for (const kind of wanted) if (!MEDIA_KINDS.includes(kind)) throw fail(`kinds may be ${MEDIA_KINDS.join(', ')}, not ${JSON.stringify(kind)}.`);
  const settleMs = (settle_seconds !== undefined && Number.isFinite(Number(settle_seconds)) ? Number(settle_seconds) : 10) * 1000;
  const most = Number.isInteger(limit) && limit > 0 ? limit : 20000;
  const own = new Set(fileKinds.skip_folders);
  const files = [];
  const skipped = { hidden: 0, not_media: 0 };
  let settling = 0;
  let truncated = false;
  const walk = folder => {
    let names;
    try { names = list(folder).sort(); } catch (error) { throw fail(`Cannot list ${folder}: ${error.code ?? error.message}.`); }
    for (const name of names) {
      if (name.startsWith('.') || own.has(name)) { skipped.hidden += 1; continue; }
      const full = path.join(folder, name);
      const info = stat(full);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) { walk(full); continue; }
      if (!info.isFile()) continue;
      const kind = kindOf(name);
      if (!wanted.has(kind)) { skipped.not_media += 1; continue; }
      const modifiedMs = Math.floor(info.mtimeMs);
      if (now - modifiedMs < settleMs) { settling += 1; continue; }
      if (files.length >= most) { truncated = true; continue; }
      const relative = path.relative(root, full).split(path.sep).join('/');
      files.push({ key: `${relative}:${info.size}:${modifiedMs}`, name, path: relative, bytes: info.size, modified: new Date(modifiedMs).toISOString(), kind });
    }
  };
  walk(root);
  return { files, settling, skipped, truncated };
}

/** `tool:list-the-media-files-on-a-drive`: only a drive the drives reader lists as connected is read (driveOf). */
export async function listMediaFilesOnADriveTool({ mount, ...options } = {}, _context, deps = {}) {
  if (typeof mount !== 'string' || !mount) throw fail('Say which drive: its mount, like /Volumes/1TB SSD.');
  const found = await driveOf(mount, await connectedDrives(deps));
  if (!found) throw fail(`${mount} is not on a connected drive.`);
  return { mount, ...listMediaFiles(found.real, options, deps.media ?? {}) };
}
