# Deploy the Files front

One computer tool, `tool:deploy-the-files-front`: puts the Files front Worker on the person's Cloudflare account and turns on
its workers.dev address. The Files program (`tools/live-namespace`) can then send its byte store range reads through it
(`settings.json` `files_front`, `src/account_files/front.rs`). Why: Backblaze B2 is in the Bandwidth Alliance, so it does not
bill bytes it sends to Cloudflare, and a range read through the Worker costs no download fee.

## How a read goes through the Worker

1. **The reader presigns.** live-namespace signs one GET of the object as a SigV4 query-string URL
   (`X-Amz-Expires` at most 60) with the vault's day key, so the secret never leaves the vault. The range is not signed.
2. **The Worker checks.** `do-work/worker.mjs` takes the URL from the `files-url` header and the range from `range`. Before any
   fetch it refuses:
   - another method;
   - a URL that is not in its one canonical https form;
   - a URL whose origin or bucket does not hash to the pins it was deployed with (`STORE_ORIGIN_SHA256`, `BUCKET_SHA256`);
   - a URL that is not presigned for at most a minute;
   - anything but one range `bytes=a-b` of at most `MOST_RANGE_BYTES`.

   It holds no key and no store value, only their SHA-256.
3. **The store answers.** The Worker fetches the URL with the range and never follows a redirect. A 206 is streamed back as it
   comes, with its length, range, type, etag and last-modified headers. A 200 (the whole object) is cancelled unread and
   answered 502. Any other answer is passed back with at most 16 KiB of its body: an expired URL gets B2's 401
   `UnauthorizedAccess` "Request has expired", and a changed URL gets 403 `SignatureDoesNotMatch`.

## Deploy

The pins are made on the computer that holds the values, one held read each. The values never go to Cloudflare: they are bound
to the store's own hosts.

```
read-a-held-value.sh read files-store-endpoint | node do-work/deploy.mjs pin origin
read-a-held-value.sh read files-store-bucket | node do-work/deploy.mjs pin name
read-a-held-value.sh read cloudflare-api-token | node do-work/deploy.mjs '{"input":{"store_origin_sha256":"…","bucket_sha256":"…"}}'
```

Run by the engine, the input comes on stdin and the token on descriptor 3. The answer is
`{account_id, name, address, most_range_bytes}`. `address` is live-namespace `settings.json` `files_front.endpoint`.

## Files

| File | Purpose |
|------|---------|
| `do-work/worker.mjs` | The Worker: `storeUrl` and `askedRange` (the refusals) and `answer` (one request) |
| `do-work/deploy.mjs` | `deploy` (upload, workers.dev address on, address answered) and `pin` (the SHA-256 of one held value) |
| `do-work/settings.json` | The Worker's script name, compatibility date, largest range and Cloudflare's API root |
| `what-this-tool-does-and-how-to-run-it.json` | The row `tool:deploy-the-files-front` (kind `computer`, key `cloudflare-api-token` on descriptor 3) |
| `test/worker.test.mjs` | The Worker with a stand-in store: a 16-byte 206 streamed back, store refusals passed back, every refusal before a fetch |
| `test/deploy.test.mjs` | The deploy with a stand-in Cloudflare API: the calls and their order, the bindings, refusals that never show the token |

Run the focused check from this folder:

```
node --test test/*.test.mjs
```

## Live (Dec 2 2026)

Deployed at 3:12 PM CST to the person's account (`https://files-front.<their workers.dev subdomain>/`). Proved at 3:15 PM CST against the real bucket with
16-byte ranges:
- a range answered 206 with 16 bytes;
- an expired URL answered 401 (the store's own code for "Request has expired");
- a changed signature or key answered 403;
- another host (example.com, another B2 region) and another bucket on the same store were refused 403 with no fetch.

At 3:32 PM CST, live-namespace's own road, with the switch in its state folder, read 16 bytes through the Worker.
