// tools/check-stored-workflow-rows/do-work/check-with-the-engine.mjs
//
// Purpose
//   Judge stored workflow rows with the workflow engine's own code: the workflow component (trillion-rust
//   tools/workflows/crates/workflow-component, which runs workflow-engine and workflow-core) as a Workshop commit publishes
//   it, at tools/build-engine-modules-for-web-hosts/built-stored-bytes/workflow-component/workflow_component.wasm. That file
//   is what an engine runs as tool:run-a-workflow, so "the validator at commit C" is exactly those bytes at C: nothing here
//   decides whether a definition is valid.
//
//   Why: Workshop 50e2ca14dc (11:11 AM CST Nov 21 2026) added the workflow-core rule "Two edges join step X to step Y", and
//   the stored row workflow:send-the-link-to-each-keyword-commenter, whose uses[0] joined send -> mark twice, failed at run
//   time for 8 days with no one told. The reverse came on Nov 29 2026: a row used a binding the running Mac engine did not
//   know yet (the "vars" refusal). Each row is judged under every engine it can meet, before and after a change.
//
// How one row is judged
//   1. The row's definition is started as a run is handed one (input {definition}), named as the component names a row it
//      reads (workflow-component main.rs `named`: a row keeps its id in the recipe column, so a definition with no id or no
//      name takes the recipe's). The component then walks it the way it walks every run: every workflow in its uses at any
//      depth (workflow_engine::uses::with_uses, which refuses one id given twice), every definition decoded, the first one
//      compiled. A definition that is not an object reaches the component as it is, and is answered in its words. This is
//      the one input every published component takes (one before Nov 21 2026 has no reader road), so any commit is judged.
//   2. Each workflow in the row's uses, at any depth, is then started once on its own (input {definition}), because the
//      engine compiles a used workflow only when a step reaches it (automation.rs cached_compiled_definition): this is the
//      compile a run would meet there, before any step of it runs.
//   3. A start the component refuses (exit 1 and no `result`) is a refusal: its `error` is the engine's words. A start that
//      walked (exit 0), or whose walk failed at a step (exit 1 with `result`: a run-time answer, not the definition), passes.
//      Anything else (no JSON, a crash, a time-out) is not a judgement: it is raised, so no caller reads it as a pass.
//   4. A workflow kept switched off (`is_active: false`, 11 of 2,137 stored definitions on Nov 29 2026) is refused at its
//      start before it compiles (DefinitionNotActive), so it is judged as it would be switched on: the copy started says
//      `is_active: true`, and the answer says `switched_off`. A rule that would refuse it the day it is switched on is found now.
//
// Non-Negotiable Invariants
//   1. One validator: the component's bytes at a named commit. No rule of the engine is written here.
//   2. The bytes are read from git objects of the named repository (`git show COMMIT:PATH`); no checkout or export is made.
//   3. A judgement is kept by the BLAKE3 of the component's bytes, the BLAKE3 of this file and the row's md5 (the
//      database's own fingerprint of the definition's text, read with the row), so a row is judged once per component and
//      a later run reads it back.
//   4. Nothing is written but the keep folder; the component runs with no network, no file and no secret (wasmtime gives it
//      none), and its wake effects are never run: they are read and dropped.
//
// AI Assistant Directive: the documentation here is part of the design; keep it as detailed as the code.
import { spawn, execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';

export const COMPONENT_PATH = 'tools/build-engine-modules-for-web-hosts/built-stored-bytes/workflow-component/workflow_component.wasm';
const START_SECONDS = 60;

/** A program's absolute path, found once on PATH: a bare name handed to spawn is looked up in every PATH folder on every
 *  start, and on this Mac (Nov 29 2026, load 80, 40 PATH folders) that made one component start 240 ms instead of 40 ms. */
export function programPath(name) {
  if (String(name).includes('/')) return name;
  for (const folder of String(process.env.PATH ?? '').split(':').filter(Boolean)) {
    const path = join(folder, name);
    try { accessSync(path, constants.X_OK); return path; } catch { /* not in this folder */ }
  }
  throw new Error(`${name} is not on PATH`);
}

/** The component's bytes at `commit` of `repo` (a git object read, never a checkout). */
export function componentBytes({ repo, commit }) {
  if (!/^[0-9a-f]{40}$/.test(String(commit))) throw new Error(`a component is read at a full commit id, not ${JSON.stringify(commit)}`);
  return execFileSync('git', ['-C', repo, 'show', `${commit}:${COMPONENT_PATH}`], { maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** The component made ready to start fast: compiled once per BLAKE3 of its bytes into the keep folder (`wasmtime compile`). */
export function readyComponent({ bytes, keep, wasmtime }) {
  const identity = makeHashCodeHexFromBytes(bytes);
  const folder = join(keep, 'components');
  mkdirSync(folder, { recursive: true });
  const compiled = join(folder, `${identity}.cwasm`);
  if (!existsSync(compiled)) {
    const source = join(folder, `${identity}.wasm`);
    writeFileSync(source, bytes);
    execFileSync(wasmtime[0], [...wasmtime.slice(1), 'compile', '-o', `${compiled}.part`, source], { stdio: ['ignore', 'pipe', 'pipe'] });
    renameSync(`${compiled}.part`, compiled);
  }
  return { identity, compiled };
}

/** The workflows in a definition's uses at any depth, in the order they are written (the ones the engine compiles when a
 *  step reaches them). Only objects are walked; what the engine makes of anything else it says at the row's own start. */
export function usedWorkflows(definition) {
  const found = [];
  const todo = Array.isArray(definition?.uses) ? [...definition.uses].reverse() : [];
  while (todo.length) {
    const used = todo.pop();
    if (!used || typeof used !== 'object' || Array.isArray(used)) continue;
    found.push(used);
    if (Array.isArray(used.uses)) for (const inner of [...used.uses].reverse()) todo.push(inner);
  }
  return found;
}

/** The starts one row is judged by: its row road first, then each used workflow on its own. `definition` is the row's
 *  value as read: an object, or the text the database held when it is not JSON (the engine then says it read none). */
export function startsOf({ recipe, definition }) {
  const row = { place: recipe, input: { definition: switchedOn(named(definition, recipe)) } };
  const used = usedWorkflows(definition).map((workflow, index) => ({
    place: typeof workflow.id === 'string' && workflow.id ? workflow.id : `${recipe} uses[${index}]`,
    input: { definition: switchedOn(workflow) },
  }));
  return [row, ...used];
}

/** A row's definition with the row's own id and name when it holds none (workflow-component main.rs `named`). */
const named = (definition, recipe) => {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) return definition;
  const id = typeof definition.id === 'string' && definition.id ? definition.id : recipe;
  return { ...definition, id, name: typeof definition.name === 'string' ? definition.name : recipe };
};

/** Whether a workflow is kept switched off (`is_active: false`). */
export const isSwitchedOff = workflow => Boolean(workflow) && typeof workflow === 'object' && workflow.is_active === false;

/** The workflow as it would be switched on: the same value, `is_active: true` when it was kept false. */
const switchedOn = workflow => (isSwitchedOff(workflow) ? { ...workflow, is_active: true } : workflow);

/** One start of the component: resolves {refused: words} or {passed: true}, and rejects when the component gave no judgement. */
export function startOnce({ compiled, wasmtime, input, seconds = START_SECONDS }) {
  return new Promise((resolve, reject) => {
    const child = spawn(wasmtime[0], [...wasmtime.slice(1), 'run', '--allow-precompiled', compiled], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`the component did not answer in ${seconds} s`)); }, seconds * 1000);
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(new Error(`the component could not start: ${error.message}`)); });
    child.on('close', code => {
      clearTimeout(timer);
      const text = Buffer.concat(out).toString('utf8').trim();
      let answer;
      try { answer = JSON.parse(text.slice(text.lastIndexOf('\n') + 1)); } catch {
        reject(new Error(`the component answered no JSON (exit ${code}): ${(err || text).slice(0, 400)}`));
        return;
      }
      if (code === 0 || (code === 1 && answer && 'result' in answer)) resolve({ passed: true });
      else if (code === 1 && answer && typeof answer.error === 'string') resolve({ refused: answer.error });
      else reject(new Error(`the component ended ${code} with no judgement: ${text.slice(0, 400)}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ input }));
  });
}

/** The BLAKE3 of this file: a judgement is kept under it too, so a change to how rows are started never reads back a
 *  judgement made the old way. */
const JUDGE = makeHashCodeHexFromBytes(readFileSync(fileURLToPath(import.meta.url)));

/** A row's judgement under one component: {pass, refusals: [{workflow, said}], switched_off?}, kept by (component, this
 *  file, md5). */
export async function judgeRow({ component, wasmtime, keep, recipe, md5, definition }) {
  const folder = join(keep, 'judged', component.identity, JUDGE);
  const kept = join(folder, `${md5}.json`);
  if (md5 && existsSync(kept)) return JSON.parse(readFileSync(kept, 'utf8'));
  const refusals = [];
  for (const start of startsOf({ recipe, definition })) {
    const answer = await startOnce({ compiled: component.compiled, wasmtime, input: start.input });
    if (answer.refused && !refusals.some(seen => seen.said === answer.refused)) refusals.push({ workflow: start.place, said: answer.refused });
  }
  const judged = { pass: refusals.length === 0, refusals, ...([definition, ...usedWorkflows(definition)].some(isSwitchedOff) ? { switched_off: true } : {}) };
  if (md5) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(`${kept}.part`, JSON.stringify(judged));
    renameSync(`${kept}.part`, kept);
  }
  return judged;
}

/** Runs `work` over `items` with at most `width` at once, in order of the answers' places. */
export async function eachAtMost(items, width, work) {
  const answers = new Array(items.length);
  let next = 0;
  const lane = async () => { while (next < items.length) { const at = next++; answers[at] = await work(items[at], at); } };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(width, items.length)) }, lane));
  return answers;
}
