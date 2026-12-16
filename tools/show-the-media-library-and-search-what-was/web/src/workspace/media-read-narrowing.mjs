// src/workspace/media-read-narrowing.mjs
//
// PURPOSE
//   Which media files the library reads from the person's database, from the rules the person set on the list. The
//   formula engine (formula-engine/show/record-filter) decides every rule on the rows a page holds; this says, for the
//   one field the page read can answer itself (a file's stored type, `media_type`), which files to read at all, so a
//   rule like "Type is any of MOV" is answered over every media file with its count, not over the 60 rows in hand.
//
//   Why (Dec 16 2026, 1:37 AM CST, Brian): the Media list's filters answered only over the loaded page. The formula
//   engine filters only rows handed to it (tool:filter-rows-by-rules; trillion-x formula-engine src/requests.rs
//   filter_records), and no function turns a rule tree into SQL; this is that translation for the rules whose meaning
//   is certain, and nothing else.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Only a rule that every shown row must pass narrows the read: a rule in the top group when that group is
//      all-of and not negated. A rule inside an any-of group or a negated group never narrows (it may let other files in).
//   2. Only `is_any_of` and `is_none_of` on the type field narrow; every other operator and field is left to the formula
//      engine on the rows read. Several rules on the field combine as all of them: any-of lists intersect, none-of
//      lists join.
//   3. The answer is canonical (sorted, no repeats), so the same rules always give the same read and the same key.
//   4. Pure: no page, no requests.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

const unique = values => [...new Set(values.map(String))].sort();

/**
 * @param {{ kind?: string, combinator?: string, negate?: boolean, rules?: object[] } | null | undefined} rules
 * @param {string} fieldId
 * @returns {{ only: string[] | null, never: string[] }}
 */
export function narrowingOf(rules, fieldId) {
  let only = null;
  let never = [];
  if (!rules || rules.kind !== 'group' || rules.negate || (rules.combinator ?? 'and') !== 'and') return { only, never };
  for (const rule of rules.rules ?? []) {
    if (rule?.kind !== 'rule' || rule.field !== fieldId || rule.negate) continue;
    const values = Array.isArray(rule.params?.values) ? rule.params.values : [];
    if (rule.operator === 'is_any_of' && values.length) only = only === null ? unique(values) : only.filter(value => values.map(String).includes(value));
    if (rule.operator === 'is_none_of') never = unique([...never, ...values]);
  }
  return { only, never };
}

/** One key for a narrowing, so a read is asked again only when what it reads changed. */
export const narrowingKey = narrowing => JSON.stringify([narrowing.only, narrowing.never]);

/** How a stored type is named for people: its file endings (MOV, MP4), else the type itself. */
export function typeLabel(mediaType, contentTypesByExtension) {
  const endings = Object.entries(contentTypesByExtension).filter(([, type]) => type === mediaType).map(([ending]) => ending.toUpperCase()).sort();
  return endings.length ? endings.join(', ') : mediaType;
}
