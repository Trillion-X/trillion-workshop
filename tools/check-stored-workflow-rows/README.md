# Check every stored workflow row with the workflow engine

`tool:check-stored-workflow-rows` reads every workflow row a person keeps, in every database their computers hold a connection for. It judges each row with the workflow engine's own code and answers pass or fail for every row, with the engine's words for each refusal.

Why: Workshop 50e2ca14dc (11:11 AM CST Nov 21 2026) added a workflow-core rule: two edges may not join the same pair of steps. The stored row `workflow:send-the-link-to-each-keyword-commenter` joined `send` to `mark` twice in its `uses[0]`. It failed at run time for 8 days, and no one was told. On Nov 29 2026 the reverse happened: a stored row used a binding (`vars`) that the running engine did not know yet. A rule change must be checked against the rows it will meet, both before and after the change.

## What it does

| Part | How |
|------|-----|
| The validator | `wf check`, the native program built from trillion-rust `tools/workflow-host`. It walks a definition the way `wf woken` (`tool:run-a-workflow`) walks every run, with a door that answers no step, so nothing here decides what is valid. `judge_with` names each judge: `{label, wf}`, where `wf` is an absolute path to a wf program (a computer's placed wf) or `{repo, commit}` / `{repo, ref}` of a trillion-rust repository. That wf is built once per commit into `keep_folder/wf/COMMIT/` by that commit's own `tools/workflow-host/build-wf.sh` and never built again while it is there. A wf's identity is the BLAKE3 of its bytes, so two labels naming the same bytes are judged once. A Workshop commit (`repo` and `commit`, `ref` or `place_folder`) is named only for `answer_paths`, which reads the cards at it. |
| Reading | For each computer (`computers: [{pin}]`), its held `-connection` names come from `secrets:names`. Each connection is read through `tool:run-sql-in-my-database`, read only (`then: rollback`), always pinned, `width` at a time (the input's `width`, else 6; the stored daily row says 8), and the listing, the saving of refusals and the reading of definitions all keep that width. A database is one place: (the server's `system_identifier` from `pg_control_system()`, database name), as the database itself says, so two roads to one server by different addresses are one place; where the identifier cannot be read, (server address, port, database name). A place reached by several roads is read once, from the first road whose login may read `workflow_recipes`, unless a later such road answered its listing in under half the time: then that quicker road reads it (one database was two places by two addresses on Dec 4 2026, and the slow road made a full run pass its 30 minutes; one place on the quick road ran in 460 s). |
| Speed | The listing reads only `(recipe, md5(definition::text), length, wire)`, in keyset pages by recipe. A definition is fetched only when its md5 is not kept yet. Every answer stays under one door message: pages are cut by a byte budget (300,000 bytes, a third of the 1,114,112 a message may carry, since a run-sql session answers its rows twice) measured from the rows' own JSON size, never by a count of rows, and a definition over the budget is read in slices of 50,000 characters and checked against its md5. A row whose md5 is gone by its fetch (it changed after its listing) is listed again by its recipe and judged as it is now. Judgements are kept by (BLAKE3 of the wf, BLAKE3 of the judging file, md5). With `roads_kept_hours`, a run reads only the road of each database that held rows at the last full listing. |
| A row's judgement | The row's definition is started as a run is handed one. It is named from its recipe when it holds no id or name, as the engine names a row it reads. `wf check` walks its uses, decodes every definition and compiles the first one. Then each workflow in its uses, at any depth, is started once on its own, because the engine compiles a used workflow only when a step reaches it. A workflow kept switched off (`is_active: false`) is judged as it would be switched on, and the answer says `switched_off`. |
| Pass or fail | A start `wf check` refuses (exit 1, no `result`) fails the row. Its `error` is the engine's words, for example `InvalidWorkflow { reason: "Two edges join step 'send' to step 'mark'" }`. A start that walks passes, and so does one whose walk fails at a step (a run-time answer, not the definition). Anything else, such as no JSON, a crash or a time-out, stops the check with `error`, so no row is read as passing when no wf judged it. |

It answers:
- `judged_by`, with each judge's label, its wf's BLAKE3 (`wf_blake3`), where that wf came from (`wf`: its path or its trillion-rust commit) and its Workshop `commit` when one is named;
- `places`, each with its roads, row count, failing count and `no_rows` when it holds no readable table;
- `unread`, every connection it could not read, with why;
- `rows`, every row with `pass` or `fails` by label (left out with `only_failing`);
- `passing` and `failing`;
- `seconds`.

Instead of reading, `rows: [{place, recipe, definition}]` judges the given definitions.

## Checking named rows (`recipes`)

`recipes: ["workflow:the-row"]` lists, fetches and judges only the rows it names. The database filters each listing page and each fetch by md5, so a check of one stored row costs that row's read, not the table's.

Why: on Dec 9 2026 (9:24 AM CST) the check of the stored `workflow:reach-check-from-elestio` never answered. Its attempts ran past their time limit (the last, reference `reach-check-stored-row-9am-2`, was stopped after 159 s). `wf check` judges that row, with its 8 kind steps, in about 10 ms, so the steps were never the cost. The cost was the read of the whole database it lives in: 15,576 rows and 52 MB. Cold, that is about 15 listing pages (the listing runs one page after another, each taking 5 to 15 s through `tools:run` at Elestio, because every page computes md5 and JSON size over all rows after its cursor) and then about 175 fetches by md5 at 300,000 bytes each, before one row is judged. A longer limit would only have waited for a read the question does not need.

With `recipes`:
- The kept roads (`roads.json`) are neither read nor written, because a database with no named row would drop out of them. So `roads_kept_hours` is refused beside it.
- `connections` still names which databases to look in; without it every held connection of each computer is listed first.
- `save_triggers` saves only the named rows, since it saves the rows the listing found.

## The database's own save-time rules (`save_triggers: true`)

A database keeps rules for `workflow_recipes` as BEFORE INSERT / UPDATE triggers (one edge per pair of steps, one start step, an edge reads only its step's own answer, the native graph, the words-go-out voice step, an operator that fits its field). They run when a row is saved, so a row kept before a trigger was made fails the next time anyone saves it. With `save_triggers`, each stored row of each place is saved again as a new row (same columns, recipe `save-check/` + its recipe), each in its own savepoint of a call that always ends in a rollback. A row the triggers refuse fails under the label `the database save triggers`, with the database's own words (the copy's name is put back to the row's). The place answers `save_triggers: {road, judged, refused, unjudged, not_judged?}`.

- It never commits: the one call it makes is the read call, always `then: rollback`; the copies and the row-change notes the AFTER trigger would write are undone with it.
- It saves a new row, not the row over itself, because triggers such as the words-go-out rule and the one-edge-per-pair rule let a fault stand when the old row held it too: a no-change update would pass every row that was already wrong.
- A road whose login may not insert judges nothing; the place's next road is tried, and a place no road may insert into answers `not_judged` with each road's words, never a pass. A copy refused for its own unique key is listed under `unjudged`, not as a refusal.
- The census of the Rust workflow compiler (`examples/scan_stored_definitions.rs`, trillion-rust branch engine-backlog-census 8c9814bb8) judges rows with the same compile `wf check` runs; it is not copied here. It also lists `edge_not_boolean` (an on_result/on_failure binding that ends in no comparison), which fails only when a run reaches the edge; `wf check` does not walk that far, so this tool does not report it.

## The step answer paths (`answer_paths: true`) and the definitions wakes carry (`switch_inputs: true`)

A definition can compile and still fail on every run. Its step reads another step's answer at a path that answer never holds. The engine checks this only when a run reaches the step: `binding-missing: steps.choose found nothing at output.result.chosen`.

The case behind this check (Nov 30 2026): trillion-rust 890cb9598 (Nov 25 2026) made each step's answer the tool's `result_selector` pick, so the old `{result}` wrapper went away. Elestio's wake `tool:run-a-workflow a-thing-showed-up/rows-elestio` had kept its own copy of `workflow:route-each-row-change-from-rows` in its switch input since Nov 25. That copy read `steps.choose.output.result.chosen`, but `tool:choose-the-workflows-that-fire`'s card puts `chosen` at the top level. So the wake failed about 2.6 times a minute, and no row check could see it. On the same day, 82 such reads sat in 37 row and switch copies, 54 of them on `output.result.*`.

With `answer_paths`:
- Each binding `{from: "steps", key: K, path: "output.<path>"}` is walked through the `output_schema` of the tool that step K asks. Steps are found in the whole definition and its uses, so a used workflow that reads its caller's step is judged too.
- The tools' cards are read from the Workshop commit each judge names (`git ls-tree` and one `git cat-file --batch`), so every judge names one when `answer_paths` is asked. A candidate commit is judged by its own cards; nothing here decides what a tool answers.
- A path fails at the first segment that an object schema neither lists nor admits through `additionalProperties`. It fails under the label `the step answer paths` (with ` at LABEL` when `judge_with` names more than one judge). The words name the step that reads, the step and tool it reads, the path and the missing segment.
- Left alone, never failed: a binding with `omit_if_missing: true`, a step whose asked name is chosen at run time, a tool with no card or no `output_schema` at that commit, and a schema that branches (`oneOf`, `anyOf`, `allOf`, `$ref`).

With `switch_inputs`:
- Each computer's switched-on wakes are read with `wake:list {inputs: true}`, one page at a time.
- Each definition a wake carries (its `definition`, else the first of its `definitions`) is judged, as it runs, by every judge, as a row of the place `switch:PIN` named `TOOL WAKE`.
- A computer whose wakes cannot be read is listed in `unread`, never read as holding none.
- The answer says how many were read (`switch_inputs`).

## Reach

It runs as the person (`use-this-computer-as-you`):
- their own command for engine operations, `engine_operation_command` in this computer's run-sql settings file (tools/run-sql-in-my-database, found in the OS account's own home, never $HOME; a JSON list up to the operation's name, such as `[the person's command, run-an-engine-operation]`; never an input, so an input naming `command` is refused, and never an environment variable; it holds their sign-in, so this tool holds no key);
- the system `git` and `bash`, which build a wf from a trillion-rust commit (`cargo` is then on the computer's PATH);
- `wf check`, which runs no step, reads and writes nothing and holds no secret.

`wf check`'s wake effects are never run. The only thing this tool writes is `keep_folder`.

## Who uses it

- The landing gate `push-time-stored-workflow-rows-pass-the-pushed-workflow-engine.py` (ai-command-center `.claude/hooks`). It refuses a trillion-rust push that changes the workflow engine (`tools/workflows/crates/`) while any stored row fails under the wf built from the pushed commit.
- The daily row `workflow:check-every-stored-workflow-row-every-day` (in the owner's own database). It writes one `flag` row per failing stored row.

## Source and checks

- `do-work/check-with-the-engine.mjs` finds or builds a wf and starts `wf check`.
- `do-work/read-stored-rows.mjs` reads the rows.
- `do-work/check-stored-workflow-rows.mjs` is the tool's entry.

They use Node's own `child_process` and BLAKE3 from `content-identity`.

`test/check-stored-workflow-rows.test.mjs` judges with one wf (the program named by `WF_CHECK_PROGRAM`, else the wf built beside the trillion-rust checkout; the tests are skipped, with the reason, when neither is a file). It reads rows through a stand-in command (`test/fake-op.mjs`). Its cases:
- the v16 shape is refused, naming `send` to `mark`, in the engine's words, and v17 passes;
- a step-level failure (a walk that fails at a step) passes;
- nested uses;
- top-level edges;
- text that is not JSON, null, a list, and a used workflow with no id;
- every computer's pin, with one place per database, a limited login, a database only one computer holds, a refused connection, a row changed while it is read, md5 keeping and kept roads;
- a definition longer than one page read in parts by its md5 (each part at most 50,000 characters, no page asking for it), and a long row that changes while it is read, read again by its recipe;
- a long listing in keyset pages, many small rows, and rows far over the reply limit, each answer under the limit;
- switched-off workflows;
- two labels naming one wf's bytes are judged once;
- a wf given as a relative path, or as a folder with neither commit nor ref, is refused;
- a call with no pin;
- a program that answers no JSON stops the check;
- `save_triggers`: the database's words for a refused row with the copy's name put back, a copy refused for its own unique key, a place no road may insert into, and every call ending in a rollback; and `save_triggers` with given rows is refused.
- `answer_paths`: a read the card does not hold fails, and these pass: the card's own path, an item path, `omit_if_missing`, and a tool with no card. A used workflow reading its caller's step is judged, and two judges label by name. A judge with no Workshop commit is refused.
- `switch_inputs`: inline definitions are read from every computer, page by page; switched-off wakes and wakes that read their row are left out; a computer that cannot be read is named; and `switch_inputs` with given rows is refused.

Run `node --test tools/check-stored-workflow-rows/test/check-stored-workflow-rows.test.mjs` (it needs `git` and a wf with `wf check`).

## Naming a computer's placed engine (`judge_with`)

`{label, repo, place_folder}` reads the HEAD of a computer's placed copy of the Workshop each time the check runs (the cards `answer_paths` reads), so the daily row stores no commit that goes stale when a pin moves; its `wf` is the placed wf program's path. `{label, unknown: words}` is a computer whose placed commit cannot be read (Elestio, until its engine reports it): it judges nothing and `judged_by` answers `placed_on: "unknown (words)"`.
