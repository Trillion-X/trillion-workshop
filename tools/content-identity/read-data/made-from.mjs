// tools/content-identity/read-data/made-from.mjs
//
// The made-from record: what a made file was made from, written by the tool that makes it at the moment it makes it, so no
// actor ever declares it afterwards (Brian, Dec 9 2026, 8:44 PM CST: "the aiagen tor a human or a racon shoudlnt avhe tomaualy
// declare whtat htey did that is the abusrd part"). One format, written here and by made_from.py beside this file:
//
//   <file>.made-from.json  {"recipe": "1f:... | workflow:...", "inputs": [{"identity": "1f:...", "path"?: "...", "owner"?: "..."}],
//                           "tool": "tool:...", "run": "..." | null, "made_by": "..." | null, "bytes": N, "output": "1f:...", ...extra}
//
// `recipe` names the exact instructions the file was made with (the identity of a request, of an argument list with its input
// bytes, or a named recipe); `inputs` the identity of every file read; `run` and `made_by` are read from the environment the
// tool runs in (WF_RUN, WF_ACTOR), never typed by a caller; `bytes` and `output` tie the record to these exact bytes, so a
// record beside a file that was later replaced proves nothing. Readers: the Files scratch road and the cut keeper
// (ai-command-center .claude/hooks/lib/made_from.py), continue-an-existing-cut's apply, media-composition's stage reuse.
import { closeSync, existsSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { makeHashCodeHasher } from './identity.mjs';

export const SIDECAR = '.made-from.json';
const IDENTITY = /^1f:[0-9a-f]{64}$/;

export const madeFromOf = path => `${path}${SIDECAR}`;

/** The BLAKE3 identity of a file's bytes, read in bounded chunks. */
export function identityOfFileBytes(path, chunkBytes = 8 * 1024 * 1024) {
  const hasher = makeHashCodeHasher(), chunk = Buffer.allocUnsafe(chunkBytes), fd = openSync(path, 'r');
  try {
    for (let read; (read = readSync(fd, chunk, 0, chunk.length, null)) > 0;) hasher.update(chunk.subarray(0, read));
  } finally { closeSync(fd); }
  return hasher.identity();
}

/** Who and which run is making files now: the run and actor the workflow engine runs this tool under. */
export function makingNow(environment = process.env) {
  return { run: environment.WF_RUN || null, made_by: environment.WF_ACTOR || null };
}

/**
 * Write the record beside `path`, a file just made. `inputs` are [{identity, path?, owner?}] (an input given as a path is read for
 * its identity here); `output` is the file's identity when the caller has it already, else it is read. Returns the record.
 */
export function recordMadeFrom(path, { tool, recipe, inputs = [], output = null, ...extra }, environment = process.env) {
  if (typeof tool !== 'string' || !tool) throw new TypeError(`A made-from record names the tool that made ${path}.`);
  if (typeof recipe !== 'string' || !recipe) throw new TypeError(`A made-from record names the recipe ${path} was made with.`);
  const named = inputs.map(input => {
    const item = typeof input === 'string' ? { path: input } : { ...input };
    if (!item.identity && item.path) item.identity = identityOfFileBytes(item.path);
    if (!IDENTITY.test(item.identity ?? '')) throw new TypeError(`Each input of ${path} needs its identity (1f:<64 hex>).`);
    return item;
  });
  const record = { recipe, inputs: named, tool, ...makingNow(environment), ...extra, bytes: statSync(path).size,
    output: output ?? identityOfFileBytes(path) };
  writeFileSync(madeFromOf(path), `${JSON.stringify(record, null, 1)}\n`);
  return record;
}

/** Take away the record beside `path`, before the file is made again, so a failed making leaves no record vouching for it. */
export function forgetMadeFrom(path) {
  rmSync(madeFromOf(path), { force: true });
}

/** The valid record beside `path`, or null: it names its tool and recipe, every input's identity, and these bytes. */
export function readMadeFrom(path, identity = null) {
  try {
    if (!existsSync(madeFromOf(path))) return null;
    const found = JSON.parse(readFileSync(madeFromOf(path), 'utf8'));
    if (!found || typeof found !== 'object' || !found.tool || !found.recipe || !Array.isArray(found.inputs)) return null;
    if (!found.inputs.every(item => IDENTITY.test(item?.identity ?? ''))) return null;
    if (found.bytes !== statSync(path).size) return null;
    if (!IDENTITY.test(found.output ?? '') || found.output !== (identity ?? identityOfFileBytes(path))) return null;
    return found;
  } catch {
    return null;
  }
}
