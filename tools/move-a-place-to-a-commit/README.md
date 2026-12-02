# tools/move-a-place-to-a-commit/

A place is the git checkout an account's tools run from (the engine's `tool-places/LABEL.json` names it by its folder). Moving it to a commit is one workflow, `workflow:move-a-place-to-a-commit` (a row of the pursuit's `workflow_recipes`): the place's owner says go, the place fetches and checks out the commit (with the pin-move setting the place's ref guard asks for), every package the commit pins is laid into the place's own `node_modules`, the engine keeps the place with `tools:place`, and a readback checks all three.

This folder holds the one program that step needs: laying the packages. With them laid, a program run straight from the place (a plain process, no engine) imports what its tools import, the same files an engine run of the same tool is given.

## Laying a place's packages

```
node tools/move-a-place-to-a-commit/do-work/lay-pinned-packages.mjs PLACE [--kept FOLDER] [--dry]
```

Every `node_modules/...` key of the place's own `pinned-files.json` is laid at `PLACE/KEY` (a nested key inside its parent), checked first:

- A package already laid at its pin (the `.pinned.json` beside it names the same BLAKE3) is left.
- With `--kept FOLDER` (an engine's `tool-packages` folder), a package the engine keeps at `FOLDER/BLAKE3` is checked file by file against that folder's `.program.json` listing and cloned (an APFS clone where the disk makes one), never linked.
- Any other package is fetched from its pin's `fetch.any` address, checked against its BLAKE3 and unpacked with its top folder left out. Modes are set the way the engine sets them: 0755 for a file that runs, else 0644.
- `@noble/hashes`, which the BLAKE3 owner (`tools/content-identity`) needs, is laid first, checked against the SHA-512 the place's `package-lock.json` gives it and then against its BLAKE3 pin.
- A package this program laid that nothing pins any more is removed. A folder it did not lay is never touched.

It prints `{ laid: { kept, fetch }, kept_as_is, removed, refused }` and exits 1 when any package is refused. `--dry` says what it would lay and from where, and writes nothing. Pins that are not npm packages (Python wheels, model files) are left to the engine, which places them in each run's own folder.

When the pinned place has the Workshop page builder, the command then builds the local browser files from that same checkout. Each tool's `invoke.pages` declares its own `show` folder. The command stages the build before replacing each tool's reserved `show/built` folder and reports where it kept the previous generated files. The HTML and shared styles stay in the tools that own them.

## Files

| File | What it is |
|---|---|
| `do-work/lay-pinned-packages.mjs` | `pinnedPackages`, `sourceOf`, `laidKeys`, `layPinnedPackages`, and the command line |
| `test/lay-pinned-packages.test.mjs` | Laid from a kept folder and from archives, parents first; a second run lays nothing; a wrong archive is refused by name; an unpinned package is removed; the bootstrap package is checked by the lockfile |

## Dependencies

**Depends on:** `tools/content-identity` (BLAKE3), the place's own `pinned-files.json` and `package-lock.json`, and `tar`.
