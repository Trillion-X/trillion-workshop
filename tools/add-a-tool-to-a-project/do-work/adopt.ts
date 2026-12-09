// tools/add-a-tool-to-a-project/do-work/adopt.ts
//
// A project becomes the source of a tool it holds: the one operation that moves a tool's editable home from one repository to
// another, for any tool and any two repositories. The folder is taken by pointer exactly as an add takes it (add: the same
// fetch, the same identity check, the same projection, the same write under the record's lock; a copy the project already
// holds unedited at that pointer is taken as it is), and its record line is then written as the project's own (`from:
// "made-here"`), keeping where it came from in the line itself (`adopted_from`: the pointer, the source folder, the commit, the
// folder identity and every file's source digest). The old source then takes the new one as its source through the ordinary
// publish and keep-tool-copies-in-step, and every other copy follows by the source-move rule (a pointer that names another
// repository holding the same files changes no name and no file).
//
//   node do-work/adopt.ts GRANTED-FOLDER < {"project", "tool", "from", "files_blake3"?, "as"?, "into"?, "record_at"?, "clones"?}
//     prints {"adopted", "refused", "add"} once; exits 1 when refused, 2 when it could not run.
//
// NON-NEGOTIABLE INVARIANTS
//   1. The bytes are the pointer's: a registry pointer is checked by add against its files_blake3; a direct pointer must give
//      files_blake3, and the folder at its commit is fetched and checked before anything is written (identity-mismatch).
//   2. A source holds the whole folder: an add that left any of the tool's files out (a test that imports a tool the project
//      does not hold) is refused (partial-folder) and the line stays an ordinary copy, which a later adopt takes as it is.
//   3. A name the project already holds as its own is refused (already-made-here); nothing is written.
//   4. The line is rewritten under the record's lock, compare-and-set on the record read after the add (RecordChanged:
//      record-changed-meanwhile). The tools the folder needs stay copies of their own sources.
//   5. No tool name and no repository is special: the input names both.
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { add, projectInGrant, type AddInput, type AddOutput, type Refusal } from './add.ts';
import { FetchedCommit, GitRefused, NotAtCommit } from '../read-data/fetch-folder.ts';
import { isReachableAddress } from '../read-data/registry.ts';
import { BadPlace, RecordChanged, placeOf, readProjectRecord, recordPlace, writeProjectRecord, type ToolRecord } from '../read-data/record.ts';

export type AdoptInput = AddInput & { files_blake3?: string };
export type AdoptRefusal = { tool: string; why: Refusal['why'] | 'already-made-here' | 'partial-folder' | 'no-identity'; said: string; diff?: string };
/** Where an adopted folder came from: the pointer it was taken by, its source folder, and the exact files it was taken as. */
export type AdoptedFrom = { from: ToolRecord['from']; source?: { repo: string; path: string }; commit: string; files_blake3: string;
  files: Record<string, string>; projected_files?: Record<string, string> };
export type AdoptOutput = { adopted: { tool: string; at: string; commit: string; files: number; files_blake3: string } | null; refused: AdoptRefusal[]; add: AddOutput | null };

const HEX64 = /^[0-9a-f]{64}$/;
const refusedOnly = (refused: AdoptRefusal[], added: AddOutput | null = null): AdoptOutput => ({ adopted: null, refused, add: added });

/** The record's folder of `project` (its one record, else record_at, else its top). */
function recordFolderOf(project: string, recordAt: string | undefined): string {
  const found = recordPlace(project);
  return join(project, found ?? (recordAt === undefined ? '' : placeOf(recordAt, 'record_at')));
}

/** The identity of a direct pointer's folder at its commit, fetched as an add fetches it; a refusal when it cannot be read. */
function directIdentity(input: AdoptInput, name: string): string | AdoptRefusal {
  const from = input.from as { repo: string; path: string; commit: string; paths?: string[] };
  const staging = mkdtempSync(join(realpathSync(input.project), '.git', 'adopting-'));
  try {
    return new FetchedCommit(staging, from.repo, from.commit, 0, (input.clones ?? []).map(clone => realpathSync(clone))).folder(from.path, from.paths).files_blake3;
  } catch (error) {
    if (error instanceof NotAtCommit) return { tool: name, why: 'tool-not-found-at-commit', said: error.message };
    if (error instanceof GitRefused) return { tool: name, why: 'fetch-refused', said: error.message };
    throw error;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export async function adopt(input: AdoptInput): Promise<AdoptOutput> {
  const name = typeof input.as === 'string' ? input.as : String(input.tool);
  const project = realpathSync(input.project);
  let recordFolder: string;
  try { recordFolder = recordFolderOf(project, input.record_at); } catch (error) {
    if (error instanceof BadPlace) return refusedOnly([{ tool: name, why: 'bad-place', said: error.message }]);
    throw error;
  }
  if (readProjectRecord(recordFolder).record.tools[name]?.from === 'made-here') {
    return refusedOnly([{ tool: name, why: 'already-made-here', said: `${name} is already this project's own tool; there is nothing to adopt.` }]);
  }
  const { files_blake3: given, ...addInput } = input;
  if (typeof input.from === 'object' && input.from !== null) {
    if (typeof given !== 'string' || !HEX64.test(given)) {
      return refusedOnly([{ tool: name, why: 'no-identity', said: 'A direct pointer is adopted only with files_blake3, the identity of the folder at its commit, so the bytes taken are the bytes meant.' }]);
    }
    const found = directIdentity(input, name);
    if (typeof found !== 'string') return refusedOnly([found]);
    if (found !== given) {
      return refusedOnly([{ tool: name, why: 'identity-mismatch', said: `The files at ${input.from.commit} have identity ${found}, not the given ${given}; nothing was written.` }]);
    }
  }

  const added = await add(addInput);
  if (added.refused.length) return refusedOnly(added.refused, added);
  const leftOut = added.tests_left_out.filter(item => item.tool === name);
  if (leftOut.length) {
    return refusedOnly([{ tool: name, why: 'partial-folder', said: `${leftOut.length === 1 ? '1 file' : `${leftOut.length} files`} of ${name} import a tool this project does not hold (first: ${leftOut[0].file} imports ${leftOut[0].import}), so the add left them out and a source holds the whole folder. ${name} is held as an ordinary copy; add what those files import, then adopt again.` }], added);
  }

  const { expected, record } = readProjectRecord(recordFolder);
  const line = record.tools[name];
  if (!line || line.from === 'made-here' || !line.files || !line.copied_at_commit || !line.copied_at_files_blake3) {
    return refusedOnly([{ tool: name, why: 'record-changed-meanwhile', said: `The record's line ${name} is not the copy the add answered for.` }], added);
  }
  const adoptedFrom: AdoptedFrom = { from: line.from, ...(line.source ? { source: line.source } : {}), commit: line.copied_at_commit,
    files_blake3: line.copied_at_files_blake3, files: line.files, ...(line.projected_files ? { projected_files: line.projected_files } : {}) };
  const own: ToolRecord & { adopted_from: AdoptedFrom } = { at: line.at, from: 'made-here', synced: false,
    ...(line.needs_tools ? { needs_tools: line.needs_tools } : {}), ...(line.closure_blake3 ? { closure_blake3: line.closure_blake3 } : {}),
    ...(line.executable_files ? { executable_files: line.executable_files } : {}), adopted_from: adoptedFrom };
  try {
    writeProjectRecord(recordFolder, { ...record, tools: { ...record.tools, [name]: own } }, expected, () => {});
  } catch (error) {
    if (error instanceof RecordChanged) return refusedOnly([{ tool: name, why: 'record-changed-meanwhile', said: error.message }], added);
    throw error;
  }
  return { adopted: { tool: name, at: line.at, commit: line.copied_at_commit, files: Object.keys(line.files).length, files_blake3: line.copied_at_files_blake3 },
    refused: [], add: added };
}

async function main(): Promise<void> {
  const [granted] = process.argv.slice(2);
  if (!granted) throw new Error('Usage: node do-work/adopt.ts GRANTED-FOLDER < input.json');
  const input = JSON.parse(readFileSync(0, 'utf8')) as AdoptInput;
  // A local registry or clone is read only from inside the granted folder, as the project is (add.ts main does the same).
  let from = input.from;
  if (typeof from === 'string' && !isReachableAddress(from)) {
    const at = resolve(realpathSync(granted), from);
    from = existsSync(at) ? projectInGrant(granted, at) : at;
  }
  const clones = Array.isArray(input.clones) ? input.clones.map(clone => projectInGrant(granted, clone)) : input.clones;
  const output = await adopt({ ...input, from, ...(clones === undefined ? {} : { clones }), project: projectInGrant(granted, input.project ?? '.') });
  process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exitCode = output.refused.length ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { process.stdout.write(`${JSON.stringify({ error: String(error?.message ?? error) })}\n`); process.exitCode = 2; });
}
