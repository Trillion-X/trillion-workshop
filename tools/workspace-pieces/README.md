# tools/workspace-pieces/

Src/workspace-pieces.json at the tag.

Moved here byte for byte from Trillion-X/trillion by `tools/move-code-between-trees`; `moved-from.json` names each file's source path and commit and the identity of its bytes there and here. Trillion-X/trillion imports these files from this package. The folder keeps the source tree's own paths under it, so the files import each other as they did.

## Files

| File | Purpose |
|------|---------|
| `scripts/workshop-shell-imports.mjs` | An esbuild plugin: a Workshop tool a page bundles may still import a file that stayed with the web shell, found by the homes in `workshop-shell-homes.json`. Moved byte for byte from trillion-apps `web/scripts/`. |
| `scripts/workshop-shell-homes.json` | Its DATA: each Workshop file and the shell file it still reaches, with why. |
| `scripts/build-owned-workspace-pages.mjs` | The Workshop page build. It names no tool: each tool declares what the pages need from it under `workspace_pages` in its own `part.json` (`outputs`, `page_once`, `address_aliases`, `root_files`, and the single `shell`, `page_compiler`, `stylesheet`, `browser_dependencies`; the key list is at the top of the script). It writes `compiled.json` (what each page compiled from) and `compiled-edges.json` (each import a page made into another tool's file) into the build's output, and fails when such an import reaches a file its tool does not name public and `test/imports-past-public-files.json` (`edges`, or `compiled_edges` for the ones only a build sees) does not list. |
