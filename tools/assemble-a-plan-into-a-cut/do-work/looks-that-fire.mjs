/**
 * file: tools/assemble-a-plan-into-a-cut/do-work/looks-that-fire.mjs
 *
 * Which of an owner's grade rules fires for each recording: each rule's `fires_when.condition` ({tree, fields}, the rule
 * tree every workflow's fires_when uses) is asked of each recording's facts by the formula engine (its Rust module, called
 * directly), and a recording takes the look of the first rule, in the order given, that holds for it. A rule with no
 * condition, or whose condition reads a field the recording does not carry, does not fire (three-state logic: unknown is
 * not true), and the answer says which fields were missing so the owner can see why.
 *
 * stdin  {rules: [{id, look, fires_when: {condition: {tree, fields}}}], records: [{key, facts}]}
 * stdout {fires: {key: {rule, look}}, unread: [{rule, key, missing: [field id]}]}
 */
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { initSync, filterRecords } from '../../formula-engine/built-stored-bytes/formula-engine/formula_engine.js';

initSync({ module: readFileSync(new URL('../../formula-engine/built-stored-bytes/formula-engine/formula_engine_bg.wasm', import.meta.url)) });

const valueAt = (facts, path) => path.reduce((at, step) => (at && typeof at === 'object' ? at[step] : undefined), facts);

export function looksThatFire({ rules = [], records = [] } = {}) {
  const fires = {};
  const unread = [];
  for (const rule of rules) {
    const condition = rule?.fires_when?.condition;
    if (!condition?.tree || !Array.isArray(condition.fields) || !rule.look) continue;
    const open = records.filter(r => !(r.key in fires));
    if (!open.length) break;
    const { matches } = filterRecords({ records: open.map(r => r.facts ?? {}), fields: condition.fields, tree: condition.tree });
    const held = new Set(matches);
    open.forEach((record, at) => {
      if (held.has(at)) { fires[record.key] = { rule: rule.id, look: rule.look }; return; }
      const missing = condition.fields.filter(f => valueAt(record.facts ?? {}, f.path ?? [f.id]) == null).map(f => f.id);
      if (missing.length) unread.push({ rule: rule.id, key: record.key, missing });
    });
  }
  return { fires, unread };
}

if (import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const text = readFileSync(0, 'utf8');
  process.stdout.write(JSON.stringify(looksThatFire(text.trim() ? JSON.parse(text) : {})) + '\n');
}
