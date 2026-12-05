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

## Prove expected objects are currently available

The existing read-only tool accepts an optional `verify` projection. It checks expected keys and byte lengths against
**current** `ListObjectsV2` results, rather than historical versions, and returns only counts, manifest indexes and numeric
length discrepancies. No store label, prefix, key, bucket, provider cursor or raw service error is returned.

Keep the manifest with the request. Sort its unique keys by UTF-8 bytes, use one common nonempty prefix, and call:

```json
{
  "store": "example-store",
  "prefix": "archive/chunks/",
  "max_keys": 1000,
  "verify": {
    "expected": [
      { "key": "archive/chunks/a", "bytes": 7 },
      { "key": "archive/chunks/b", "bytes": 11 }
    ],
    "max_pages": 16
  }
}
```

The tool sends signed GET requests only. It walks ordered current-object pages internally, keeping continuation tokens inside
that process. An older version cannot prove current key availability. An expected key is missing only after an ordered page
passes it or the provider says the listing ended.

The result's `checked_from` and `checked_to` delimit a half-open range of manifest indexes checked by **this call**.
`matched_objects` counts exact key/length matches. `missing_indexes` identifies absent keys in that range, and `mismatches`
identifies present objects with another length as `{index, expected_bytes, actual_bytes}`. Unchecked indexes are not missing.
`complete` means the checked range reached the manifest's end; it does not prove earlier ranges when `start_index` was nonzero.

When `complete` is false, resume with the **same manifest** and `verify.start_index` equal to `next_index`. The next call uses
an S3 `start-after` lower bound derived only from caller-supplied keys. It never returns, encodes or reconstructs a protected
provider cursor. Combine checked ranges without gaps and inspect missing/mismatched counts before claiming full key/length
coverage. If `progress_made` is false, use a more specific caller-known prefix/manifest or increase the page bound.

One call accepts at most 20,000 expected objects, 2 MiB of key text and a safe-integer total expected length. It reads at most
64 pages (16 by default), at most 1,000 objects per page and at most 4 MiB per response. Its four-minute internal wall budget
fits inside the row's five-minute run limit. Pages must be ordered, URL encoded, inside the requested prefix and have valid
sizes and pagination. Malformed responses, access refusals, repeated cursors and incomplete reads cannot become proof.

This observes current key existence and byte length. It does not download or hash every stored object, and separate pages are
not an atomic snapshot. Content hashes and any source-deletion decision need their own evidence.

### Why the projection omits provider names

The full listing echoes the prefix and keys. A mounted metadata value, such as a bucket name, can also occur in those keys.
The runtime's whole-output filter can then withhold the listing before JSON parsing. A synthetic test reproduces that
collision using made-up values; it does not establish the cause of a particular live failure or read a held value.

The projection performs the comparison inside the same authorized run and reports only bounded evidence. Credential mounts,
host restrictions and output redaction remain unchanged. No deletion tool is invoked or modified.

The paging and ordering contracts are documented by
[Backblaze ListObjectsV2](https://www.backblaze.com/apidocs/s3-list-objects-v2) and
[Amazon S3 ListObjectsV2](https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjectsV2.html).
The projection requires the ordinary ordered S3 listing contract and refuses unordered results.

## Files

| File | Purpose |
|------|---------|
| `do-work/list-file-versions.ts` | `listFileVersions(input, { store })`: checks the store and prefix, signs and sends one GET, `parseVersions` |
| `do-work/verify-stored-objects.ts` | Bounded current-object inventory comparison returning only manifest indexes and numeric evidence |
| `what-this-tool-does-and-how-to-run-it.json` | The row `tool:list-a-stores-file-versions` (kind `container`, the store's five values on descriptors 3 to 7) |
| `kits/list-a-stores-file-versions.json` | How a person's AI uses the tool, with a worked example |
| `test/list-file-versions.test.ts` | A made-up store that answers a signed ListObjectVersions: the versions and the request, a cut page and the next, a refused key, every refusal that sends nothing |
| `test/verify-stored-objects.test.ts` | Ordered pages, exact lengths, missing versus unchecked ranges, resumption, malformed responses, protected-value collision and actual stdin/FD dispatch |

Run the focused check from the repository root:

```
node --test tools/list-a-stores-file-versions/test/*.test.ts
```

The tests and row samples are synthetic. A live store answering needs the store's values in the vault and the tool run through the engine.

The exact-commit check file `checks/expected-objects.json` declares only `npm ci` and `npm test`. Run the repository's full check before a pull request; publishing a branch or merging source is not account registration or deployment.

## Dependencies

**Depends on:** `tools/read-objects-in-an-s3-store/do-work/read-objects.mjs` (`signRequest`, `endpointOrigin`); Node's `fetch` and `fs`.

**Depended on by:** `what-this-tool-does-and-how-to-run-it.json`.
