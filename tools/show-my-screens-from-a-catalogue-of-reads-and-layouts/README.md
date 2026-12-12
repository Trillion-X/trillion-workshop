# tools/show-my-screens-from-a-catalogue-of-reads-and-layouts/

Show my screens from a catalogue of reads and layouts, page by page, each drawn from the facts its reads answered.

Its one tool, `tool:describe-a-screen-from-its-reads` (`do-work/describe-a-screen-from-its-reads.mjs`, words in `do-work/describe-a-screen-from-its-reads.json`), is the generic screen host: a page asks for a screen by its name through tools:run as the signed-in person (decision dec8-d6-screen-reads-20261210, Dec 10 2026; the retired route `GET /work/api/screens/<id>` is gone), and it finds the screen's row `tool:<name>` in `records/marketplace-screens.json`, runs that screen's reads in order as nested tools:run calls of their owners for the caller's own account (the row fills the account from the run's task, never the input; a read's input may bind what an earlier read answered, so Progress hands `tool:see-my-decisions`' answer to `tool:read-progress` as its `screen`), draws the layout's formula-engine bindings over what they answered and narrows it to `show_section` and `show_row`. Every guide screen (tools/screens/web/src/workspace/guide-screens.tsx) reads through it. `tool:get-started` (one read, `tool:read-setup`) is back in the catalogue, from the tag below, because its guide offer still exists; `tool:business` (one read, `tool:read-business`) is back too, its product name changed to plain words and its Open Connections button opening the connections page by its address `/connections`, and `tool:look` stays retired onto `tool:read-pane-and-feel-settings` (tools/arrange-screens-in-panes). A catalogue read with no owner today fails its screen with that read's own words; which owner takes each read is on calendar task dec8-d6.

Before those rows it had none. Its old Trillion files are in `from-an-older-version/`: the bytes of tag `old-trillion-before-worker-retire`, under their old paths. `from-an-older-version/README.md` says which load here and which are held until what they import is here. Wiring them into a row is adapting them, in a commit that names `moved-from.json`.

## Files

| File | Purpose |
|------|---------|
| `do-work/describe-a-screen-from-its-reads.mjs` | `describeAScreenFromItsReads`: the generic screen host (tool:describe-a-screen-from-its-reads), a one to one port of the older screen host, layout walker and narrowed screen. |
| `do-work/describe-a-screen-from-its-reads.json` | Its words: the tool prefix, the reads kind, the narrowed screen's Show all, and the refusals. |
| `records/marketplace-screens.json` | The catalogue: each screen's reads and layout. |
| `test/describe-a-screen-from-its-reads.test.mjs` | The walker, the narrowing, AI apps & keys, Get started, Progress (two reads chained) and Business drawn over made-up reads, the refusals, and the row's reads and caller account. |
| `web/src/pursuit-detail-screen.mjs` | `pursuitFacts`: one pursuit opened on Progress (`tool:progress`): the pursuit, the pursuits above and inside it, the setups saved with it and who it is shared with. Moved byte for byte from the web client (`moved-from.json`). |
| `moved-from.json` | The receipt of the move: each moved file's source path and commit and the identity of its bytes there and here. |
