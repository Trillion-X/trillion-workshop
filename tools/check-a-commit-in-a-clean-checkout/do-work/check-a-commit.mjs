// tools/check-a-commit-in-a-clean-checkout/do-work/check-a-commit.mjs  (stdin: the input)
//
// Checks one commit of a project the way its author would on this computer: a clean checkout of exactly that commit, then each
// of the steps that commit's own steps file lists (install, type check, tests, build, image, pictures), one after another in that
// checkout, until one fails. The caller names only the commit and the file in it (steps_file, a path inside the repository); the
// commit says how it is checked. A caller never hands the programs to run: `steps` in the input is refused by name, since a
// program named in a tool's input would let a remote caller run any command as the person (Dec 3 2026). It runs as the person (use-this-computer-as-you), so a step reaches what they can: their git login, their
// programs, the Docker daemon. Because of that it is handed no held key.
//
// The clone is one bare repository in clone_folder. It fetches the commit if needed. Each check gets a fresh standalone
// checkout with its own Git index and shared cached objects. Later runs remove completed checkouts recorded by this tool.
// The steps
// file is JSON, { steps: [...] }, read from that checkout; each step is { id, run: [program, ...arguments], env?, seconds? }: its words may name {checkout}, {commit}, {short} (its first 12
// characters) and {out}, a new folder in out_folder for what the steps make (pictures), named for the commit and the time.
// It answers each step's exit code, seconds and last lines, ok (every step ended 0), and every file left in {out}. read_back
// names files whose content the caller needs in the run itself ({ name, path, as: json | text }, the path may name the same
// places): each is read after the steps and answered under read.<name> (null when the file is not there), at most 4 MB each.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { text } from 'node:stream/consumers';

const COMMIT = /^[0-9a-f]{40}$/;
const CHECKOUT = /^[0-9a-f]{40}-[a-zA-Z0-9]{6}$/;
const REPO = /^https:\/\/[a-z0-9.-]+(?:\/[A-Za-z0-9_.-]+)+\.git$/;
const FOLDER = /^(?:\/[^\/\0\n]+)+$/;
const STEPS_FILE = /^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.json$/;
const STEP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const LAST_LINES = 20;
const DEFAULT_SECONDS = 1800;
const READ_BACK_BYTES = 4 * 1024 * 1024;

export class Refused extends Error {}

/** The input as given, checked: { repo, commit, clone_folder, out_folder, steps_file }, or a Refused naming the field to fix. */
export function checkedInput(input) {
  if (!input || typeof input !== 'object') throw new Refused('The input is missing.');
  if (typeof input.repo !== 'string' || !(REPO.test(input.repo) || FOLDER.test(input.repo)) || input.repo.includes('..')) throw new Refused('repo was refused: give an https repository address ending in .git or an absolute local repository folder.');
  if (typeof input.commit !== 'string' || !COMMIT.test(input.commit)) throw new Refused('commit was refused: give the full 40-character commit id to check.');
  for (const key of ['clone_folder', 'out_folder']) {
    if (typeof input[key] !== 'string' || !FOLDER.test(input[key]) || input[key].split('/').includes('..')) throw new Refused(`${key} was refused: give an absolute folder.`);
  }
  if (input.steps !== undefined) throw new Refused('steps is not an input: the commit says how it is checked; name its steps file in steps_file (a program is never named in a tool\'s input).');
  if (typeof input.steps_file !== 'string' || !STEPS_FILE.test(input.steps_file) || input.steps_file.split('/').some(part => part === '..' || part === '.')) {
    throw new Refused('steps_file was refused: give the path of a .json file inside the repository, such as checks/before-going-live.json.');
  }
  if (input.read_back !== undefined) {
    if (!Array.isArray(input.read_back)) throw new Refused('read_back was refused: give a list of { name, path, as }.');
    const names = new Set();
    for (const one of input.read_back) {
      if (!one || typeof one.name !== 'string' || !STEP_ID.test(one.name.replaceAll('_', '-')) || names.has(one.name)) throw new Refused('Each read_back needs its own name (lowercase letters, digits, - and _).');
      names.add(one.name);
      if (typeof one.path !== 'string' || !one.path.startsWith('/') && !one.path.startsWith('{') || one.path.split('/').includes('..')) throw new Refused(`read_back ${one.name}: path is an absolute path, or starts with {checkout} or {out}.`);
      if (!['json', 'text'].includes(one.as)) throw new Refused(`read_back ${one.name}: as is "json" or "text".`);
    }
  }
  return input;
}

/** A steps file's steps, checked: each { id, run, env?, seconds? }, or a Refused naming the step to fix. */
export function checkedSteps(steps, file) {
  if (!Array.isArray(steps) || steps.length === 0) throw new Refused(`${file} lists no steps: give { "steps": [{ "id", "run" }, ...] }.`);
  const ids = new Set();
  for (const step of steps) {
    if (!step || typeof step.id !== 'string' || !STEP_ID.test(step.id) || ids.has(step.id)) throw new Refused('Each step needs its own id (lowercase letters, digits and dashes).');
    ids.add(step.id);
    if (!Array.isArray(step.run) || step.run.length === 0 || step.run.some(word => typeof word !== 'string' || word.includes('\0'))) throw new Refused(`Step ${step.id}: run is a list of words, the program first.`);
    if (step.env !== undefined && (typeof step.env !== 'object' || Object.entries(step.env).some(([name, value]) => !ENV_NAME.test(name) || typeof value !== 'string'))) throw new Refused(`Step ${step.id}: env maps NAMES to words.`);
    if (step.seconds !== undefined && !(Number.isSafeInteger(step.seconds) && step.seconds > 0 && step.seconds <= 14400)) throw new Refused(`Step ${step.id}: seconds is a whole number from 1 to 14400.`);
  }
  return steps;
}

/** The commit's own steps, from steps_file inside its checkout (a link out of the checkout is refused). */
export function stepsOf(checkout, file) {
  const path = join(checkout, file);
  if (!existsSync(path)) throw new Refused(`steps_file ${file} is not in the commit: the commit says how it is checked, so commit that file.`);
  const real = realpathSync(path);
  if (!real.startsWith(`${realpathSync(checkout)}/`)) throw new Refused(`steps_file ${file} leads out of the checkout.`);
  let given;
  try { given = JSON.parse(readFileSync(real, 'utf8')); } catch { throw new Refused(`steps_file ${file} is not JSON.`); }
  return checkedSteps(given?.steps, file);
}

/** A step's words with {checkout}, {commit}, {short} and {out} filled in. */
export const filled = (word, places) => word.replaceAll(/\{(checkout|commit|short|out)\}/g, (_, name) => places[name]);

function git(args, cwd) {
  const done = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 26, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (done.status !== 0) throw new Refused(`git ${args[0]} answered ${done.status}: ${`${done.stderr}${done.stdout}`.trim().slice(-1200)}`);
  return done.stdout.trim();
}

/** A standalone checkout of the exact commit, with object storage shared with the bare cache. */
export function checkoutOf({ repo, commit, clone_folder: clone }) {
  if (!existsSync(clone)) mkdirSync(clone, { recursive: true });
  if (!existsSync(join(clone, 'HEAD'))) {
    if (readdirSync(clone).length) throw new Refused(`clone_folder ${clone} holds files and is not a bare git clone; give an empty folder or one this tool made.`);
    git(['init', '--bare', '--quiet'], clone);
  }
  if (git(['rev-parse', '--is-bare-repository'], clone) !== 'true') {
    throw new Refused(`clone_folder ${clone} is not a bare Git repository.`);
  }
  const cachedRef = `refs/checker-cache/${commit}`;
  if (spawnSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: clone }).status !== 0) {
    git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--', repo, commit], clone);
  }
  if (git(['cat-file', '-t', commit], clone) !== 'commit') throw new Refused(`${commit} is not a Git commit.`);
  git(['update-ref', cachedRef, commit], clone);
  const checkouts = join(clone, 'checkouts');
  const completed = join(clone, 'completed-checkouts');
  mkdirSync(completed, { recursive: true });
  for (const entry of readdirSync(completed, { withFileTypes: true })) {
    if (!entry.isFile() || !CHECKOUT.test(entry.name)) continue;
    rmSync(join(checkouts, entry.name), { recursive: true, force: true });
    rmSync(join(completed, entry.name), { force: true });
  }
  mkdirSync(checkouts, { recursive: true });
  const checkout = mkdtempSync(join(checkouts, `${commit}-`));
  try {
    git(['clone', '--quiet', '--shared', '--no-checkout', '--', '.', checkout], clone);
    git(['checkout', '--quiet', '--detach', commit], checkout);
    return checkout;
  } catch (error) {
    rmSync(checkout, { recursive: true, force: true });
    throw error;
  }
}

/** Runs one step to its end: { id, exit, seconds, last_lines }. A step past its seconds is stopped (exit null, timed_out). */
function runStep(step, places) {
  return new Promise(resolve => {
    const began = Date.now();
    const lines = [];
    let partial = '';
    const keep = chunk => {
      const parts = (partial + chunk).split('\n');
      partial = parts.pop();
      for (const line of parts) { lines.push(line.slice(0, 400)); if (lines.length > LAST_LINES) lines.shift(); }
    };
    const env = { ...process.env, ...Object.fromEntries(Object.entries(step.env ?? {}).map(([name, value]) => [name, filled(value, places)])) };
    const [program, ...args] = step.run.map(word => filled(word, places));
    const child = spawn(program, args, { cwd: places.checkout, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    child.stdout.setEncoding('utf8').on('data', keep);
    child.stderr.setEncoding('utf8').on('data', keep);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already ended */ } }, (step.seconds ?? DEFAULT_SECONDS) * 1000);
    const end = exit => {
      clearTimeout(timer);
      if (partial) keep('\n');
      resolve({ id: step.id, exit: timedOut ? null : exit, ...(timedOut ? { timed_out: true } : {}), seconds: Math.round((Date.now() - began) / 1000), last_lines: lines });
    };
    child.on('error', error => { lines.push(String(error.message)); end(null); });
    child.on('close', code => end(code));
  });
}

const filesIn = (folder, top = folder) => readdirSync(folder).flatMap(name => {
  const path = join(folder, name);
  return statSync(path).isDirectory() ? filesIn(path, top) : [{ path, bytes: statSync(path).size, name: relative(top, path) }];
});

/** Checks the commit by its own steps file: { commit, checkout, out, ok, steps, files } or { refused: { said } }. */
export async function checkACommit(input, { now = () => Date.now() } = {}) {
  let checkout;
  try {
    const checked = checkedInput(input);
    checkout = checkoutOf(checked);
    const stamp = new Date(now()).toISOString().replaceAll(':', '-').replace(/\.\d+Z$/, 'Z');
    mkdirSync(checked.out_folder, { recursive: true });
    const out = mkdtempSync(join(checked.out_folder, `${checked.commit.slice(0, 12)}-${stamp}-`));
    const listed = stepsOf(checkout, checked.steps_file);
    const places = { checkout, commit: checked.commit, short: checked.commit.slice(0, 12), out };
    const steps = [];
    for (const step of listed) {
      const done = await runStep(step, places);
      steps.push(done);
      if (done.exit !== 0) break;
    }
    const ok = steps.length === listed.length && steps.every(step => step.exit === 0);
    const read = Object.fromEntries((checked.read_back ?? []).map(({ name, path, as }) => {
      const file = filled(path, places);
      if (!existsSync(file) || statSync(file).size > READ_BACK_BYTES) return [name, null];
      const words = readFileSync(file, 'utf8');
      try { return [name, as === 'json' ? JSON.parse(words) : words]; } catch { return [name, null]; }
    }));
    return { commit: checked.commit, checkout, out, ok, ...(ok ? {} : { failed_step: steps.at(-1).id }), steps, files: filesIn(out), ...(checked.read_back ? { read } : {}) };
  } catch (error) {
    if (error instanceof Refused) return { commit: input?.commit ?? null, ok: false, refused: { said: error.message } };
    throw error;
  } finally {
    if (checkout) writeFileSync(join(input.clone_folder, 'completed-checkouts', basename(checkout)), '');
  }
}

const startedAsProgram = (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]));
if (startedAsProgram) {
  try {
    const input = JSON.parse((await text(process.stdin)) || '{}');
    console.log(JSON.stringify({ result: await checkACommit(input) }));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
}
