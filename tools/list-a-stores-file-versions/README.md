# List the file versions of an S3-compatible store

One container tool, `tool:list-a-stores-file-versions`. It lists the file versions under one prefix of an S3-compatible store a
person keeps in their vault (Backblaze B2, Cloudflare R2, any store that speaks S3 `ListObjectVersions`), each as
`{ name, file_id, size, uploaded_at }`. It only reads. It is the third of the store tools that open a store by its held name:
`tools/put-an-object-in-an-s3-store` writes, `tools/remove-objects-from-an-s3-store` removes and lists keys, and this one lists
versions. It signs with `tools/read-objects-in-an-s3-store`'s `signRequest`, so the Workshop has one AWS Signature Version 4 owner.

Why it exists (Dec 4 2026): on Backblaze B2 the S3 version id is the file's B2 file id, the id `b2_download_file_by_id` takes. A
release pins a program by that id so a pinned download never moves when a key is put again. The put tool answers no file id, and
no tool listed versions, so each release (Files 0.1.27 and 0.1.28) read the vault by hand and called Backblaze's own API. This tool
is that step.

## How a listing goes

1. **Which store.** The input's `store` names the store's five values in the person's vault: `<store>-key-id`,
   `<store>-secret`, `<store>-endpoint` (an https root with no path), `<store>-bucket` and `<store>-region`. The engine mounts them
   on descriptors 3 to 7 (`secret_name_from_input` with a `held_suffix` each), only for the account's owner. Each value reaches
   only the hosts the vault keeps for it, so the only host this tool reaches is the store's own endpoint.
2. **Which versions.** `prefix` is required. One signed `GET <bucket>?versions&prefix=...&max-keys=N` is sent (at most 1000 a
   page; `key_marker` and `version_id_marker` ask for the next page).
3. **The answer.** `{ store, prefix, versions: [{ name, file_id, size, uploaded_at }], truncated, next_key_marker,
   next_version_id_marker }`. A delete marker is not a file version and is left out. No answer or error holds a key value, a
   signature, the endpoint or the bucket. A refused key (401 or 403) stops with words that say the vault's key is not current.

## Files

| File | Purpose |
|------|---------|
| `do-work/list-file-versions.ts` | `listFileVersions(input, { store })`: checks the store and prefix, signs and sends one GET, `parseVersions` |
| `what-this-tool-does-and-how-to-run-it.json` | The row `tool:list-a-stores-file-versions` (kind `container`, the store's five values on descriptors 3 to 7) |
| `kits/list-a-stores-file-versions.json` | How a person's AI uses the tool, with a worked example |
| `test/list-file-versions.test.ts` | A made-up store that answers a signed ListObjectVersions: the versions and the request, a cut page and the next, a refused key, every refusal that sends nothing |

Run the focused check from the repository root:

```
node --test tools/list-a-stores-file-versions/test/list-file-versions.test.ts
```

The test is synthetic. A live store answering needs the store's values in the vault and the tool run through the engine.

## Dependencies

**Depends on:** `tools/read-objects-in-an-s3-store/do-work/read-objects.mjs` (`signRequest`, `endpointOrigin`); Node's `fetch` and `fs`.

**Depended on by:** `what-this-tool-does-and-how-to-run-it.json`.
