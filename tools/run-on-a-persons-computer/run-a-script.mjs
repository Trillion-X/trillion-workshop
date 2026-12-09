// tools/run-on-a-persons-computer/run-a-script.mjs
//
// PURPOSE
//   tool:run-a-script: runs a model's script over this person's Workshop tools, as one run of the person's engine. The row
//   (what-this-tool-does-and-how-to-run-it.json) runs this export through tools/workflows/do-work/run-a-function.mjs, inside
//   the engine's containment of a container row (no network, no writes outside the run's private folders), from the Node the
//   source pins. The script runs in the script sandbox (script-sandbox.mjs): a child of that same Node under node --permission,
//   in a vm context that holds nothing but `pm`, `input` and `call`.
//
// NON-NEGOTIABLE INVARIANTS
//   1. A script's call(toolId, input) is one nested tools:run through this run's own capability (`host.run`, the host actions
//      the engine hands the run on fd 3). The engine starts only the tools the row's invoke.records.runs names, each held to
//      this run's grant and deadline: a script reaches no tool, record or file the run itself could not, and holds no key.
//   2. Each call's key is its place in the script (`script-call-<n>`). The engine makes a nested run's own request key from
//      the outer run's request key, the tool id and that key (trillion-rust tool-runs.json `runs`: `nested-` and a BLAKE3), so a
//      retry of this run under its own request key repeats the same nested keys, gets the kept answers of the same nested runs
//      and starts none of them twice. Every run has a request key, so there is no outer run without one.
//   3. The child starts directly from the run's own Node (process.execPath) with an empty environment: the engine's containment
//      is its OS wall, and macOS refuses a second Seatbelt profile inside a sandboxed process (sandbox_apply: Operation not
//      permitted), so confined-run's tier cannot be put around it here.
//   4. The answer is { result: the script's value } or { error } in words. The sandbox's script-sandbox.json limits end a run
//      that answers over result_chars, makes more than max_calls calls, or calls a refused_tools id (this tool's own), each
//      with an error that names the limit and its value.
//
import { spawn } from 'node:child_process';
import { makeHostCalls, runScript, sandboxSettings } from './script-sandbox.mjs';

/** Starts the script's child from this run's own Node, inside this run's containment, with no environment of its own. */
const insideThisRun = args => spawn(process.execPath, args, { env: {}, stdio: ['pipe', 'pipe', 'pipe'] });

/**
 * Runs `input.code` (a function body) with `input.input`, answering its call() with `host.run` (run-a-function.mjs's host
 * actions). Returns { result } or { error } in words.
 */
export async function runAScript(input, host) {
  if (typeof input?.code !== 'string' || input.code === '') {
    throw Object.assign(new Error('`code` is missing or empty: give a function body that returns its answer.'), { status: 400 });
  }
  let calls = 0;
  // A refused or failed call reaches the script with the engine's code beside its words, so the script's author knows which.
  const callTool = (toolId, args) => host.run(toolId, args, { key: `script-call-${++calls}` }).catch(error => {
    throw new Error(`${toolId}: ${error?.message ?? error}${error?.code ? ` (${error.code})` : ''}`);
  });
  const answer = await runScript({ code: input.code, input: input.input ?? null, host: makeHostCalls({ settings: sandboxSettings(), callTool }), start: insideThisRun });
  return answer.error ? { error: answer.error } : { result: answer.value };
}
