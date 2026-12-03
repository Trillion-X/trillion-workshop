# tools/tools-from-github/

Open-source repositories on GitHub offered as tools: when an AI asks Trillion for a job (captions, transcription, a cutout), it finds the repository here, and Trillion hands back how to get it and run it on the person's own computer. Trillion runs none of this code.

## Files

| File | Purpose |
|------|---------|
| `sources.json` | One row per repository: `repo`, the `job` it does, `install` and `run` commands (`{input}` and `{output}` stand for the person's files), what it `needs`, the `capability` it offers (`does`, and the kinds it `takes` and `makes`, in the words of the owner's where_each_kind_lives map, so a workflow step that needs a capability chooses a tool by that fact), the `conditions` a person must keep (each clause quoted from the repository's own licence text, written to the row as `licence_conditions`), `commercial_use` (`no` when the repository's licence or its model weights forbid commercial work; absent means the licence class decides, and tool:choose-a-tool-for-a-step reads it), and, when GitHub names no licence, which licence file to read and what it must say. Edit this to add a repository. |
| `read-pickable-rows.mjs` | Reads the named styles and recipes two repositories publish (their own files, at a named commit) and prints one reference row for each, naming the tool row that renders it and the licence condition with the clause quoted. Reference only: no guide text is copied. `--count` says how many each gives. |
| `index-github-tools.mjs` | Reads each repository's licence, description and activity from GitHub and writes `what-this-tool-does-and-how-to-run-it.json`. `--check` says whether the kept rows still match GitHub. |
| `what-this-tool-does-and-how-to-run-it.json` | Made by `index-github-tools.mjs`, never by hand: one row per repository, on `placement:caller-sandbox`, with where and when each fact was read. |
| `test/index-github-tools.test.mjs` | Every source became one row whose licence a class lists for the person's computer; a licence is read, never guessed. |

## Key Types / Functions

| Type / Function | Signature / Shape | Role |
|---|---|---|
| `indexRow` | `(source, github, { classes, licence, read_on }) => row` | The row one repository makes. |
| `licenceOf` | `(source, github, get) => Promise<{ spdx, read_from }>` | GitHub's licence id, or the licence file's, after reading it. |
| `indexRows` | `({ sources?, get?, now? }) => Promise<row[]>` | Reads GitHub for every source. |
| `asRecords` | `(rows) => { records: [{ payload }] }` | The shape `what-this-tool-does-and-how-to-run-it.json` keeps. |

## Usage

```sh
# after adding a row to sources.json
node tools/tools-from-github/index-github-tools.mjs
node tools/tools-from-github/index-github-tools.mjs --check
```

## Dependencies

**Depends on:** GitHub's public API, and `licence-classes.json` at the top of this repository.

**Depended on by:** Trillion, which reads `what-this-tool-does-and-how-to-run-it.json` like every other folder's rows.
