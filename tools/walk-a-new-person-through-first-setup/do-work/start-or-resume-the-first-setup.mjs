import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
// tools/walk-a-new-person-through-first-setup/do-work/start-or-resume-the-first-setup.mjs
//
// tool:start-or-resume-the-first-setup, run as a function in the tool container:
//
//   node do-work/start-or-resume-the-first-setup.mjs < <the input as JSON>
//
// and prints { result } on its last line (or { error } with exit 1). It answers what the setup start does next, as an
// ordered list of owner calls. It writes nothing: the caller runs each call that is `status: call`, reads the saved setup
// back with `read_back` before the next step, and records each finished step in `done_steps` on the next ask.
//
// Port of old trillion src/setup-runtime.mjs `ensure()` (the order defaults, event intake, workflow, timed work) and its
// refusal rules (a stopped setup is not restarted without restart; a failed or stuck run resumes; a finished one has
// nothing to start). Each owner is the Workshop tool that does that step; a step whose owner is not in `available_tools`
// (the caller's tools:list) is marked unavailable and is never called.
import policy from '../read-data/setup-policy.json' with { type: 'json' };

const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// The owner of each prepare step, in the order the old ensure() runs them.
const STEPS = [
  { id: 'defaults', owner: 'workflow:keep-my-changes-to-the-shipped-defaults' },
  { id: 'event_intake', owner: null },
  { id: 'workflow', owner: 'tool:run-workflow-definition' },
  { id: 'timed_work', owner: 'tool:run-at-a-time' },
];
const READ_BACK = 'tool:read-setup';
// The setup run is a run of the recipe whose default_for names the policy's purpose (policy.workflow.default_for), under the
// policy's request key: the same run tool:read-setup reads back (set-up-my-account read-setup.mjs). Recipes are rows of the
// person's own workflow_recipes, not files here (fde083b0b, Dec 9 2026), so the caller reads that recipe's id from its rows and
// hands it in as setup_recipe; with none, the workflow step cannot be called and says so.
const WORKFLOW_KEY = policy.workflow.request_key;
const DONE_STEPS = STEPS.map(step => step.id);

export function startOrResumeTheFirstSetup(input) {
  if (!object(input)) throw new Error('Send one JSON object: { account_id, available_tools, runtime, setup_recipe?, prerequisites?, done_steps?, restart? }.');
  if (!object(input.runtime)) throw new Error('runtime is the saved setup run: { workflow: { exists, state, run_id?, answers? } }.');
  if (typeof input.account_id !== 'string' || !input.account_id) throw new Error('account_id names the account whose setup this is.');
  if (!Array.isArray(input.available_tools) || !input.available_tools.every(tool => typeof tool === 'string')) {
    throw new Error('available_tools is the list of Workshop tool ids the caller found in the catalogue.');
  }
  if (input.setup_recipe !== undefined && (typeof input.setup_recipe !== 'string' || !input.setup_recipe)) {
    throw new Error(`setup_recipe is the id of the workflow recipe whose default_for names ${policy.workflow.default_for}, read from your workflow rows.`);
  }
  if (input.done_steps !== undefined && (!Array.isArray(input.done_steps) || !input.done_steps.every(id => DONE_STEPS.includes(id)))) {
    throw new Error(`done_steps names steps already read back: ${DONE_STEPS.join(', ')}.`);
  }
  const workflow = input.runtime.workflow ?? { exists: false, state: 'not_started' };
  const prerequisites = object(input.prerequisites) ? input.prerequisites : {};
  const done = new Set(input.done_steps ?? []);
  const readBack = { tool: READ_BACK, input: { account_id: input.account_id } };
  const base = { schema: 'trillion.setup-start/v1', account_id: input.account_id, wrote: false };

  // A deliberate stop is never restarted by this tool; only an explicit restart asks for a new start.
  if (prerequisites.setup_paused === true && input.restart !== true) return { ...base, action: 'stopped', steps: [], next: null };
  if (workflow.exists === true && workflow.state === 'finished') return { ...base, action: 'finished', steps: [], next: null };

  const resuming = workflow.exists === true && ['failed', 'stuck'].includes(workflow.state);
  const action = resuming ? 'resume' : 'start';
  const steps = STEPS.map(step => {
    if (done.has(step.id)) return { id: step.id, status: 'done', owner: step.owner };
    if (!step.owner || !input.available_tools.includes(step.owner)) return { id: step.id, status: 'unavailable', owner: step.owner };
    if (step.id === 'workflow' && !input.setup_recipe) {
      return { id: step.id, status: 'unavailable', owner: step.owner, why: `No setup_recipe was handed in: the id of the workflow recipe whose default_for names ${policy.workflow.default_for}.` };
    }
    const call = step.id === 'workflow'
      // The engine keeps nothing: a resumed run is the same run called again with the answers the caller kept.
      ? { tool: step.owner, input: { row: input.setup_recipe, ...(resuming ? { answers: object(workflow.answers) ? workflow.answers : {} } : {}) }, request_key: WORKFLOW_KEY }
      : { tool: step.owner, input: { account_id: input.account_id } };
    return { id: step.id, status: 'call', owner: step.owner, call, read_back: readBack };
  });
  const next = steps.find(step => step.status === 'call')?.id ?? null;
  return { ...base, action, steps, next };
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const { readFileSync } = await import('node:fs');
  try {
    process.stdout.write(JSON.stringify({ result: startOrResumeTheFirstSetup(JSON.parse(readFileSync(0, 'utf8') || '{}')) }) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error.message }) + '\n');
    process.exitCode = 1;
  }
}
