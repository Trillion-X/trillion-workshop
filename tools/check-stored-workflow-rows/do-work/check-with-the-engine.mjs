// tools/check-stored-workflow-rows/do-work/check-with-the-engine.mjs
//
// Purpose
//   Judge stored workflow rows with the workflow engine's own code: `wf check`, the native program built from trillion-x
//   tools/workflow-host (its `check` road calls workflow_component::checked(), the same walk tool:run-a-workflow makes as
//   `wf woken`). "The validator at commit C" is exactly the wf built from trillion-x commit C: nothing here decides
//   whether a definition is valid.
//
//   Why: Workshop 50e2ca14dc (11:11 AM CST Nov 21 2026) added the workflow-core rule "Two edges join step X to step Y", and
//   the stored row workflow:send-the-link-to-each-keyword-commenter, whose uses[0] joined send -> mark twice, failed at run
//   time for 8 days with no one told. The reverse came on Nov 29 2026: a row used a binding the running Mac engine did not
//   know yet (the "vars" refusal). Each row is judged under every engine it can meet, before and after a change.
//
// Which wf
//   A wf is named by an absolute path (a computer's placed wf), or by {repo, commit | ref, build_script?} of the repository that
//   holds the workflow engine (build_script: the path in it of the script that builds wf, tools/workflow-host/build-wf.sh when
//   none is named; the caller's data names it, so the engine's repository can move without a change here). It is then built
//   once per commit by that commit's own build script and kept as keep/wf/COMMIT/wf (a build from before Dec 2 2026 left it
//   at keep/wf/COMMIT/target/release/wf, read as it is); a commit built once is never built again. The identity of a wf is
//   the BLAKE3 of its bytes, so two names for one program judge once.
//
// How a wf is built (Dec 2 2026)
//   Why: every landing try is a new commit, and each was built cold into its own target: 3.5-4.5 minutes at load 35-50, so the
//   push gate's deadline stopped both tries at 11:35 and 11:44 AM CST and every engine landing was refused for slowness, never
//   for a finding.
//   1. A build script that takes WF_STAGE builds incrementally: one kept source folder and one CARGO_TARGET_DIR per repository
//      (keep/wf-build/REPO-KEY/stage and target), where only a file whose Git object changed is written again, so cargo rebuilds
//      only the crates a commit changes. Builds of one repository take turns under a kernel lock (lockf, or flock where that is
//      the system's lock program) on keep/wf-build/REPO-KEY/lock, held until the program is copied to keep/wf/COMMIT/wf.
//      A script without WF_STAGE (an older commit) is built cold in keep/wf/COMMIT/cold, which is removed once the program is
//      copied out: a shared target would read the commit-time file times its archive gives as unchanged.
//   2. The build runs in its own session (detached), with its words in keep/wf/COMMIT/build.log and its process in
//      keep/wf/COMMIT/building.json: a caller that stops waiting, or is stopped, leaves it running, and the next caller for
//      that commit waits for the same build instead of starting another.
//   3. A caller may wait only until a time (`until`): a build not done by then is answered as still building
//      (BuildPending, with the commit, when it started and its log), which is no answer about any row, never a pass.
//   4. A build that ends without a program is an error with the end of its log; the next caller builds it again.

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
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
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

/** Keep `bytes` at `path` whole: written under a name only this writer uses, then renamed over it. Two checks run at once
 *  (a landing's judgement before it queues and its push, Dec 2 2026 12:57 PM CST) wrote one shared `.part` name, and the
 *  second rename found it gone (ENOENT), so the check could not judge. */
export function keepFile(path, bytes) {
  const part = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.part`;
  writeFileSync(part, bytes);
  renameSync(part, path);
}

const BUILD_SCRIPT = 'tools/workflow-host/build-wf.sh';
const BUILD_POLL_MS = 2000;
const BUILD_MOST_MS = 3600 * 1000;
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The full commit of the engine's repository a wf is built from: the commit given, or the commit a ref names as the
 *  repository holds it now (read, never fetched). */
function engineCommit({ repo, commit, ref }) {
  if (typeof repo !== 'string' || !repo.startsWith('/')) throw new Error('a wf built from a commit names the absolute folder of its repository');
  if (commit !== undefined) {
    if (!/^[0-9a-f]{40}$/.test(String(commit))) throw new Error(`a wf is built from a full commit id, not ${JSON.stringify(commit)}`);
    return commit;
  }
  if (typeof ref !== 'string' || !ref) throw new Error('a wf built from a repository is named by its commit or a ref');
  return git(repo, 'rev-parse', '--verify', `${ref}^{commit}`).toString().trim();
}

/** A build that was still running when its caller had to answer: no answer about any row. */
export class BuildPending extends Error {
  constructor(building) {
    super(`no answer yet: wf is still being built from ${building.map(entry => entry.commit.slice(0, 10)).join(' and ')}`);
    this.building = building;
  }
}

/** The system's kernel lock program and its words before the lock file: lockf -k (BSD, macOS) or flock (Linux). */
function lockProgram() {
  for (const [name, words] of [['lockf', ['-k']], ['flock', []]]) {
    try { return [programPath(name), ...words]; } catch { /* not on this computer */ }
  }
  throw new Error('neither lockf nor flock is on PATH, so builds of one repository cannot take turns');
}

const running = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};

// The detached build: the commit's own script, then its program copied out whole, then (a cold build) its target removed,
// then its exit code written; under the repository's lock when it builds into the shared stage and target.
const BUILD_STEPS = `set -u
script=$1 target=$2 out=$3 cold=$4
code=0
bash "$script" || code=$?
if [ "$code" = 0 ]; then { cp -- "$target/release/wf" "$out.part" && mv -- "$out.part" "$out"; } || code=$?; fi
if [ "$cold" = 1 ]; then rm -rf -- "$target"; fi
echo "$code" > "$out.exit"
exit "$code"`;

/** Start the build of `commit` in its own session, unless one is already running for it. */
function startBuild({ repo, commit, keep, buildScript, home, program }) {
  const marker = join(home, 'building.json');
  const log = join(home, 'build.log');
  if (existsSync(marker)) {
    let held = null;
    try { held = JSON.parse(readFileSync(marker, 'utf8')); } catch { /* being written */ }
    if (!held || running(held.pid)) return held ?? { since: Date.now(), log };
    unlinkSync(marker);
  }
  const text = git(repo, 'show', `${commit}:${buildScript}`).toString('utf8');
  // A build script that does not take WF_REVISION builds its checkout's origin/main, not the commit named: refused, so a
  // judgement never names a wf built from another commit (WF_REVISION came with trillion-rust cce64ac02, after `wf check`).
  if (!text.includes('WF_REVISION')) throw new Error(`${commit} has no ${buildScript} that builds a named revision (WF_REVISION)`);
  const script = join(home, 'build-wf.sh');
  writeFileSync(script, text);
  const kept = text.includes('WF_STAGE');
  const real = realpathSync(repo);
  const place = kept ? join(keep, 'wf-build', `${basename(real)}-${makeHashCodeHexFromBytes(Buffer.from(real)).split(':').pop().slice(0, 12)}`) : join(home, 'cold');
  mkdirSync(place, { recursive: true });
  const target = join(place, 'target');
  const env = { ...process.env, WF_HOME: place, WF_CHECKOUT: repo, WF_REVISION: commit, CARGO_TARGET_DIR: target };
  // Since trillion-x bf951bc (Dec 3 2026, 1:04 AM CST) a script that keeps stages reads WF_STAGE as a folder name kept at
  // $WF_HOME/build/stages/NAME, and refuses a path (`WF_STAGE is a folder name with no slash`: every push that changes the
  // workflow engine was refused as one the gate could not judge); an older script reads it as the folder itself.
  const stageIsAName = text.includes('/stages/');
  if (kept) env.WF_STAGE = stageIsAName ? 'stage' : join(place, 'stage'); else delete env.WF_STAGE;
  for (const old of [`${program}.exit`, `${program}.part`]) if (existsSync(old)) unlinkSync(old);
  const since = Date.now();
  writeFileSync(marker, JSON.stringify({ pid: null, since, log }), { flag: 'wx' });
  const out = openSync(log, 'w');
  try {
    const steps = ['bash', '-c', BUILD_STEPS, 'wf-build', script, target, program, kept ? '0' : '1'];
    const command = kept ? [...lockProgram(), join(place, 'lock'), ...steps] : steps;
    const child = spawn(command[0], command.slice(1), { env, detached: true, stdio: ['ignore', out, out] });
    child.unref();
    writeFileSync(marker, JSON.stringify({ pid: child.pid, since, log }));
  } finally { closeSync(out); }
  return { since, log };
}

/** The wf built from `commit` of the engine's repository `repo`: keep/wf/COMMIT/wf, built by that commit's own build script
 *  when it is not there yet, never again once it is. Waits for the build until `until` (ms since the epoch), then answers
 *  BuildPending and leaves the build running. */
export function builtWf({ repo, commit, keep, buildScript = BUILD_SCRIPT, until = Infinity }) {
  const home = join(keep, 'wf', commit);
  const program = join(home, 'wf');
  const before = join(home, 'target', 'release', 'wf');
  if (existsSync(program)) return program;
  if (existsSync(before)) return before;
  mkdirSync(home, { recursive: true });
  const started = startBuild({ repo, commit, keep, buildScript, home, program });
  const marker = join(home, 'building.json');
  for (;;) {
    if (existsSync(program)) {
      for (const done of [marker, `${program}.exit`]) if (existsSync(done)) unlinkSync(done);
      return program;
    }
    if (existsSync(`${program}.exit`)) {
      const code = readFileSync(`${program}.exit`, 'utf8').trim();
      const words = existsSync(started.log) ? readFileSync(started.log, 'utf8').slice(-600) : '';
      for (const done of [marker, `${program}.exit`]) if (existsSync(done)) unlinkSync(done);
      throw new Error(`wf could not be built from ${commit} of ${repo} (exit ${code}): ${words}`);
    }
    let held = null;
    try { held = JSON.parse(readFileSync(marker, 'utf8')); } catch { /* being written, or ended just now */ }
    if (held?.pid && !running(held.pid) && !existsSync(program) && !existsSync(`${program}.exit`)) {
      unlinkSync(marker);
      throw new Error(`the build of ${commit} stopped with no answer (log ${started.log}); the next check builds it again`);
    }
    if (Date.now() - started.since > BUILD_MOST_MS) throw new Error(`the build of ${commit} has run over an hour (log ${started.log})`);
    if (Date.now() >= until) throw new BuildPending([{ commit, since: started.since, log: started.log }]);
    sleep(BUILD_POLL_MS);
  }
}

/** The wf a judge names, ready to start: {identity, program, from}. `wf` is an absolute path to a wf program, or
 *  {repo, commit | ref, build_script?} of the engine's repository (built once per commit into the keep folder, waited for
 *  until `until`). */
export function readyWf({ wf, keep, until = Infinity }) {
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
    program = builtWf({ repo: wf.repo, commit, keep, buildScript: wf.build_script ?? BUILD_SCRIPT, until });
    from = { commit };
  } else {
    throw new Error('wf names a wf program: an absolute path, or {repo, commit | ref, build_script?} of the engine\'s repository');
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
    keepFile(kept, JSON.stringify(judged));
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
