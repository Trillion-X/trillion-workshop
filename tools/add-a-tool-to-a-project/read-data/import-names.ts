// tools/add-a-tool-to-a-project/read-data/import-names.ts
//
// PURPOSE
//   The one rule for the names a project's copies reach each other by. A copy's file names another copy as IMPORT_ROOT +
//   its record line + the path inside it (written by read-data/project-files.ts projectModule), and importMapOf turns the
//   record's lines into the entries that send each name to the copy's `at`: the TypeScript paths a project's settings take
//   (the add tool's import_map answer), and the map the Node resolve hook applies (read-data/resolve-hook.mjs). It imports
//   no file, so the hook is a copy of three files.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Every name of a line maps to that line's `at`, relative to the project's top; nothing else is in the map.
//   2. The entries are in byte order of the line names, so the same record gives the same text.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import type { RecordFile } from './record.ts';

/** The import name every copy is reached by: IMPORT_ROOT + its record line + the path inside it. */
export const IMPORT_ROOT = 'trillion-workshop/tools/';

/** The paths entries that send each import name to its copy: the copy's folder itself (a request of its index) and every
 *  path inside it, each relative to the project's top. */
export function importMapOf(record: Pick<RecordFile, 'tools'>): Record<string, string[]> {
  return Object.fromEntries(Object.entries(record.tools).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([name, line]) => [[`${IMPORT_ROOT}${name}`, [`./${line.at || '.'}`]], [`${IMPORT_ROOT}${name}/*`, [`./${line.at ? `${line.at}/` : ''}*`]]]));
}
