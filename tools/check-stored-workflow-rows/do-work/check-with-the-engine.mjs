// tools/check-stored-workflow-rows/do-work/check-with-the-engine.mjs
//
// Purpose
//   Judge stored workflow rows with the workflow engine's own code: `wf check`, the native program built from trillion-rust
//   tools/workflow-host (its `check` road calls workflow_component::checked(), the same walk tool:run-a-workflow makes as
//   `wf woken`). "The validator at commit C" is exactly the wf built from trillion-rust commit C: nothing here decides
//   whether a definition is valid.
//
//   Why: Workshop 50e2ca14dc (11:11 AM CST Nov 21 2026) added the workflow-core rule "Two edges join step X to step Y", and
//   the stored row workflow:send-the-link-to-each-keyword-commenter, whose uses[0] joined send -> mark twice, failed at run
//   time for 8 days with no one told. The reverse came on Nov 29 2026: a row used a binding the running Mac engine did not
//   know yet (the "vars" refusal). Each row is judged under every engine it can meet, before and after a change.
//
// Which wf
//   A wf is named by an absolute path (a computer's placed wf), or by {repo, commit | ref} of a trillion-rust repository: it
//   is then built once per commit into keep/wf/COMMIT/ by that commit's own tools/workflow-host/build-wf.sh (WF_HOME,
//   WF_CONTENT_CRYPTO_CHECKOUT, WF_REVISION and CARGO_TARGET_DIR set; `cargo build --locked --release` from a
//   git archive of the commit) and never built again while keep/wf/COMMIT/target/release/wf is present. The identity of a wf is the
//   BLAKE3 of its bytes, so two names for one program judge once.
//
// How one row is judged
//   1. The row's definition is started as a run is handed one (input {definition}), named as the engine names a row it
//      reads (a row keeps its id in the recipe column, so a definition with no id or no name takes the recipe's). `wf check`
//      then walks it the way it walks every run: every workflow in its uses at any depth (a used workflow given twice is
//      refused), every definition decoded, the first one compiled, with a door that answers no step. A definition that is
//      not an object reaches the engine as it is, and is answered in its words.
//   2. Each workflow in the row's uses, at any depth, is then started once on its own (input {definition}), because the
//      engine compiles a used workflow only when a step reaches it (automation.rs cached_compiled_definition): this is the
//      compile a run would meet there, before any step of it runs.
//   3. A start `wf check` refuses (exit 1 and no `result`) is a refusal: its `error` is the engine's words. A start that
//      walked (exit 0), or whose walk failed at a step (exit 1 with `result`: a run-time answer, not the definition), passes.
//      Anything else (no JSON, a crash, a time-out) is not a judgement: it is raised, so no caller reads it as a pass.
//   4. A workflow kept switched off (`is_active: false`, 11 of 2,137 stored definitions on Nov 29 2026) is refused at its
//      start before it compiles (DefinitionNotActive), so it is judged as it would be switched on: the copy started says
//      `is_active: true`, and the answer says `switched_off`. A rule that would refuse it the day it is switched on is found now.
//
// Non-Negotiable Invariants
//   1. One validator: `wf check` of a named wf. No rule of the engine is written here.
//   2. A wf is a file on this computer or a build of a git commit of the named repository (a git archive; no checkout is made).
//   3. A judgement is kept by the BLAKE3 of the wf's bytes, the BLAKE3 of this file and the row's md5 (the database's own
//      fingerprint of the definition's text, read with the row), so a row is judged once per wf and a later run reads it back.
//   4. Nothing is written but the keep folder; `wf check` runs no step, reads and writes nothing and holds no secret, and its
//      wake effects are never run.
//
// AI Assistant Directive: the documentation here is part of the design; keep it as detailed as the code.
import { spawn, execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';

const START_SECONDS = 60;

/** A program's absolute path, found once on PATH: a bare name handed to spawn is looked up in every PATH folder on every
 *  start, and on this Mac (Nov 29 2026, load 80, 40 PATH folders) that made one wf start 240 ms instead of 40 ms. */
export function programPath(name) {
  if (String(name).includes('/')) return name;
  for (const folder of String(process.env.PATH ?? '').split(':').filter(Boolean)) {
    const path = join(folder, name);
    try { accessSync(path, constants.X_OK); return path; } catch { /* not in this folder */ }
  }
  throw new Error(`${name} is not on PATH`);
}

const BUILD_SCRIPT = 'tools/workflow-host/build-wf.sh';
const BUILD_SECONDS = 3600;
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });

/** The full commit of a trillion-rust repository a wf is built from: the commit given, or the commit a ref names as the
 *  repository holds it now (read, never fetched). */
function engineCommit({ repo, commit, ref }) {
  if (typeof repo !== 'string' || !repo.startsWith('/')) throw new Error('a wf built from a commit names the absolute folder of its trillion-rust repository');
  if (commit !== undefined) {
    if (!/^[0-9a-f]{40}$/.test(String(commit))) throw new Error(`a wf is built from a full commit id, not ${JSON.stringify(commit)}`);
    return commit;
  }
  if (typeof ref !== 'string' || !ref) throw new Error('a wf built from a repository is named by its commit or a ref');
  return git(repo, 'rev-parse', '--verify', `${ref}^{commit}`).toString().trim();
}

/** The wf built from `commit` of the trillion-rust repository `repo`, in keep/wf/COMMIT/: built by that commit's own
 *  build-wf.sh when it is not there yet, never again once it is. */
export function builtWf({ repo, commit, keep }) {
  const home = join(keep, 'wf', commit);
  const program = join(home, 'target', 'release', 'wf');
  if (existsSync(program)) return program;
  mkdirSync(home, { recursive: true });
  const script = join(home, 'build-wf.sh');
  const text = git(repo, 'show', `${commit}:${BUILD_SCRIPT}`);
  // A build script that does not take WF_REVISION builds its checkout's origin/main, not the commit named: refused, so a
  // judgement never names a wf built from another commit (WF_REVISION came with trillion-rust cce64ac02, after `wf check`).
  if (!text.toString('utf8').includes('WF_REVISION')) throw new Error(`${commit} has no build-wf.sh that builds a named revision (WF_REVISION)`);
  writeFileSync(script, text);
  try {
    execFileSync('bash', [script], {
      env: { ...process.env, WF_HOME: home, WF_CONTENT_CRYPTO_CHECKOUT: repo, WF_REVISION: commit, CARGO_TARGET_DIR: join(home, 'target') },
      stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26, timeout: BUILD_SECONDS * 1000,
    });
  } catch (error) {
    throw new Error(`wf could not be built from ${commit} of ${repo}: ${String(error.stderr || error.message).slice(-600)}`);
  }
  if (!existsSync(program)) throw new Error(`the build of ${commit} made no ${program}`);
  return program;
}

/** The wf a judge names, ready to start: {identity, program, from}. `wf` is an absolute path to a wf program, or
 *  {repo, commit | ref} of a trillion-rust repository (built once per commit into the keep folder). */
export function readyWf({ wf, keep }) {
  let program;
  let from;
  if (typeof wf === 'string') {
    if (!wf.startsWith('/')) throw new Error(`a wf program is named by an absolute path, not ${JSON.stringify(wf)}`);
    if (!existsSync(wf) || !statSync(wf).isFile()) throw new Error(`${wf} is not a file`);
    accessSync(wf, constants.X_OK);
    program = wf;
    from = { path: wf };
  } else if (wf && typeof wf === 'object' && !Array.isArray(wf)) {
    const commit = engineCommit(wf);
    program = builtWf({ repo: wf.repo, commit, keep });
    from = { commit };
  } else {
    throw new Error('wf names a wf program: an absolute path, or {repo, commit | ref} of a trillion-rust repository');
  }
  return { identity: makeHashCodeHexFromBytes(readFileSync(program)), program, from };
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

/** A row's definition with the row's own id and name when it holds none (workflow_component `named`). */
const named = (definition, recipe) => {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) return definition;
  const id = typeof definition.id === 'string' && definition.id ? definition.id : recipe;
  return { ...definition, id, name: typeof definition.name === 'string' ? definition.name : recipe };
};

/** Whether a workflow is kept switched off (`is_active: false`). */
export const isSwitchedOff = workflow => Boolean(workflow) && typeof workflow === 'object' && workflow.is_active === false;

/** The workflow as it would be switched on: the same value, `is_active: true` when it was kept false. */
const switchedOn = workflow => (isSwitchedOff(workflow) ? { ...workflow, is_active: true } : workflow);

/** One start of `wf check`: resolves {refused: words} or {passed: true}, and rejects when wf gave no judgement. */
export function startOnce({ program, input, seconds = START_SECONDS }) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, ['check'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`wf check did not answer in ${seconds} s`)); }, seconds * 1000);
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(new Error(`wf could not start: ${error.message}`)); });
    child.on('close', code => {
      clearTimeout(timer);
      const text = Buffer.concat(out).toString('utf8').trim();
      let answer;
      try { answer = JSON.parse(text.slice(text.lastIndexOf('\n') + 1)); } catch {
        reject(new Error(`wf check answered no JSON (exit ${code}): ${(err || text).slice(0, 400)}`));
        return;
      }
      if (code === 0 || (code === 1 && answer && 'result' in answer)) resolve({ passed: true });
      else if (code === 1 && answer && typeof answer.error === 'string') resolve({ refused: answer.error });
      else reject(new Error(`wf check ended ${code} with no judgement: ${text.slice(0, 400)}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ input }));
  });
}

/** The BLAKE3 of this file: a judgement is kept under it too, so a change to how rows are started never reads back a
 *  judgement made the old way. */
const JUDGE = makeHashCodeHexFromBytes(readFileSync(fileURLToPath(import.meta.url)));

/** A row's judgement under one wf: {pass, refusals: [{workflow, said}], switched_off?}, kept by (wf, this file, md5). */
export async function judgeRow({ engine, keep, recipe, md5, definition }) {
  const folder = join(keep, 'judged', engine.identity, JUDGE);
  const kept = join(folder, `${md5}.json`);
  if (md5 && existsSync(kept)) return JSON.parse(readFileSync(kept, 'utf8'));
  const refusals = [];
  for (const start of startsOf({ recipe, definition })) {
    const answer = await startOnce({ program: engine.program, input: start.input });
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
