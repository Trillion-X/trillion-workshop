// tools/check-stored-workflow-rows/do-work/check-step-order.mjs
//
// Purpose
//   The fourth judge of tool:check-stored-workflow-rows: does every step that reads another step's answer come after it? A
//   binding {from: "steps", key: K} reads the answer of step K. When no chain of edges leads from K to the reading step, nothing
//   orders them: the reader may start before K has answered and fail with binding-missing, or read an older answer.
//
//   Why (Dec 3 2026): rotation run 1796343589 broke twice on this. review-questions read describe-library#answer, which answered
//   at 6:55 PM CST, after review-questions had already failed at 6:43 PM; pikzels-budget and titles-and-hooks had the same
//   shape. The compile accepts such a definition; the engine only finds out when a run reaches the step. Found over all 3,744
//   stored rows that day: 2 recipes (the one-piece workflow's 28 reads of rules#read, research#read, research#none; the
//   put-words workflow's 2).
//   The check is the program the long-form editor kept as parallel-packaging/unordered_reads.py, made one rule here.
//
// What is judged, and what is left alone
//   - Within each workflow (the definition and every workflow in its uses, at any depth), a step reads K when a binding in it
//     selects {from: "steps", key: K}. K is the part before any "/" (a step's own sub-step). K must be a step of that workflow,
//     not the reader itself, and one of the reader's ancestors by edges (any kind). Otherwise the read is unordered.
//   - Left alone, never failed: a binding with omit_if_missing: true (its absence is expected), and a key naming no step of the
//     workflow (a name the engine resolves at run time, or a caller's step).
//
// Non-Negotiable Invariants
//   1. Reads only: the definition given. No database, no engine call.
//   2. A failure names the workflow, the reading step and the step it reads without being after it.
//
// AI Assistant Directive: the documentation here is part of the design; keep it as detailed as the code.
export const ORDER_LABEL = 'the step order';

function everyWorkflow(definition, into = []) {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) return into;
  into.push(definition);
  for (const used of Array.isArray(definition.uses) ? definition.uses : []) everyWorkflow(used, into);
  return into;
}

function readsOf(node, into) {
  if (Array.isArray(node)) { node.forEach(item => readsOf(item, into)); return into; }
  if (!node || typeof node !== 'object') return into;
  const select = node.select;
  if (node.$kind === 'binding' && !node.omit_if_missing && select?.from === 'steps' && typeof select.key === 'string') into.add(select.key);
  for (const value of Object.values(node)) readsOf(value, into);
  return into;
}

/** Each read of a step answer from a step that is not before the reader: [{workflow, said}] (empty when none). */
export function orderRefusals({ recipe, definition }) {
  const refusals = [];
  for (const workflow of everyWorkflow(definition)) {
    const steps = Array.isArray(workflow.steps) ? workflow.steps.filter(step => step && typeof step.id === 'string') : [];
    const ids = new Set(steps.map(step => step.id));
    const parents = new Map();
    for (const edge of Array.isArray(workflow.edges) ? workflow.edges : []) {
      if (!parents.has(edge?.to)) parents.set(edge?.to, new Set());
      parents.get(edge?.to).add(edge?.from);
    }
    const ancestors = step => {
      const seen = new Set();
      const stack = [step];
      while (stack.length) for (const parent of parents.get(stack.pop()) ?? []) if (!seen.has(parent)) { seen.add(parent); stack.push(parent); }
      return seen;
    };
    const name = typeof workflow.id === 'string' && workflow.id ? workflow.id : recipe;
    for (const step of steps) {
      const before = ancestors(step.id);
      for (const key of [...readsOf(step, new Set())].sort()) {
        const base = key.split('/')[0];
        if (ids.has(base) && base !== step.id && !before.has(base)) {
          refusals.push({ workflow: name, said: `step '${step.id}' reads steps.${key}, and no chain of edges puts '${base}' before it: they may run in either order` });
        }
      }
    }
  }
  return refusals;
}
