# Check share-grant approval

The door calls this tool first to find the owner's approvals role, then to read
the consent kind if the grant names someone else, and finally to ask the shared
`approval_covers` function. The final statement reuses a matching current auto
decision or records one. A later refusal prevents both. The tool owns the
queries and validates the decision source as a plain, optionally qualified
identifier before substituting it. PostgreSQL binds all remaining values.

The card belongs in the same approved tool source as the Workshop SQL runner.
It stages the wrapper and existing runner, then passes the held connection to the
runner on fd 3. The existing adapter owns connection options, statement limits,
the contained proxy and write tags. Each call mounts exactly one connection,
with the same owner admission and source approval as before.

Build the executable from the committed source for each engine release target.
Package each binary in a gzip tar archive with one top-level directory. Publish
the archives and their BLAKE3 checksums through `tool:put-an-object-in-an-s3-store`
to the existing downloads store, then read back and verify each immutable file
version. Pin those versions in the source card before projecting the card and
its generated package layout to the Workshop. The engine stages the pinned
program and Node alongside the existing SQL runner.

Run the tool's tests with `cargo test --locked --manifest-path tools/check-share-grant-approval/Cargo.toml`.
To also run the parity test, provide a disposable PostgreSQL container in
`AUTO_KEEP_TEST_POSTGRES_CONTAINER` and its loopback host port in
`AUTO_KEEP_TEST_POSTGRES_PORT`. Point `AUTO_KEEP_TEST_SQL_RUNNER` to the
Workshop's `tools/run-sql-in-my-database/do-work/run-sql.mjs` with its dependencies
available. Add `-- --include-ignored` to the test command. The test installs the
shared rule into separate test databases, runs the original queries and the new
tool on the same inputs, and checks their answers and written decisions.
