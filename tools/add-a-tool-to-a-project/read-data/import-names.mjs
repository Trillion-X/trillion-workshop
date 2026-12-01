// tools/add-a-tool-to-a-project/read-data/import-names.mjs
//
// PURPOSE
//   The one rule for the names a project's copies are reached by. A copy's name is where it sits in the project, never where
//   it came from: the project's tools folder (the folder its record where-each-tool-comes-from.json is in, importRootOf) +
//   its record line + the path inside it, e.g. kept/ui/show/button/Button.tsx in a project whose record is in kept/.
//   So a source move (a pointer that now names another repository holding the same files) changes no name and no file.
//   read-data/project-files.ts projectModule writes copies' requests of each other by these names, and renameRequests
//   writes a project's own code by them. importMapOf turns the record's lines into the entries that send each name to the
//   copy's `at`; settingsWithImportMap writes those entries into the project's TypeScript settings (tsconfig.json paths),
//   so no one pastes them, and the Node resolve hook applies the same map (read-data/resolve-hook.mjs). It imports no file
//   and is plain JavaScript (.mjs, an ES module wherever it is placed), so the hook is a copy of three files that Node loads
//   before any hook can type them.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Every line with an `at` has one name, its tools folder + its line name, mapped to that `at` relative to the project's
//      top; nothing else is in the map. The name does not depend on the line's source.
//   2. The entries are in byte order of the line names, so the same record gives the same text.
//   3. The settings keep every paths entry that points anywhere but a recorded copy; every entry that points at a recorded
//      copy (`./<at>` or `./<at>/*`), under whatever name, is replaced by the map. No old name stays as an alias.
//   4. A record at the project's top has an empty tools folder: its copies are named by their line names alone.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

/** The import root of a project's copies: the folder its record is in (relative to the project's top) and a slash; empty for a
 *  record at the top. */
/** @param {string} recordAt @returns {string} */
export const importRootOf = recordAt => (recordAt ? `${recordAt}/` : '');

/** Where a line's copy is, as a paths target: its folder itself, or every path inside it. */
const targetsOf = at => [`./${at || '.'}`, `./${at ? `${at}/` : ''}*`];

/** The paths entries that send each import name to its copy: the copy's folder itself (a request of its index) and every
 *  path inside it, each relative to the project's top. */
/** @param {{ tools: Record<string, { at: string }> }} record @param {string} recordAt @returns {Record<string, string[]>} */
export function importMapOf(record, recordAt) {
  const root = importRootOf(recordAt);
  return Object.fromEntries(Object.entries(record.tools).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([name, line]) => {
      if (typeof line?.at !== 'string') return [];
      const [folder, inside] = targetsOf(line.at);
      return [[`${root}${name}`, [folder]], [`${root}${name}/*`, [inside]]];
    }));
}

/** The paths entries of `paths` that point at a recorded copy: [name, target] for each, whatever the name. */
const copyEntries = (paths, record) => {
  const places = new Set(Object.values(record.tools).flatMap(line => (typeof line?.at === 'string' ? targetsOf(line.at) : [])));
  return Object.entries(paths ?? {}).filter(([, targets]) => Array.isArray(targets) && targets.length === 1 && places.has(targets[0]));
};

/** The project's TypeScript settings text with the record's import map as its copies' paths entries (invariant 3), written as
 *  JSON with two spaces; null when the text is not plain JSON with an object at its top. */
/** @param {string} text @param {{ tools: Record<string, { at: string }> }} record @param {string} recordAt @returns {string | null} */
export function settingsWithImportMap(text, record, recordAt) {
  let settings;
  try { settings = JSON.parse(text); } catch { return null; }
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) return null;
  const options = settings.compilerOptions ?? {};
  const ours = new Set(copyEntries(options.paths, record).map(([name]) => name));
  const kept = Object.entries(options.paths ?? {}).filter(([name]) => !ours.has(name));
  settings.compilerOptions = { ...options, paths: Object.fromEntries([...kept, ...Object.entries(importMapOf(record, recordAt))]) };
  return `${JSON.stringify(settings, null, 2)}\n`;
}

/** The name changes the settings' paths imply once the record's map is written: [old name, new name] for every entry that
 *  points at a recorded copy under another name than the map gives it (a folder entry to a folder entry, `/*` to `/*`). */
/** @param {string} text @param {{ tools: Record<string, { at: string }> }} record @param {string} recordAt @returns {Array<[string, string]>} */
export function renamesOf(text, record, recordAt) {
  let settings;
  try { settings = JSON.parse(text); } catch { return []; }
  const byTarget = new Map(Object.entries(importMapOf(record, recordAt)).map(([name, [target]]) => [target, name]));
  return copyEntries(settings?.compilerOptions?.paths, record).flatMap(([name, [target]]) => {
    const next = byTarget.get(target);
    return next && next !== name ? [[name, next]] : [];
  });
}
