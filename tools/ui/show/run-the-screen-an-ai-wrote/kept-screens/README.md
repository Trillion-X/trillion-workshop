# tools/ui/show/run-the-screen-an-ai-wrote/kept-screens/

The two requests the page that runs the screen an AI wrote makes to keep and reuse screens (its README: "kept and reopened for the next answer of the same operation"). They are ordinary tool rows in `tools/ui/what-this-tool-does-and-how-to-run-it.json`, reached by `tools:run` like any tool:

| Row | Input | Answer |
|-----|-------|--------|
| `tool:keep-a-screen-for-an-operation` | `{ operation, code, made_by, id? }` | `{ id, record, operation, made_by, kept_at, first_kept }`; `id` is the BLAKE3 identity of the code (`1f:` and 64 hex digits; a bare 64-digit `id` sent with the request is accepted) and `keep` holds the one row to keep |
| `tool:read-the-screen-kept-for-an-operation` | `{ operation }` | `{ operation, rows }`; `rows` is the newest kept screen as `{ id, code, made_by, kept_at }`, or empty |

## Where the rows live

Nowhere named here. A screen is one ordinary record of kind `kept-screen` (`kept-screens.json`), whoever made it: a person, an AI or a tool differ only in the `made_by` fact on the row. The tool is handed the caller's own `kept-screen` rows as values and answers the row to keep (`keep`), the way every Workshop tool that keeps something does (`tools/records-door/read-data/values-door.mjs`); the caller keeps it in its own store, where its owner map says `kept-screen` rows live. The row's id is `kept-screen:` + the BLAKE3 of the operation + `:` + the BLAKE3 identity of the code, so the same code kept again for the same operation is one row (its `kept_at` moves, and the first maker stays) and a read lists only the operation's own prefix.

The older `kept_screen` table the Files index holds (22 rows, `ai:chat`, Nov 18 to 29 2026; the owner map marks it stray) has the same fields (`id`, `for_operation`, `code`, `language`, `made_by`); its rows are readable through the new read by writing them as `kept-screen` rows, never by reading that database directly.

## Caps

`kept-screens.json` holds them as DATA: code at most 49152 bytes (one door write is at most 64 KiB), the operation at most 500 characters, `made_by` at most 200. A request over a cap, with empty words, or with an `id` that is not the code's identity is refused with words and nothing is kept.

## The page's words

The page's owner (the computer row that fills its words) names these as `keep` and as a request in `order`. Example, with the operation words as `{for_operation}`:

```json
{
  "keep": { "method": "tools:run", "input": { "tool": "tool:keep-a-screen-for-an-operation", "input": { "operation": "{for_operation}", "code": "{code}", "made_by": "{made_by}", "id": "{id}" } } },
  "order": ["kept"],
  "kept": { "method": "tools:run", "input": { "tool": "tool:read-the-screen-kept-for-an-operation", "input": { "operation": "{for_operation}" } }, "code_at": "/result/rows" }
}
```

## Run the tests

`node --test test/keep-the-screen-written-for-an-operation.test.mjs` (from the Workshop root; it runs both rows the way the container runs them).
