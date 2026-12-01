// tools/check-stored-workflow-rows/do-work/check-answer-paths.mjs
//
// Purpose
//   The third judge of tool:check-stored-workflow-rows: does every step that reads another step's answer read a path that
//   answer has? A binding {from: "steps", key: K, path: "output.<path>"} reads the answer of step K. When step K asks a tool
//   (`kind: "ask"`, `config.name` a tool id) whose card declares `output_schema`, the path must be one that schema holds. The
//   engine checks this only when a run reaches the step (Workshop 54258b281: "binding-missing: steps.K found nothing at
//   output.<path>"), so a definition that compiles can fail on every run.
//
//   Why (Nov 30 2026): trillion-rust 890cb9598 (Nov 25 2026, 10:43 AM CST) made a step's answer the tool's result_selector
//   pick, so the old {result} wrapper went away. Elestio's tool:run-a-workflow a-thing-showed-up/rows-elestio kept the
//   definition of workflow:route-each-row-change-from-rows in its switch input. Its start-each step read
//   steps.choose.output.result.chosen, and tool:choose-the-workflows-that-fire's card says `chosen` is at the top. The wake
//   failed about 2.6 times a minute (495 let-go notes in 3.2 h), and nothing judged it. On the same day 82 such reads
//   stood in 37 stored row and switch copies, 54 of them still reading `output.result.*`.
//
//   The cards are read from the same Workshop commit each component is read from (`git ls-tree` + one `git cat-file
//   --batch`, git objects only, no checkout). So a candidate commit is judged by its own cards, and the published answer
//   shapes are the only judge: nothing here decides what a tool answers.
//
// What is judged, and what is left alone
//   - A path is walked through the schema's `properties` (an object) and `items` (an array, for a number segment). It fails
//     at the first segment an object schema neither lists in `properties` nor admits through `additionalProperties`.
//   - Left alone, never failed: a binding with `omit_if_missing: true` (its absence is expected), a step whose asked name is
//     not a text (chosen at run time), a tool with no card or no output_schema at this commit, and a schema that branches
//     (oneOf, anyOf, allOf, $ref) or names no properties at the point reached.
//   - Steps are looked up in the whole definition and its uses at any depth, as a used workflow reads its caller's steps.
//
// Non-Negotiable Invariants
//   1. Reads only: git objects of the named commit; no database, no engine call.
//   2. A failure names the workflow, the step that reads, the step and tool it reads, the path, and the first segment the
//      tool's card does not hold.
//
// AI Assistant Directive: the documentation here is part of the design; keep it as detailed as the code.
import { execFileSync } from 'node:child_process';

export const PATHS_LABEL = 'the step answer paths';
const CARD = /^tools\/[^/]+\/what-this-tool-does-and-how-to-run-it\.json$/;

/** Every tool id the cards at `commit` declare, with its output_schema: Map(tool -> schema). */
export function answerShapes({ repo, commit }) {
  const names = execFileSync('git', ['-C', repo, 'ls-tree', '-r', '--name-only', commit, '--', 'tools'], { maxBuffer: 64 << 20 })
    .toString().split('\n').filter(name => CARD.test(name));
  const shapes = new Map();
  if (!names.length) return shapes;
  const out = execFileSync('git', ['-C', repo, 'cat-file', '--batch'], { input: names.map(name => `${commit}:${name}\n`).join(''), maxBuffer: 512 << 20 });
  let at = 0;
  while (at < out.length) {
    const end = out.indexOf(10, at);
    const [, type, size] = out.subarray(at, end).toString().split(' ');
    at = end + 1;
    if (type !== 'blob') continue;
    const body = out.subarray(at, at + Number(size)).toString('utf8');
    at += Number(size) + 1;
    let card;
    try { card = JSON.parse(body); } catch { continue; }
    collect(card, shapes);
  }
  return shapes;
}

function collect(node, shapes) {
  if (Array.isArray(node)) { node.forEach(item => collect(item, shapes)); return; }
  if (!node || typeof node !== 'object') return;
  if (typeof node.id === 'string' && node.id.startsWith('tool:') && node.output_schema && typeof node.output_schema === 'object') {
    if (!shapes.has(node.id)) shapes.set(node.id, node.output_schema);
  }
  for (const value of Object.values(node)) collect(value, shapes);
}

/** The first segment of `segments` the schema does not hold, or null when it holds them or cannot say. */
export function missingSegment(schema, segments) {
  let at = schema;
  for (const segment of segments) {
    if (!at || typeof at !== 'object') return null;
    if (['oneOf', 'anyOf', 'allOf', '$ref'].some(key => key in at)) return null;
    const types = [].concat(at.type ?? []);
    if (/^\d+$/.test(segment) && types.includes('array')) { at = at.items; continue; }
    const properties = at.properties;
    if (!properties || typeof properties !== 'object' || !Object.keys(properties).length) return null;
    if (Object.hasOwn(properties, segment)) { at = properties[segment]; continue; }
    if (at.additionalProperties === true || (at.additionalProperties && typeof at.additionalProperties === 'object')) return null;
    return segment;
  }
  return null;
}

/** The definition and every workflow in its uses, at any depth. */
function everyWorkflow(definition, into = []) {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) return into;
  into.push(definition);
  for (const used of Array.isArray(definition.uses) ? definition.uses : []) everyWorkflow(used, into);
  return into;
}

function stepBindings(node, into) {
  if (Array.isArray(node)) { node.forEach(item => stepBindings(item, into)); return into; }
  if (!node || typeof node !== 'object') return into;
  if (node.$kind === 'binding' && node.select?.from === 'steps' && !node.omit_if_missing) into.push(node.select);
  for (const value of Object.values(node)) stepBindings(value, into);
  return into;
}

/** Each read of a step answer in `definition` that its tool's card does not hold: [{workflow, said}] (empty when none). */
export function pathRefusals({ recipe, definition, shapes }) {
  const workflows = everyWorkflow(definition);
  const asked = new Map();
  for (const workflow of workflows) {
    for (const step of Array.isArray(workflow.steps) ? workflow.steps : []) {
      const name = step?.config?.name;
      if (step?.kind === 'ask' && typeof name === 'string' && !asked.has(step.id)) asked.set(step.id, name);
    }
  }
  const refusals = [];
  const seen = new Set();
  for (const workflow of workflows) {
    const name = typeof workflow.id === 'string' && workflow.id ? workflow.id : recipe;
    for (const step of Array.isArray(workflow.steps) ? workflow.steps : []) {
      for (const { key, path } of stepBindings(step, [])) {
        if (typeof path !== 'string' || !path.startsWith('output.')) continue;
        const tool = asked.get(key);
        const schema = tool && shapes.get(tool);
        if (!schema) continue;
        const missing = missingSegment(schema, path.split('.').slice(1));
        if (missing === null) continue;
        const said = `step '${step.id}' reads steps.${key}.${path}, and ${tool}'s card has no '${missing}' there (its output_schema)`;
        if (seen.has(`${name}\0${said}`)) continue;
        seen.add(`${name}\0${said}`);
        refusals.push({ workflow: name, said });
      }
    }
  }
  return refusals;
}
