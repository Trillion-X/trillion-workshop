# tools/wait-a-moment/

`tool:wait-a-moment` waits the number of milliseconds it is given (0 to 60,000) and answers how long the wait took. It reads and writes nothing and reaches no address.

Why (Dec 2 2026): a kept workflow row had to prove that a parallel loop and two independent steps run side by side when wf runs them. That needs a step of a known length. The installed wf runs a tool step only from a card in the kept Workshop place, and the Workshop held no such tool. The workflow engine keeps no timer: a `wait` step pauses the run until an answer comes. With this tool, a run's `timings.jsonl` shows the scheduling directly: steps that run side by side end together, and steps that run one after another add up.

## Files

| File | Purpose |
|------|---------|
| `do-work/wait.mjs` | Reads `{ms}` on stdin, waits, prints `{"result":{"waited_ms":N}}`. A refused input prints `{"error":"..."}` and exits 1. |
| `what-this-tool-does-and-how-to-run-it.json` | `tool:wait-a-moment`, a `container` row with no keys and no internet. |
| `part.json` | The program is public. |
| `kits/wait-a-moment.json` | The kit: how to ask for it, with a worked example. |
| `test/wait.test.mjs` | Accepted and refused inputs, a timed wait, and the program run on stdin as its row runs it. |

## Key Types / Functions

| Name | Signature / Shape | Role |
|------|-------------------|------|
| `waitOf` | `(input) => { ms } \| { error }` | Takes only `ms`, a whole number from 0 to `MOST_MS`. |
| `waitAMoment` | `(ms) => Promise<{ waited_ms }>` | Waits, timed by `performance.now()`. |
| `MOST_MS` | `60000` | The longest wait. |

## Dependencies

**Depends on:** Node's standard library only.

**Depended on by:** `what-this-tool-does-and-how-to-run-it.json`; the kept row `workflow:prove-parallel-loops-and-independent-steps`.
