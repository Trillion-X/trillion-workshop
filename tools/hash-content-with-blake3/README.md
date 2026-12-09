# Hash content with BLAKE3

`tool:hash-content-with-blake3` returns `{ blake3, identity, bytes }` for exactly one of:

- `{ "text": "abc" }`: exact UTF-8 bytes, including whitespace and empty text.
- `{ "base64": "YWJj" }`: the exact bytes, as standard base64 with its padding. This is the form a Files read (`tool:your-files` `read_file_span`) returns its content in, so a workflow can read bytes from Files and hash them in the next step. Anything that is not standard padded base64 is refused.

The tool reads no folder and no network, so it declares no capability and any computer can run it, including a computer whose binding grants none (Elestio's Linux computer offers no capability, so the earlier form with a `path` and a `read-a-folder` grant refused there with "This computer does not offer read-a-folder"). To hash a file on a computer you have a shell on, run `b3sum` on it directly.

Uses `content-identity/read-data/identity.mjs`'s `makeHashCodeHexFromBytes`; no separate hash implementation. `blake3` is 64 lowercase hex digits; `identity` includes the canonical `1f:` prefix. Nothing is changed. The input is held in memory, so memory use grows with its size.

Local call: `echo '{"text":"abc"}' | node tools/hash-content-with-blake3/do-work/hash-content.mjs`

The Workshop descriptor mounts the same owner and its declared noble dependency. Test: `node --test tools/hash-content-with-blake3/test/*.test.mjs`.

Landing this tool does not move the Workshop pin; it becomes available through the engine after the pin owner includes this commit.
