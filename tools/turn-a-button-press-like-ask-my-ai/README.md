# tools/turn-a-button-press-like-ask-my-ai/

Turn a button press like ask my AI to look into this into one waiting job for the person's own AIs.

Moved here byte for byte from Trillion-X/trillion by `tools/move-code-between-trees`; `moved-from.json` names each file's source path and commit and the identity of its bytes there and here. Trillion-X/trillion imports these files from this package. The folder keeps the source tree's own paths under it, so the files import each other as they did.

## How a press reaches the person's AI and comes back

1. A page draws a button only when `show/workspace/queued-run.ts` `canHand` says its road works: `show/workspace/owner-routes.json` `queue.shown` is true and the job row's largest press fits the one 1024-byte fact field a run start carries (`largestPress`).
2. A press is read against its row of `src/queued-work.json` on the page (`show/workspace/press-reading.mjs` `readPress`, `runInputOf`) and handed as one run of `workflow:hand-a-button-press-to-my-ai` (`tool:workflow-run-start`, the press as `input.press`), kept in the database of the person's `tasks` owner place.
3. That workflow reads the press again on the engine (`tool:read-a-button-press`) and hands its job to whichever of the person's AIs takes it first (`workflow:hand-to-an-agent`, step `handle`).
4. The page reads the AI's answer from that step task's row (`answerOfHanded`): its result's text, else its summary.

| File | What it is |
|---|---|
| `src/queued-work.json` | One row per job a button can name: its label, the words the AI is asked and the person sees, and the context it needs. |
| `show/workspace/press-reading.mjs` | The pure reader of a press, given the rows (no record store, no moment step). It sits beside the page code because a page is built only from its own tool's files by relative address. |
| `src/read-a-press.mjs` | The same reader bound to the shipped rows, for `src/queued-work.mjs` and `tool:read-a-button-press`. |
| `src/queued-work.mjs` | The record-keeping half for the old Worker store; re-exports the reader. |
| `show/workspace/queued-run.ts`, `queued-run.json` | The road from a page: hand a press, read the AI's answer back. No screen part, so `test/queued-run.test.ts` runs it under node. |
| `show/workspace/queue-job.ts` | The shared button's props for one job; every press goes through `sendQueuedJob`. |
| `show/workspace/ask-my-ai.ts` | Ask my AI: hand a job and wait for the AI's words, for screens that place the answer. |
