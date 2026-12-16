# tools/say-why-a-call-failed/

Why a call failed, in words: the error's message and then the message of what caused it.

Moved byte for byte from Trillion-X/trillion at tag `old-trillion-before-worker-retire` (b6ae0ebf81) by `tools/move-code-between-trees` (move row `move-rows/older-repository-tools-a-l-round-3.json`). `moved-from.json` names each file's source path and commit and the identity of its bytes there and here; only import paths differ. The folder keeps the source tree's own paths under it, so the files import each other as they did. It is not a tool yet (no `what-this-tool-does-and-how-to-run-it.json`): its files are imported by path.

## Files

| File | From |
|------|------|
| `src/failure-reason.mjs` | `src/failure-reason.mjs` |

## What a refused read draws

| File | What it does |
|------|--------------|
| `show/workspace/failure.ts` | `failedState` / `refusal`: the state every workspace screen draws when its read is refused. A plan refusal is the plan state, a read the host says is not for this person is its own empty state, a refusal whose `refused.code` is in `nothing_reachable_codes` is the empty state `asks.nothing_reachable` (with Ask your AI, no retry), and every other refusal is the failed state with the screen's title and Try again. |
| `show/workspace/failure-words.json` | The words of those states, and `nothing_reachable_codes`: the engine's refusal codes that say nothing of the signed-in account's is reachable yet (`original_workspace_source_unavailable`: no computer connected, nothing shared). Brian, Dec 16 2026: an account that holds no records or no grant sees the screen's honest empty state, never "could not load". |
| `show/workspace/finished-run.mjs` | A run refused inside a finished answer (the Mac app's page channel) is thrown with its refusal code as `refused.code`, the same field `api.ts` `readJson` keeps for a door refusal. |
| `test/nothing-reachable.test.mjs` | Holds both: nothing reachable is the empty state on every screen, and every other refusal still fails with Try again. |

## Dependencies

**Depends on:** the files its moved files import, at the paths those imports name.

**Depended on by:** every workspace screen that draws a refused read through `refusal` or `failedState` (media, lists, calendar, files, decisions and the rest), and `send-requests-to-an-engine/show/workspace/workshop-tool-api.ts` through `finished-run.mjs`.
