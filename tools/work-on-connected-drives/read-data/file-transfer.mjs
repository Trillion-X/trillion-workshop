// tools/work-on-connected-drives/read-data/file-transfer.mjs
//
// Purpose: copy or move files and folders the person chose to one or more folders on connected drives, checked by
// content, pausable and stoppable at any moment.
//
// Two halves in one file:
//   - the worker, runTransfer({ stateDir }), run inside the tool's own run (the engine ends a run's every process when
//     it ends, so nothing is left running behind it):
//     <state>/job.json is the request { id, sources, destinations, mode: "copy" | "move", created_at }.
//     1. The first start plans it into <state>/plan.json: every file under every source, and for each source and
//        destination the name it gets there (its own name, or "<name> 2", "<name> 3" ... when that name is taken; a
//        folder source keeps its structure under its own name). A restart reuses the plan, so names never shift.
//     2. Each file is read once and written to every destination under "<name>.partial"; the BLAKE3 of the source's
//        bytes is taken while reading, each written copy is read back and must have the same BLAKE3, and only then is
//        the partial renamed to its name (with the source's modification time). A finished file is appended to
//        <state>/done.jsonl, so a stopped transfer continues from the next file.
//     3. mode "move": only after every copy of everything is verified, each source goes to the Trash (/usr/bin/trash,
//        recoverable). A move to one folder on the same drive is a rename and copies nothing.
//     Progress is rewritten atomically to <state>/progress.json:
//       { state, files_done, files_total, bytes_done, bytes_total, current, errors, updated_at }
//     state: planning | running | paused | stopped | finished | failed. <state>/worker.pid holds the running pid.
//     Between every chunk and every file it passes work-control.mjs's checkpoint: a pause holds there, a stop removes
//     the partial files, closes everything and exits.
//   - createTransfers({ folder }): the run's side. start() checks the request and runs the worker in <folder>/<id>
//     until it ends; list() reads every transfer's request, progress and whether its worker runs; restart(id) runs a
//     stopped one again.
//
// Invariants:
// - A source is never removed unless every one of its copies was verified by content.
// - Nothing is written under its final name before it is verified.
// - Identities are BLAKE3 (never SHA-256).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { blake3 } from '@noble/hashes/blake3.js';
import { WorkStopped, createCheckpoint, isAlive, readPid } from './work-control.mjs';
import { driveOf } from '../../connected-drives/read-data/drive-folder.mjs';

const CHUNK_BYTES = 8 * 1024 * 1024;
const PROGRESS_EVERY_MS = 500;
const MODES = new Set(['copy', 'move']);
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

async function writeAtomic(file, value) {
  const temporary = `${file}.${process.pid}.partial`;
  await fsp.writeFile(temporary, JSON.stringify(value, null, 2));
  await fsp.rename(temporary, file);
}

/** "<name> 2", "<name> 3" ... before the extension of a file, after the whole name of a folder; the first free one. */
export async function freeName(folder, name, isFolder, taken = new Set()) {
  const dot = isFolder ? -1 : name.lastIndexOf('.');
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let copy = 1; ; copy += 1) {
    const candidate = copy === 1 ? name : `${stem} ${copy}${extension}`;
    if (taken.has(path.join(folder, candidate))) continue;
    try { await fsp.lstat(path.join(folder, candidate)); } catch { return candidate; }
  }
}

async function filesUnder(root) {
  const files = [], folders = [];
  const visit = async (folder, relative) => {
    for (const entry of await fsp.readdir(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name), inside = path.join(relative, entry.name);
      if (entry.isDirectory()) { folders.push(inside); await visit(full, inside); }
      else if (entry.isFile()) files.push({ source: full, relative: inside, bytes: (await fsp.lstat(full)).size });
    }
  };
  await visit(root, '');
  return { files, folders };
}

export async function planTransfer(job) {
  const taken = new Set();
  const items = [];
  for (const source of job.sources) {
    const stat = await fsp.lstat(source);
    const isFolder = stat.isDirectory();
    const under = isFolder ? await filesUnder(source) : { files: [{ source, relative: '', bytes: stat.size }], folders: [] };
    const targets = [];
    for (const destination of job.destinations) {
      const name = await freeName(destination, path.basename(source), isFolder, taken);
      taken.add(path.join(destination, name));
      targets.push(path.join(destination, name));
    }
    const rename = job.mode === 'move' && job.destinations.length === 1 && (await fsp.stat(job.destinations[0])).dev === stat.dev;
    items.push({ source, is_folder: isFolder, targets, rename, folders: under.folders, files: under.files });
  }
  return { items };
}

const hashFile = async file => {
  const hash = blake3.create();
  for await (const chunk of fs.createReadStream(file, { highWaterMark: CHUNK_BYTES })) hash.update(chunk);
  return Buffer.from(hash.digest()).toString('hex');
};

const moveToTrash = file => new Promise((resolve, reject) => execFile('/usr/bin/trash', [file], error => error ? reject(new Error(`${path.basename(file)} could not be moved to the Trash.`)) : resolve()));

export async function runTransfer({ stateDir, pollMs = 500, trash = moveToTrash, noteWritten = () => {} }) {
  const job = readJson(path.join(stateDir, 'job.json'));
  if (!job) throw new Error('This transfer has no request.');
  // What the transfer is, in words its progress card reads (computer/report-progress.json drive-transfer row), and the
  // worker's pid, so a card whose worker died says it stopped.
  const what = job.sources.length === 1 ? path.basename(job.sources[0]) : `${job.sources.length} items`;
  const progress = { state: 'planning', mode: job.mode, doing: job.mode === 'move' ? 'Moving' : 'Copying', what, to: job.destinations.map(folder => path.basename(folder)).join(', '), pid: process.pid, files_done: 0, files_total: 0, bytes_done: 0, bytes_total: 0, current: null, errors: [], updated_at: null };
  let writtenAt = 0;
  const write = async (force = false) => {
    if (!force && Date.now() - writtenAt < PROGRESS_EVERY_MS) return;
    writtenAt = Date.now();
    progress.updated_at = new Date().toISOString();
    await writeAtomic(path.join(stateDir, 'progress.json'), progress);
  };
  const pass = createCheckpoint(stateDir, { pollMs, onState: async state => { progress.state = state; await write(true); } });
  await write(true);
  const planFile = path.join(stateDir, 'plan.json');
  let plan = readJson(planFile);
  if (!plan) { plan = await planTransfer(job); await writeAtomic(planFile, plan); }
  const doneFile = path.join(stateDir, 'done.jsonl');
  const done = new Set((fs.existsSync(doneFile) ? fs.readFileSync(doneFile, 'utf8') : '').split('\n').filter(Boolean));
  const copies = plan.items.flatMap((item, index) => item.rename ? [] : item.files.map(file => ({ ...file, key: `${index}:${file.relative}`, targets: item.targets.map(target => path.join(target, file.relative)) })));
  progress.files_total = copies.length + plan.items.filter(item => item.rename).length;
  progress.bytes_total = copies.reduce((sum, file) => sum + file.bytes * file.targets.length, 0);
  for (const file of copies) if (done.has(file.key)) { progress.files_done += 1; progress.bytes_done += file.bytes * file.targets.length; }
  progress.state = 'running';
  await write(true);
  const partials = new Set();
  try {
    for (const item of plan.items) {
      await pass();
      if (item.rename) {
        if (!done.has(item.source)) {
          await fsp.rename(item.source, item.targets[0]);
          await noteWritten(item.targets[0]);
          await fsp.appendFile(doneFile, `${item.source}\n`); done.add(item.source);
        }
        progress.files_done += 1;
        continue;
      }
      for (const target of item.targets) {
        if (item.is_folder) for (const folder of ['', ...item.folders]) await fsp.mkdir(path.join(target, folder), { recursive: true });
      }
    }
    for (const file of copies) {
      if (done.has(file.key)) continue;
      await pass();
      progress.current = file.source;
      const handles = [];
      const source = await fsp.open(file.source, 'r');
      const hash = blake3.create();
      try {
        for (const target of file.targets) { const partial = `${target}.partial`; partials.add(partial); handles.push(await fsp.open(partial, 'w')); }
        const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
        for (let offset = 0; ;) {
          await pass();
          const { bytesRead } = await source.read(buffer, 0, CHUNK_BYTES, offset);
          if (!bytesRead) break;
          const chunk = buffer.subarray(0, bytesRead);
          hash.update(chunk);
          await Promise.all(handles.map(handle => handle.write(chunk, 0, bytesRead)));
          offset += bytesRead;
          progress.bytes_done += bytesRead * handles.length;
          await write();
        }
      } finally {
        await source.close();
        await Promise.all(handles.map(handle => handle.close()));
      }
      const expected = Buffer.from(hash.digest()).toString('hex');
      const stat = await fsp.stat(file.source);
      for (const target of file.targets) {
        const partial = `${target}.partial`;
        if (await hashFile(partial) !== expected) {
          await fsp.rm(partial, { force: true }); partials.delete(partial);
          throw new Error(`The copy of ${path.basename(file.source)} did not match the original, so it was not kept.`);
        }
        await fsp.utimes(partial, stat.atime, stat.mtime);
        await fsp.rename(partial, target); partials.delete(partial);
        await noteWritten(target);
      }
      await fsp.appendFile(doneFile, `${file.key}\n`); done.add(file.key);
      progress.files_done += 1;
      await write();
    }
    progress.current = null;
    if (job.mode === 'move') for (const item of plan.items) if (!item.rename) { await pass(); await trash(item.source); }
    progress.state = 'finished';
  } catch (error) {
    for (const partial of partials) await fsp.rm(partial, { force: true });
    if (error instanceof WorkStopped) progress.state = 'stopped';
    else { progress.state = 'failed'; progress.errors.push({ error: error.message, at: new Date().toISOString() }); }
  }
  progress.current = null;
  await write(true);
  return progress;
}

// ---- the server's side ----------------------------------------------------------------------------------------------

export function createTransfers({ folder, runWorker = runHere }) {
  const stateOf = id => path.join(folder, id);
  const notesById = new Map();

  async function validate({ sources, destinations, mode, devices }) {
    if (!MODES.has(mode)) throw Object.assign(new Error('Choose copy or move.'), { status: 400 });
    if (!Array.isArray(sources) || !sources.length || !Array.isArray(destinations) || !destinations.length) throw Object.assign(new Error('Choose what to copy and where it goes.'), { status: 400 });
    const realSources = [], realDestinations = [];
    for (const source of sources) {
      const found = await driveOf(source, devices);
      if (!found) throw Object.assign(new Error(`${path.basename(String(source))} is not on a connected drive.`), { status: 403 });
      realSources.push(found.real);
    }
    for (const destination of destinations) {
      const found = await driveOf(destination, devices);
      if (!found) throw Object.assign(new Error(`${path.basename(String(destination))} is not a folder on a connected drive.`), { status: 403 });
      if (!(await fsp.stat(found.real)).isDirectory()) throw Object.assign(new Error(`${path.basename(found.real)} is a file, not a folder.`), { status: 400 });
      realDestinations.push(found.real);
    }
    for (const source of realSources) for (const destination of realDestinations) {
      if (destination === source || destination.startsWith(source + path.sep)) throw Object.assign(new Error('A folder cannot be copied into itself.'), { status: 400 });
      if (mode === 'move' && path.dirname(source) === destination) throw Object.assign(new Error(`${path.basename(source)} is already in that folder.`), { status: 400 });
    }
    return { sources: realSources, destinations: realDestinations, mode };
  }

  async function preview(input) {
    const checked = await validate(input);
    return { ready: true, ...checked };
  }

  async function start(input, { noteWritten } = {}) {
    const { sources: realSources, destinations: realDestinations, mode } = await validate(input);
    const id = crypto.randomUUID();
    await fsp.mkdir(stateOf(id), { recursive: true });
    await writeAtomic(path.join(stateOf(id), 'job.json'), { id, sources: realSources, destinations: realDestinations, mode, created_at: new Date().toISOString() });
    if (typeof noteWritten === 'function') notesById.set(id, noteWritten);
    return { id, ...(await runWorker(stateOf(id), { noteWritten })) };
  }

  function list() {
    let ids = [];
    try { ids = fs.readdirSync(folder, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name); } catch {}
    return ids.map(id => {
      const stateDir = stateOf(id), job = readJson(path.join(stateDir, 'job.json'));
      if (!job) return null;
      return { id, stateDir, job, progress: readJson(path.join(stateDir, 'progress.json')), running: isAlive(readPid(stateDir, 'worker.pid')) };
    }).filter(Boolean);
  }

  async function restart(id) {
    const transfer = list().find(row => row.id === id);
    if (!transfer || transfer.running || ['finished'].includes(transfer.progress?.state)) return false;
    await runWorker(transfer.stateDir, { noteWritten: notesById.get(id) });
    return true;
  }

  return { start, preview, list, restart };
}

// The worker inside this run, its pid kept in <state>/worker.pid while it works so list() reads it as running.
async function runHere(stateDir, { noteWritten } = {}) {
  const pidFile = path.join(stateDir, 'worker.pid');
  await fsp.writeFile(pidFile, String(process.pid));
  try { return await runTransfer({ stateDir, noteWritten }); } finally { await fsp.rm(pidFile, { force: true }); }
}

// ---- Taking a file off a card once Files holds it ------------------------------------------------------------------
// A move whose destination is Files: Files' copy is the verified copy, and the source is removed only after three proofs.
// Two functions, each a tool row (what-this-tool-does-and-how-to-run-it.json):
//   identifyAFileOnACard({ card, path })      -> { identity, size, mtime_ns, ino }   read only (see-connected-drives)
//   removeAFileFilesHolds({ card, path, identity, size, mtime_ns, ino, held, granted_cards, computer })
//                                             -> { removed, path, identity, size, volume_identity, granted_by, reason }
// A removal refuses (an error with `status` 400, 403, 404 or 409 and a message the person can read) unless:
// 1. the card holds a grant: the volume's own identity (the file the host's file-event daemon keeps in it, the one
//    tools/connected-drives camera-card-index.mjs reads) is named in `granted_cards` (DATA the caller keeps: volume_identity,
//    granted_by, reason, granted_at; decided once when the person gives it, read at every later run), and the folder the
//    engine handed this run (`computer.change-a-folder.folder`, by its real path) is that card's mount. A grant belongs to
//    one volume by its identity, never by its name or path: another card at the same name holds none, and neither does this
//    card when its identity cannot be read;
// 2. Files holds these bytes: `held` is Files' own answer for the identity (its `identity` and `byte_length`), and both equal
//    what was read from the card;
// 3. the file is the one that was read: inside the card, one regular file, with the size, modified time and inode that
//    identifyAFileOnACard measured.
// Nothing here lists, moves or removes anything but the one file named; there is no recursive removal.
const VOLUME_IDENTITY_FILE = '.fseventsd/fseventsd-uuid';
const VOLUME_IDENTITY_TEXT = /^[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/;
const CHANGE_A_FOLDER = 'change-a-folder';
const refusal = (status, message) => Object.assign(new Error(message), { status });
const lies = (child, parent) => child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

async function realOf(target, what) {
  if (typeof target !== 'string' || !path.isAbsolute(target)) throw refusal(400, `${what} must be an absolute path.`);
  try { return await fsp.realpath(target); } catch { throw refusal(404, `${what} is not there.`); }
}

/** The identity the volume at `real` carries (upper case, as macOS writes it), or null when it carries none. */
export async function volumeIdentityOf(real) {
  const text = await fsp.readFile(path.join(real, VOLUME_IDENTITY_FILE), 'utf8').catch(() => null);
  return text !== null && VOLUME_IDENTITY_TEXT.test(text.trim()) ? text.trim().toUpperCase() : null;
}

/** One regular file lying inside the card at `root`, with its size, modified time (ns) and inode as exact values. */
async function fileOnTheCard(root, target) {
  const real = await realOf(target, 'The file');
  if (!lies(real, root)) throw refusal(403, 'That file is not on the card.');
  const stat = await fsp.lstat(real, { bigint: true });
  if (!stat.isFile()) throw refusal(409, 'That path is not one regular file.');
  return { real, measured: { size: Number(stat.size), mtime_ns: String(stat.mtimeNs), ino: String(stat.ino) } };
}

export async function identifyAFileOnACard({ card, path: target }) {
  const root = await realOf(card, 'The card');
  const { real, measured: before } = await fileOnTheCard(root, target);
  const hash = blake3.create();
  for await (const chunk of fs.createReadStream(real, { highWaterMark: CHUNK_BYTES })) hash.update(chunk);
  // A file written while it was read is not the file that was identified.
  const { measured: after } = await fileOnTheCard(root, real);
  if (JSON.stringify(before) !== JSON.stringify(after)) throw refusal(409, 'The file changed while it was read.');
  return { identity: `1f:${Buffer.from(hash.digest()).toString('hex')}`, ...before };
}

/** What the grant for the card at `root` (its real path) says, or the refusal. */
async function grantFor(root, grantedCards, computer) {
  const handed = computer?.[CHANGE_A_FOLDER]?.folder;
  if (typeof handed !== 'string' || await fsp.realpath(handed).catch(() => null) !== root) {
    throw refusal(403, 'The engine did not hand this run the card as its change-a-folder grant.');
  }
  const identity = await volumeIdentityOf(root);
  if (identity === null) throw refusal(403, 'This card carries no identity, so no grant can name it.');
  const entry = Array.isArray(grantedCards)
    ? grantedCards.find(granted => typeof granted?.volume_identity === 'string' && granted.volume_identity.toUpperCase() === identity)
    : null;
  if (!entry) throw refusal(403, `No grant names this card (${identity}).`);
  return { volume_identity: identity, granted_by: entry.granted_by ?? null, reason: entry.reason ?? null };
}

export async function removeAFileFilesHolds({ card, path: target, identity, size, mtime_ns, ino, held, granted_cards, computer }) {
  const root = await realOf(card, 'The card');
  const grant = await grantFor(root, granted_cards, computer);
  if (typeof identity !== 'string' || held?.identity !== identity || held?.byte_length !== size) {
    throw refusal(409, 'Files does not hold these exact bytes at this size.');
  }
  const { real, measured } = await fileOnTheCard(root, target);
  if (measured.size !== size || measured.mtime_ns !== mtime_ns || measured.ino !== ino) {
    throw refusal(409, 'The file on the card is not the file that was identified.');
  }
  await fsp.unlink(real);
  return { removed: true, path: real, identity, size, ...grant };
}
