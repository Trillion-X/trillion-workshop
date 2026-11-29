// tools/add-a-tool-to-a-project/read-data/import-names.mjs
//
// PURPOSE
//   The one rule for the names a project's copies reach each other by. A copy's file names another copy as its source's
//   import root (importRootOf) + its record line + the path inside it (written by read-data/project-files.ts projectModule), and importMapOf turns the
//   record's lines into the entries that send each name to the copy's `at`: the TypeScript paths a project's settings take
//   (the add tool's import_map answer), and the map the Node resolve hook applies (read-data/resolve-hook.mjs). It imports
//   no file and is plain JavaScript (.mjs, an ES module wherever it is placed), so the hook is a copy of three files that
//   Node loads before any hook can type them.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Every name of a line that has a `source` maps to that line's `at`, relative to the project's top; nothing else is in the
//      map. A line with no source address (made here, or from a folder with no reachable origin) has no import name.
//   3. The name of a copy comes from where it came from (its source repository's name and its tools folder), never a fixed one:
//      trillion-workshop/tools/<folder> for a Workshop tool, trillion-rust/tools/<folder> for one of trillion-rust.
//   2. The entries are in byte order of the line names, so the same record gives the same text.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
/** Refused because a source's address names no repository, so its tools have no import name. */
export class NoImportName extends Error {}

/** The name a source repository's tools are imported by: the last word of its address without `.git`
 *  (https://github.com/team/trillion-workshop.git -> trillion-workshop, git@example.invalid:team/trillion-rust.git -> trillion-rust). */
/** @param {string} repo @returns {string} */
export function sourceNameOf(repo) {
  const path = /^[a-z][a-z+.-]*:\/\//i.test(repo) ? new URL(repo).pathname : repo.slice(repo.indexOf(':') + 1);
  const name = path.replace(/\/+$/, '').replace(/\.git$/, '').split('/').pop() ?? '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new NoImportName(`The source address ${JSON.stringify(repo)} names no repository, so its tools have no import name.`);
  return name;
}

/** The import name every copy of one source is reached by is this root + its record line + the path inside it: the source's
 *  name and its tools folder (the folder above the tool's own). */
/** @param {{ repo: string, path: string }} source @returns {string} */
export const importRootOf = source => `${sourceNameOf(source.repo)}/${source.path.split('/').slice(0, -1).join('/')}/`;

/** The paths entries that send each import name to its copy: the copy's folder itself (a request of its index) and every
 *  path inside it, each relative to the project's top. */
/** @param {{ tools: Record<string, { at: string, source?: { repo: string, path: string } }> }} record @returns {Record<string, string[]>} */
export function importMapOf(record) {
  return Object.fromEntries(Object.entries(record.tools).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([name, line]) => line.source === undefined ? [] : [[`${importRootOf(line.source)}${name}`, [`./${line.at || '.'}`]],
      [`${importRootOf(line.source)}${name}/*`, [`./${line.at ? `${line.at}/` : ''}*`]]]));
}
