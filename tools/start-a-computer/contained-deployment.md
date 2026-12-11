# Contained engine release execution

`tool:apply-a-computer-row` exposes the existing computer-row owner as a contained operation. Its `plan`, `inspect` and `apply` operations have different evidence:

| Operation | Evidence | Effects |
| --- | --- | --- |
| `plan` | Current row, exact edit preconditions, engine scope and actual renderer ancestry | None; it does not take a hold, render files, perform SSH preflight or start a probe |
| `inspect` | Current declared slots, running process identity, resident executable bytes, public resource metadata, unchanged row and site setting across observation | None |
| `apply` | Canonical advisory hold, immutable prebuilt preparation, two preflights, row CAS, canonical engine result and a measured public probe window | The exact engine release admitted by the canonical owner |
| `contract` | Installed operation description | None; no credential or Files input is needed |

Use `inspect` to verify a repair that is already deployed. It never stages executable bytes, changes a row or switches a slot. A stale expected incumbent can produce `matches:false` with the actual slot observations; inspect again with the observed identity after checking that the row remains current.

## One owner, separate credentials

The database coordinator mounts only the existing database connection on descriptor 3. It invokes the unchanged `applyARow`, `sqlRowStore` and `holdComputerRow` functions. The canonical hold stays on a PostgreSQL session owned by that one process, so ending the process releases the lock. It is not placed in a separately kept RPC session.

The fixed SSH worker mounts only the existing SSH key. It independently reconstructs the renderer request from the raw protected rows and their site setting, using the canonical `engineScopeForEdit` and `readRequest`. It does not accept a command, SQL statement, script, program path, account context or credential value. It uses `administrationArguments`: pinned known_hosts, a single held identity, no agent, no password, strict host-key checking and the native CONNECT proxy.

Before **every SSH command in prepare, preflight and apply**, the worker calls the fixed DB-only `tool:verify-a-computer-row-hold`. That separate process must freshly observe the actual exclusive canonical advisory lock, its unpredictable holder nonce, the exact current computer-row identity and the exact site-setting identity. Before the row CAS it expects the original row; during apply it expects the edited row. Each observation has its own request key and a deadline of at most ten seconds. It observes a lock; it does not grant a lease, take a second lock, or fence arbitrary writers outside the existing owner.

The public probe mounts no credential. It executes the canonical `probe-while-applying.mjs` through the native public-read proxy. Startup requires an actual completed clean response. Stop returns the same process's measured totals. A replacement process refuses to report a predecessor's samples.

The database and SSH host policies are unchanged. They do not need any common host. No process receives both secret values.

## Source and executable delivery

First run `tool:prepare-a-computer-renderer` directly under the normal original-owner admission, with two full commits:

```json
{
  "renderer_commit": "cd412189c5a1a2720305752170beaf90f79e57fe",
  "baseline_commit": "<the current row's full runs.rendered_from_workshop commit>"
}
```

The fixed no-secret preparer fetches only the public Workshop repository. It fetches complete history, verifies the exact refs and actual Git ancestry, rejects shallow history, and creates a self-contained Git bundle. Native `invoke.outputs` keeps the file and returns `files.source_bundle.identity`. Its BLAKE3 must equal the preparer's `source_identity`.

The bundle is delivery evidence, not code approval. `read-data/contained-renderers.json`, part of the installed engine-sealed owner source, names the executable renderer revisions allowed to run. Every authority checks that allowlist before unpacking or importing code. A caller cannot approve another revision by constructing a Git bundle, supplying another digest or changing a request field. A new executable renderer requires a reviewed owner-source change.

Use the returned immutable identity in **both** `source_bundle` and `source_identity`. The coordinator gets a native private read-only file through its `namespace-file` schema. Each worker/probe session independently gets its own file. Each process recomputes BLAKE3, verifies Git objects and full bundle prerequisites in an empty repository, verifies exact commit refs and proves actual ancestry without network access. No process forwards its local file path to another authority.

For `apply`, provide `artifact` and `artifact_identity` as the same immutable Files identity. The coordinator passes that identity without materializing executable bytes. Only the SSH worker materializes and verifies the artifact, then puts it in the canonical prebuilt store under the exact BLAKE3 name. The edited row must name those exact bytes.

Each source bundle and executable is limited to 512 MiB. Source preparation has a fifteen-minute native limit. A large or incomplete repository is refused; no shallow or guessed ancestry is substituted. Only source preparation needs `git-remote-https`. Other authorities use offline Git builtins. The fixed program declarations select an installed Git implementation and its HTTPS companion, plus the installed SSH/nc binaries where needed. Availability must be checked on the chosen executor; these declarations do not claim universal pinned binary portability.

## Pin-in-repository check here

Every plan and apply refuses a unit whose pinned commit is not in the repository its row names (`checkPinsAreTheirRepositories`). The direct program keeps a commits-only copy of each repository and fetches to refresh it. The contained owner declares `may_reach: []`, so it cannot fetch and keeps no copy between runs. It shows a pin in one of two ways (`membershipFrom` in `do-work/contained-row-owner.mjs`):

- **A Workshop pin** from the source bundle it was given: a commit the bundle's renderer descends from. A Workshop commit the bundle lacks answers "could not be read", which the check refuses by name.
- **Any other repository's pin** (trillion-x, trillion-rust) from the engine archive kept for it. Chosen Dec 8 2026 (dec8-a20): `tool:build-a-linux-engine-archive` builds an archive only from a commit on the named repository's main, and its workflow keeps one `engine_archives` row (repository, commit, binary_blake3) per archive, in the same database as the computer rows this owner already reads. The pin passes when a row with status `kept` matches the unit's `source.repository`, `source.commit` and `source.prebuilt.blake3`. The bytes are hashed by the SSH worker: it materializes the artifact, checks its BLAKE3 (`verifiedFile`) and refuses an artifact that is not the edited row's `prebuilt.blake3`, so the coordinator does not hash them a second time. A commit with no kept archive row (a failed build counts as none) is refused in words naming the repository and commit; a matching commit pinned with another BLAKE3, or with no prebuilt program, is refused in words naming both BLAKE3s.

The owner always reads its row database, so no list of archive identities is handed in with the request. The direct program (`apply-a-computer-row.mjs --plan`, on a computer that can fetch) keeps reading repository history.

## Inspect input

Read the current infrastructure row and its actual incumbent identity first. Use the existing credential **names**, the public pinned SSH host key, the source bundle receipt, and the exact row baseline:

```json
{
  "operation": "inspect",
  "credential_name": "example-row-connection",
  "ssh_credential_name": "example-ssh-key",
  "host": {
    "ssh_port": 22,
    "admin_user": "root",
    "host_key": "ssh-ed25519 <the observed pinned public host key>"
  },
  "source_bundle": "1f:<the returned source bundle identity>",
  "source_identity": "1f:<the same source bundle identity>",
  "renderer_commit": "cd412189c5a1a2720305752170beaf90f79e57fe",
  "baseline_commit": "<the current whole-render commit>",
  "request": {
    "computer": "example-box",
    "workshop_commit": "cd412189c5a1a2720305752170beaf90f79e57fe",
    "edits": [],
    "scope": {
      "kind": "engine-slot",
      "unit": "example-engine.service",
      "incumbent": {
        "unit": "example-engine-a.service",
        "pid": 123,
        "invocation": "<the actual 32-hex systemd invocation ID>"
      }
    }
  }
}
```

The placeholders are not runnable values. The computer address comes only from the actual row; the request cannot redirect it. For a new authorized release, `apply` uses the canonical request's exact `from`/`to` edits for the selected unit's source commit and prebuilt BLAKE3. It accepts no changes to unrelated fields or the whole-render pin.

## Native session transport and lifetimes

SSH and probe helpers use the deployed native bounded calls-session mechanism, `keep_open:false`. The native session starter retains the original account/actor admission; the adapter never constructs or replaces that context. This permits original-owner namespace-file placement at startup without granting general Files rights to the DB coordinator.

All immutable source, host, snapshot and identity fields participate in `session.runs.start_on`. The worker's raw row snapshots and site setting use the native `request_file` mechanism, so they are not placed in one operating-system argv string. The later phase call is bound to the original immutable snapshot object. Nested phase inputs larger than 950,000 JSON bytes are refused before launch, under the deployed native wire bound.

An absolute twelve-minute deadline is generated once by the coordinator and survives session/process restart. Native process limits and application cleanup both bound helper lifetime. Phase calls are serialized and remembered by immutable call ID; rebinding a call ID is refused and a failed or uncertain phase is not executed again under that same ID. A worker must retain the exact preparation receipt it generated before preflight/apply. A replacement worker cannot continue an old apply without its own required state. Unknown outcomes preserve the canonical readback requirement.

## Verification and adoption

The tests exercise real Git bundles and immutable-byte failures, canonical dry-run/apply/rollback ordering, unknown outcome preservation, fixed live-lock queries, row/site binding, phase replay, stale deadlines, probe cancellation, and the declared process package layouts. Descriptor contract samples mount no credentials. Their synthetic source-preparation Git stand-in tests process output selection only; the separate real-Git tests verify bundle and ancestry behavior.

Native acceptance proceeds through the five `contract`/sample-capable rows as appropriate, an actual standalone source preparation, `plan` for proposed edits, and `inspect` of the already-running engine. It does not require applying the completed release again. Source registration remains with the existing source owner and its exact expected-current checks; this adapter neither places source nor changes native account permissions.

The canonical apply and hold bytes are checked against their reviewed Git blobs in the tests. Installation on an older approved Workshop copy must compare the runtime closure and transplant only the exact required reviewed files. It must preserve unrelated newer local source and dependencies.

## Each contained card's package closure is the one the engine lays (Dec 9 2026, dec8-e1b)

The engine lays a row from the Workshop's `package-files.json`, which `test-helpers/write-package-files.mjs` makes from what each
row's files import; `test/contained-cards.test.mjs` holds each contained card's `package_files` equal to that entry, so a closure
that grows is reviewed in the card. `tool:prepare-a-computer-renderer` lays only the three files its program runs
(`do-work/prepare-contained-source.mjs`, `do-work/contained-source.mjs`, `read-data/contained-renderers.json`), not the whole
`do-work` folder, whose other programs had grown its closure by nine packages it never loads. The four cards that lay `do-work`
whole now list the packages the folder reaches since Dec 9 (`running-programs` through `move-a-workshop-place.mjs`,
`browse-and-upload-my-files` through `records-door/read-data/whole-file.mjs`, and the run-sql files). `test/contained-owner.test.mjs`
pins the reviewed bytes of `apply-a-computer-row.mjs` as of b6cdbe6cd and 072a19fbe.
