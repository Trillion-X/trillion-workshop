// src/workspace/file-fields.mjs
//
// PURPOSE
//   A file's fields for the shared record views, from their one declaration (file-fields.json), for every screen that
//   lists files (Files, Media). A screen names the fields it shows, in order, whether each starts hidden there, and the
//   reader for its own rows (read, render, values, factValue, sortValue, pictureUrl); how each field looks, filters,
//   sorts and groups is the declaration's, the same on every screen.
//
//   Why (Dec 16 2026, 1:37 AM CST, Brian): Files and Media each kept a hand-written list of the same file fields.
//
// NON-NEGOTIABLE INVARIANTS
//   1. A field's label, icon, kind and rule behaviour come only from file-fields.json; a screen's reader never
//      changes them (a reader key that names one of them is refused).
//   2. A field a screen names that is not declared is refused with its name, never drawn as a blank column.
//   3. Pure: no page, no requests.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import declared from './file-fields.json' with { type: 'json' };

export const FILE_FIELDS = declared.fields;

const LOOK = new Set(['label', 'icon', 'kind', 'ruleKind', 'filterable', 'groupable', 'sortable']);

/**
 * @param {(string | { id: string, hidden?: boolean, width?: number })[]} picks the fields a screen shows, in order
 * @param {Record<string, Record<string, unknown>>} readers each field's reader for the screen's rows
 */
export function fileFields(picks, readers = {}) {
  return picks.map(pick => {
    const { id, hidden, width } = typeof pick === 'string' ? { id: pick } : pick;
    const field = FILE_FIELDS[id];
    if (!field) throw new Error(`No file field "${id}" is declared in file-fields.json.`);
    const reader = readers[id] ?? {};
    const changed = Object.keys(reader).filter(key => LOOK.has(key));
    if (changed.length) throw new Error(`The reader for "${id}" may not change its ${changed.join(', ')}; file-fields.json declares them.`);
    return { id, ...field, ...(width ? { width } : {}), ...(hidden ? { hiddenByDefault: true } : {}), ...reader };
  });
}
