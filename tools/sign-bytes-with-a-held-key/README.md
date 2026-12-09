# sign-bytes-with-a-held-key

Signs exact bytes with an Ed25519 key the person's vault holds, through the engine's `secrets:sign` operation on `@secrets` with `payload_hex`. Use it for a signature over bytes that are not text, such as the canonical CBOR a signed-event-effects program's `bytes-to-sign` answers for an event.

| Tool | What it does | Runs |
|------|--------------|------|
| `tool:sign-bytes-with-a-held-key` | Signs `{name, bytes_hex}`; answers `{name, signature_hex}` | in a run on the computer that holds the key |

- The key never leaves the vault. The engine answers only the signature, 128 lowercase hex digits.
- The tool holds no rights of its own (`invoke.records.from_listed_row`). Its row source `held-key-signing-rows` lists the person's own rows: each is kept in their vault, with no hosts, under a name starting `sign-bytes-with-a-held-key-row-`, as `{"payload": {"kind": "held-key-signing-row", "id": "tool:<a name for this signer>", "records": {"rights": [{"at": "@secrets", "id": "<key name>", "operations": ["secrets:sign"]}]}}}`. A run of that row signs with that one key; the engine refuses any other name, and refuses the call from anyone without a run.
- The bytes are exactly the decoded hex: lowercase, an even number of digits, at most 64 KiB. Anything else is refused before any call.
- To sign an event: ask the signed-event-effects program for `bytes_hex` (op `bytes-to-sign`), sign them here, and put `signature_hex` in the event's proof with your signer id. The program's `admit` and `verify` check that signature as one it made itself (Ed25519 is deterministic; the test proves the two are the same).

## Files

| File | Purpose |
|------|---------|
| `what-this-tool-does-and-how-to-run-it.json` | The Workshop row. It takes its rights from the listed row. |
| `do-work/sign-bytes.mjs` | The run: reads `{name, bytes_hex}` on stdin and calls `secrets:sign` once through the records door on fd 3. |
| `test/sign-bytes.test.mjs` | The RFC 8032 test key behind the records door's stand-in, and the signed-event-effects program when it is built. |

Run the tests: `node --test tools/sign-bytes-with-a-held-key/test/sign-bytes.test.mjs`. Set `SIGNED_EVENT_EFFECTS_PROGRAM` to a built program to run its check when it is not built beside this tool.
