// tools/wait-a-moment/do-work/wait.mjs
//
// tool:wait-a-moment: waits the number of milliseconds it is given (0 to 60,000), then answers how long it waited. A workflow
// step that takes a known time and does nothing else, so a run's timings show how its steps were scheduled: steps that run
// side by side end together, steps that run one after another add up.
//
//   echo '{"ms":1000}' | node do-work/wait.mjs     prints {"result":{"waited_ms":1001}}
//
// A refused input prints {"error":"..."} and exits 1, and nothing is waited.

export const MOST_MS = 60_000;

/** The milliseconds to wait, or the words that refuse the input. */
export function waitOf(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return { error: 'Give an object with ms.' };
  const extra = Object.keys(input).find(key => key !== 'ms');
  if (extra !== undefined) return { error: `It takes only ms, not ${extra}.` };
  const { ms } = input;
  if (!Number.isInteger(ms) || ms < 0 || ms > MOST_MS) return { error: `ms must be a whole number from 0 to ${MOST_MS}.` };
  return { ms };
}

/** Waits `ms` milliseconds and answers how long the wait took, by the monotonic clock. */
export async function waitAMoment(ms) {
  const started = performance.now();
  await new Promise(done => setTimeout(done, ms));
  return { waited_ms: Math.round(performance.now() - started) };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

if (startedAsThisProgram()) {
  let input;
  try { input = JSON.parse(await readStdin()); } catch { input = undefined; }
  const asked = input === undefined ? { error: 'Its input is not JSON.' } : waitOf(input);
  if (asked.error) {
    process.stdout.write(`${JSON.stringify({ error: asked.error })}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`${JSON.stringify({ result: await waitAMoment(asked.ms) })}\n`);
  }
}

// Whether node was started with this file, compared by real path: a run through a linked folder (the Workshop place is a link to
// its tree) is this program too. A string compare of argv[1] with this file's URL made such runs exit 0 having done nothing.
function startedAsThisProgram() {
  const fs = process.getBuiltinModule('node:fs');
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)); } catch { return false; }
}
