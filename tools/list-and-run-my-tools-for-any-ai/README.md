# tools/list-and-run-my-tools-for-any-ai/

List and run Trillion's tools for any AI app over the standard tool protocol, locally or on the hosted web address.

The save, publish and unpublish tools have their rows in `what-this-tool-does-and-how-to-run-it.json`. `do-work/delete-tool.mjs` (deleteTool) has no tool row yet, so it is not exposed as a tool; the same holds for `do-work/publish-screen-rows.mjs` (publishScreenRows). Its old source is held, byte for byte, in `source-baselines/` (`tools.mjs.held`, the old 82-tool MCP list and run file, and `tools-batch.test.mjs.held`). `moved-from.json` names the tag and the old paths. Wiring it means adapting those bytes into this tool's own do-work/ and read-data/ parts, in a commit that names `moved-from.json`.

## Copy a privately saved tool into a project

The account owner can run `do-work/export-saved-tool-from-database.mjs` with the database connection on descriptor 3 through the
held-connection reader. The command uses the Postgres dependency from `tools/run-sql-in-my-database`. Give it a JSON
object on stdin with `tool_id`, the full `fingerprint` from the save, and `tools_folder`, an existing folder of tools
inside the destination project. The command writes the current card and verified archive files into a new folder named
for the tool, then reports the BLAKE3 identity of that folder. The saved row remains available in the database.
The account owner keeps the project as a place through the existing `tools:place` call when ready to run the tool.

### Export from another database computer

`tool:export-saved-tool` uses the same exporter without mounting the database credential on the
target computer. Read the current non-deleted saved row at its database owner and give the tool
`tool_id`, `descriptor`, `fingerprint`, `bytes_base64` (the exact saved archive), and `status` if present.
Grant `change-a-folder` to the existing private place's folder of tools. The tool verifies the archive
fingerprint, refuses an existing destination, preserves member bytes and executable modes, and
returns the placed folder manifest. The descriptor is supplied separately from the archive fingerprint;
the resulting folder manifest covers both.

An already registered place can expose the new tool through its ordinary catalog scan. Its runtime
pins and packages must be present; use explicit JSON stdin and a result contract when needed.
Use the normal owner placement/sealing operation for a new place or privileged code changes.
Independently list and run the tool before claiming it works. Export does not publish a marketplace
listing, grant any new credentials, or certify an arbitrary descriptor's execution.
