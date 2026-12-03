# tools/choose-a-tool-for-a-step/

A workflow step says what it has and what it must end up with (footage in, transcripts out, commercial work), and this answers the tools whose cards fit, best first, each with its licence and commercial-use facts and why it ranked where it did. No tool is named in the step: it names kinds, in the words of the owner's where_each_kind_lives map, and every tool card that states a `capability` (`does`, `takes`, `makes`) is read for who takes and makes them.

## Files

| File | Purpose |
|------|---------|
| `do-work/choose.mjs` | Reads every `tools/*/what-this-tool-does-and-how-to-run-it.json` row that states a capability and answers one request. Run it with the request on stdin; the last line is `{ result }` or `{ error }`. |
| `test/choose.test.mjs` | The rules on made-up rows, and four real steps of workflow:make-one-piece-of-content-from-audience-to-publish and its parts (footage to transcripts, a web address to footage, footage and graphics to a render, a music track to a music track) read against the real cards. |
| `kits/choose-a-tool-for-a-step.json` | How an AI uses it. |
| `what-this-tool-does-and-how-to-run-it.json` | The tool's row. |

## Key Types / Functions

| Type / Function | Signature / Shape | Role |
|---|---|---|
| `readCards` | `(root) => row[]` | Every card row under `root/tools` that states a capability; a row without one is skipped, never guessed. |
| `chooseTools` | `(rows, { makes, takes?, commercial?, words?, limit? }) => { chosen, more, left_out }` | A tool fits when it makes every kind asked for and takes at least one kind the step has. With `commercial: true` a tool whose `commercial_use` is `no` is left out, with its licence conditions as the reason. Order: fewest extra kinds made, most of what the step has taken, most words matched in what it does, licence class (maker's own, permissive, copyleft), most recently pushed, id. |
| `commercialUse` | `(row) => 'yes' \| 'no'` | The card's own `commercial_use`, else `no` for a licence class with no right to run it for others, else `yes`. |
| `chooseForStep` | `(request, root?) => { chosen, more, left_out }` | `readCards` then `chooseTools`. |

## Usage

```sh
echo '{"takes":["footage"],"makes":["transcripts"],"commercial":true}' | node tools/choose-a-tool-for-a-step/do-work/choose.mjs
```

## Dependencies

**Depends on:** the cards of the other tool folders (today the capability is stated by `tools/tools-from-github/`; a folder that adds `capability` to its rows is chosen from with no change here).

**Depended on by:** workflow steps that need a capability rather than a named tool.
