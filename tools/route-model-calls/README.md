# tools/route-model-calls/

Which model route each kind of call takes (its reader src/model-routes.mjs is held).

Moved here byte for byte from Trillion-X/trillion by `tools/move-code-between-trees`; `moved-from.json` names each file's source path and commit and the identity of its bytes there and here. Trillion-X/trillion imports these files from this package. The folder keeps the source tree's own paths under it, so the files import each other as they did.

## Moved from old trillion main (5dc302be)

Byte for byte under their old paths, only import paths changed; `moved-from.json` names each.

| Old path | Here | Status |
|---|---|---|
| `src/model-waits.mjs` | `src/model-waits.mjs` | loads here |
| `test/model-waits-continuation.test.mjs` | `test/model-waits-continuation.test.mjs` | runs here: 6/6 pass |

## Moved from ai-command-center (hooks-small-trio, Dec 4 2026)

| Old path (ai-command-center) | Here | What it is |
|---|---|---|
| `.claude/hooks/consult-model.py` | `src/consult-model.py` | Bounded, read-only model advice over the local proxy: counts tokens, reserves cost, serializes calls, records usage without prompts or answers. `python3 tools/route-model-calls/src/consult-model.py --model argon --prompt-file FILE` |
| `.claude/hooks/__tests__/consult-model.test.py` | `test/consult-model.test.py` | Budget, privacy and routing checks without any paid call; it also runs ai-command-center's hook dispatcher to prove both harnesses receive the consultation context. |

The policy DATA (its `model-consultations` file) and the hooks' shared lib (`control_data`) stay in the ai-command-center checkout (`AI_COMMAND_CENTER`, else `dev/ai-command-center` in the home folder), read there through `control_data.read_named_data` (`ROOT` in the program). `tools/ask-a-small-model-for-a-verdict` calls this program as its hosted-model route.
