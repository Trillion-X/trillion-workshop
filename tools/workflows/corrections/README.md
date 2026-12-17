# Corrections to the original workflow rows

The person's `workflow_recipes` row is the source. Workshop's
`read-data/workflow-rows.mjs` reads it and gives it precedence over shipped files;
a Workshop installation does not replace it. These files retain reviewed data
corrections and their guards, rather than another copy of a personal recipe.

The gather step of `workflow:make-one-piece-checks` has three records, applied in
this order by `do-work/correct-checks-read-bindings.mjs --correction RECORD`:
- `checks-reuse-declared-files-read.json`: one declared Files allowance for probing,
  lip sync and measurement.
- `checks-accept-per-correction-files-labels.json`: the label wf releases for each
  correction of a run is the run's own.
- `checks-read-the-kept-folder-copy.json`: the cut is measured from the producer
  copy its keeper recorded (`facts.former_folder` + `facts.file_name`), verified
  by BLAKE3, instead of through Files.

All three are explained in `checks-read-bindings.md`.

`keep-a-thing-keeps-each-fact-once.json` (Dec 15 2026, standing_rule:one-writable-store-per-fact, measured by
grade_rule:one-writable-store-per-fact): the `keep` step no longer stores the caller's `identity` and `version_parent`,
`version_ref`, `version_expected`, `version_set`, `version_note` and `version_run` in the thing's facts or the version's
content facts, and a row kept again drops the copies an earlier keep left. The keep still reads all of them from its input
(route, fast-forward refusal, record ref, parent, note, set and expected); the identity lives in `things.identity` and the
version's identity, the version facts in `versions` and `ref_heads`. Known bad: the plan thing
one-history-for-everything-that-changes held facts.identity of its Dec 9 file beside its current identity. Test:
`test/keep-a-thing-keeps-each-fact-once.test.mjs` runs the three corrected expressions on a throwaway PostgreSQL. Applied by
`do-work/correct-checks-read-bindings.mjs --correction keep-a-thing-keeps-each-fact-once --database D --by ACTOR`.

`hook-can-be-said-in-his-voice-clone.json` (Dec 16 2026, the person at 10:55 AM CST: "this is not isnerting the voice clones to correct
nad create a hook"): the hook step of `workflow:make-one-piece-of-content-from-audience-to-publish` already named a line said in
the person's voice clone as a kind of hook, and the edit already says every script beat of source `voice` with
`workflow:say-a-script-in-his-own-voice`, but the hook answer's `said_by` had no value for it, so no run could choose it. `voice`
is now one optional `said_by` value, and `script#slots` refuses a chosen `voice` hook that the script does not open as a
`voice` beat. Test: `test/hook-can-be-said-in-his-voice-clone.test.mjs`. Applied by
`do-work/correct-checks-read-bindings.mjs --correction hook-can-be-said-in-his-voice-clone --database D --by ACTOR`.

`proof-sessions-read-their-accounts-from-the-owner-map.json` (Dec 16 2026, lead decision 2:55 AM CST): the proof accounts of
`workflow:keep-the-proof-sessions-signed-in` are the owner's `proof_account` things (its `where_each_kind_lives` row names table
things and writer `workflow:keep-a-thing`), no longer the Workshop file proof-accounts.json, which the check-every-screen tool
deleted in the same change. The first step, `when` (the wake starts there), reads the active rows through that map row in the
run's store; the session-end read moves to the new step `ends`; `ends`, `ask`, `keep` and `sign` are each handed the same
`accounts`. Test: `test/proof-sessions-read-their-accounts-from-the-owner-map.test.mjs`. Applied by
`do-work/correct-checks-read-bindings.mjs --correction proof-sessions-read-their-accounts-from-the-owner-map --database D --by ACTOR`.
Its follow-up `proof-sessions-read-accounts-in-the-recipes-own-database.json` makes `when` name `input.kept_in.database` (the
database that keeps the recipe, given to every run of a kept recipe) in place of `input.store.credential_name`, which this
recipe's runs are not given (run 1797413521-7776084657000 was refused with tools_call_names_no_held_value at 3:32 AM CST).

`checks-verdicts-refuse-a-kind-with-no-required-checks.json`, `checks-reverdicts-refuse-a-kind-with-no-required-checks.json`
and `edit-names-the-piece-kind-its-required-checks-use.json` (Dec 16 2026, task finding-required-checks-with-no-measurer): from
Dec 12 to Dec 16 no live content run wrote a verdict. The edit handed its made version with kind `short-video` (its schema's
example, and its pattern refused `Video`), the required checks are kept under `Video`, so `checks#verdicts` matched no required
check, wrote nothing, listed nothing as unmeasured and succeeded. The verdict writers now refuse a made version that names no
kind or a kind with no required checks (the step fails to `checks#verdicts-unkept`, naming the kinds that have them), and the
edit's kind is named as the required checks name it (a short video is `Video`). Test:
`test/checks-verdicts-refuse-a-kind-with-no-required-checks.test.mjs`. Applied by
`do-work/correct-checks-read-bindings.mjs --correction NAME --database D --by ACTOR`, one record at a time.
Their root, the same day: `piece_kinds` already declares `short-video` (the kind the content and edit workflows hand in) a
`Video`, and the gate reads required checks through `is_a`; only the writers did not.
`checks-verdicts-read-required-checks-through-piece-kinds.json` and `checks-reverdicts-read-required-checks-through-piece-kinds.json`
make both writers read the required checks of the kind and of every kind it `is_a` (`kreq`, one row per check), keeping the
refusal of a kind with none, and `edit-hands-in-short-video-as-its-kinds-row-says.json` puts the edit's kind schema back to its
exact earlier steps. Test: `test/checks-verdicts-read-required-checks-through-piece-kinds.test.mjs`.
`checks-results-name-every-required-check.json` (Dec 17 2026, same task): with the writers right, content run
1797338226-78975553431000 still wrote 9 of the 22 required Video checks at 12:09:57 UTC, because its `checks` answer named
only 9 and `checks#verdicts` lists the rest as `no_result`: nothing told the answerer which checks are required and nothing
refused an answer that left them out. `checks#piece` now also answers `required_checks` (the kind the edit handed in, else the
newest gate decision, else `Video`, read through `piece_kinds` as the writers read it), `checks` and `checks#again` are handed
that list, and `checks#checks` / `checks#again#checks` hold "Every required check has a result", so an answer that leaves one
out is refused with the missing ids and every required check gets a verdict row (measured, judged, or not-run naming what it
lacks). Test: `test/checks-results-name-every-required-check.test.mjs` (PGlite for the SQL, the engine for the hold).
`checks-verdicts-write-clip-quality-spans.json` and `checks-reverdicts-write-clip-quality-spans.json` (Dec 17 2026, task
check-verdicts-write-evidence-spans): run 1797338226 wrote `no-upscaled-low-quality-sources` failed with no `evidence.spans`, because
only `tool:measure-a-cut-against-its-limits` handed seconds. `check_clip_quality.py` now writes `start_s`/`end_s` on each failed clip
(from the version's geometry), and both writers read the clip-quality answer (`$9` of `checks#verdicts`, `$7` of `checks#reverdicts`)
and keep those as the spans of a failed clip-quality verdict; the measured spans and every other field are unchanged. Test:
`test/checks-verdicts-write-clip-quality-spans.test.mjs`; replayed, rolled back, on ethos_for_who_runs_it with run 1797338226's answers.

`finish-renders-the-accepted-version-in-a-timed-step.json` (Dec 17 2026, task finding-4k-accept-render-has-no-timed-step): the
full-size render of an accepted version was done inside the `work` ask of Ethos's
`workflow:finish-an-accepted-version-for-each-account`, so nothing timed it and `render_seconds_per_second`
(grade_rule:a-short-renders-in-minutes) could not be read for it. `work` now lays each account's finish and previews at 540p only,
answering `variants [{account, version}]`; `render#limits` reads the render-check limits of the piece's format (its
`chosen_format`, else the one format whose frame is its `picture_format` frame); `render` runs the existing
`continue-cut.mjs --phase render-final-of-version` for each variant (else the accepted version) and writes
`{kind: program, step: render, timing_ms}` to the run's timings, which `measure_a_cut` reads with `step: render`; `keep` keeps each
render through `workflow:keep-a-thing` with the facts the render program wrote. Test:
`test/finish-renders-the-accepted-version-in-a-timed-step.test.mjs`. Applied with `--database ethos_for_who_runs_it`.

`keep-a-thing-skip-empty-send.json` moves the optional send decision before its
native Python process. A missing, null, empty or literal `"null"` path follows
the existing keep steps directly. A real path still reaches the original sender.
The sender previously launched Python just to return an empty answer for this
case, so an already-kept Files identity could fail on a database computer that
did not have Python. No sender answer is supplied or invented.

`do-work/correct-optional-keep-send.mjs --database THE_WORKFLOWS_DATABASE --by THE_ACTUAL_ACTOR`
reads the original row through the normal `trillion` command. It checks the
reviewed sender's SHA256 and inbound route, applies only this data change,
compares both definition and source metadata when writing, and verifies the
exact readback. A changed or conflicting recipe is refused for review. Running
it against the same corrected row changes nothing. All original SQL, ownership,
acceptance, versioning, inline workflows and unrelated edges remain unchanged.

Validation on 2026-12-05: the canonical walker passed all five branch cases,
then the complete real recipe finished its dry route. A second complete dry run
read the corrected original row through `read_definition` and finished without
launching the optional sender or writing an owner's thing.

`checks-verdicts-input-fits-its-tool.json` and `checks-reverdicts-input-fits-its-tool.json`
(2026-12-09) move a `do` sentence out of the input of the verdict-writing steps
`checks#verdicts` (workflow:make-one-piece-checks, copied into
workflow:make-one-piece-of-content-from-audience-to-publish by the row's
embedded-copy trigger) and `checks#reverdicts`
(workflow:make-one-piece-checks-fix-once). `tool:run-sql-in-my-database` refuses an
input key its schema does not declare (`additionalProperties: false`), so every
piece failed at its checks with `tools_run_input_refused` and no
`piece_check_verdicts` row was written. A step's description lives in
`config.context.do`; the sentence moves there unchanged. A record with
`input_keys_moved_to_context` and `tool` is applied by the same
`do-work/correct-checks-read-bindings.mjs --correction NAME --database D --by ACTOR`:
it requires the step's tool to match, every key present in the input and absent from
the context, and the exact original and corrected step hashes. The SQL, bindings,
credential and edges stay the original's. The step's real SQL was run against the
failing run's actual checks answer inside a transaction that rolled back; it
produced the 16 verdict rows its required checks name.

Three records of 2026-12-09 use the corrector's `changes` form: a record names one recipe and `steps`, each with its
reviewed original and corrected hashes and its changes at named paths (a text found exactly once and replaced, or a
value set or removed after its current value is compared). Applied by the same
`do-work/correct-checks-read-bindings.mjs --correction NAME --database D --by ACTOR`:
- `checks-name-the-owner-database-and-carry-checks-the-person-answers.json` (workflow:make-one-piece-checks: `checks`,
  `checks#again`, `checks#verdicts`): the required checks are read, written and gated in one database, the piece's owner
  (`input.database`, else the run's store; the piece gate in workflow-host reads with the same rule). The ask hands that
  database as `piece_checks_database`; `checks#verdicts` writes there. The checklist gate is asked at delivery stage
  review, since the person has not seen the cut yet; a check the gate lists in `waits_for_a_later_stage` (required only
  at a later stage, such as that the person listened to the cut) goes into `carried` instead of failing the checks. The
  render check is handed the overlay renderer request the measure read as the cut's spec.
- `checks-fix-once-names-the-owner-database-and-carries-checks.json` (workflow:make-one-piece-checks-fix-once:
  `checks#recheck`, `checks#reverdicts`): the same change in the fix loop.
- `person-sees-asks-the-carried-checks.json` (workflow:make-one-piece-of-content-from-audience-to-publish:
  `person-sees`): the carried checks are asked of the person beside the cut, recorded with the checklist gate's answer
  command and gated at their stage before publish; they are never dropped.
Why (Dec 9 2026): a short cut whose every measured check passed was refused at its checks by a list read from another
database, a "nothing of this kind" check written as failed, and a check only the person can answer.

Spoken output and its one voice model (Dec 9 2026). `grade_rule:one-voice-model-is-ming-tiny-with-sound-tags` reads
`facts.voice_model` of kept speech rows and refuses any model but `mlx-community/Ming-3.0-tts-tiny-bf16`.
`tool:say-with-a-voice-model` (and `say-lines.mjs`, `say-lines-until-heard.mjs`) now answer `voice_model`, the model id that made
the sound, beside `engine`. Records of the `changes` form (a record may name `inside`, a workflow the recipe carries in its
`uses`, and a path may go through a list by position, such as `config.input.argv.2`):
- `speech-says-record-their-model-and-check-it.json` (workflow:say-a-script-in-his-own-voice): the three `line-kept` steps of its
  per-line workflow dropped the engine, voice, model and day the tool answered (the items reaching `keep-clips` held only file,
  text, timing and read-back), so a kept clip's row had to be written by hand; they now hand on `engine`, `voice`, `voice_model`,
  `produced_by` and `made_on`, the `join` of a line said in parts keeps `voice_model`, and `keep-clips` names the check.
- `film-checks-the-spoken-output-rules.json` (workflow:make-one-piece-film, `film` and `film#again`): the check names the rules
  whose `reads.sql` names a database, and the voice_line row is written with `facts.voice_model` as the said line carries it.
- `explainer-2d-`, `explainer-stickman-`, `explainer-map-` and `explainer-personalised-checks-the-spoken-output-rules.json`: the
  voice step of each explainer-video workflow (`speak` and `speak#again` in the personalised one) carries the same check.
- `content-checks-the-spoken-output-rules.json` (workflow:make-one-piece-of-content-from-audience-to-publish, `person-sees` and
  `person-sees#again`): the step where the person is shown the cut with its voice carries the same check. The speech itself is made by
  workflow:make-one-piece-film, which carries it too.
All apply with `do-work/correct-checks-read-bindings.mjs --correction NAME --database D --by ACTOR`. The check's decision is
`tools/page-critic/do-work/judge-database-rules.mjs`: the rule's own SQL is run in the owner's database and `fails_when` decides.

The spoken-output check is enforced (T12, Dec 9 2026). The records above put the check in words that nothing ran. Seven records
`*-enforces-the-voice-model-rule.json` (say-a-script `keep-clips`; film `film`, `film#again`; explainer-2d, explainer-stickman,
explainer-map `voice`; explainer-personalised `speak`, `speak#again`; content `person-sees`, `person-sees#again`) make the sentence a
`grade-rule` check (`tools/workflows/recipe-check-kinds.json`). Each step now answers `speech`: the database its speech takes are kept
in and each take's Files identity. Its words say to keep each take as a thing row with `facts.voice_model` through
workflow:keep-a-thing. After the step answers, the engine runs the judge's named-rules entry as `S#run-N`, over exactly those rows
(`scope_column: file`), with no AI turn. A take with another model, or one no row holds, goes to `S#refused` in the finding's words
(then the correction round `S#again`, which is judged the same way); a judge that does not answer reaches `S#unjudged-N`. The three
`voice` steps had no check steps before, so they also gain the round and `voice#answer`, which their next step now reads. The rule's
reading answers `file` (`coalesce(identity, facts->>'file')`) for the scope. The records were made from the stored definitions with
the same `checkSteps` and `withCorrections` the engine's definitions come from. Each applies once, and applying it again changes nothing.

The learner explainer's voice (Dec 9 2026). `explainer-personalised-speaks-with-ming-stock-voice.json`
(workflow:make-a-personalised-explainer-video-on-any-topic-for-a-learner, `speak` and `speak#again`): the steps named Kokoro-82M and
Chatterbox, which `grade_rule:one-voice-model-is-ming-tiny-with-sound-tags` refuses. Both now say every line with Ming-3.0-TTS Tiny
BF16 through `tool:say-with-a-voice-model`; the stock voice is Ming's `voice_design` mode with no reference, and its one style, one
seed and the tempo that slows Ming to a learner's pace are DATA in the step input `stock_voice`, the same for every line. Measured on
six 18 to 24 word lines: every line read back word for word, 137 to 171 words a minute after tempo 0.70 (Ming alone says about 230),
-19.4 to -20.2 LUFS. Likeness between lines (wespeaker cosine, `grade-and-repair-speech-audio` `speaker_check.py`) is 0.28 to 0.71,
mean 0.49: `voice_design` draws a new speaker from each line's words, whatever the seed (18 style and seed trials gave 0.44 to 0.61).
The same six lines said by Ming's clone task from one Ming-made line as the reference came out at 0.80 to 0.89, so a voice kept as
a reference made once by `voice_design` holds one speaker where the style alone does not.
`explainer-personalised-ming-stock-voice-names-its-voice-row.json` (the same two steps): `tool:say-with-a-voice-model` says a line
with Ming and no reference only when a Voices row names the engine; a request naming no voice falls to the neutral Kokoro voice, which
refuses a delivery style (measured Dec 9 2026 with `sayHere`). The step DATA `stock_voice` therefore holds that row (`voice_row`,
engine `ming3-tts-tiny`) and the step hands the tool `voices`, `voice` and `delivery` from it; said that way the line came out as the
5.84 s clip of the trial and the tool's answer held `voice_model` `mlx-community/Ming-3.0-tts-tiny-bf16`.

The step that hands in a cut keeps it, with the recipe it can be made again from (Dec 9 2026). Two record forms are added
to `correctedDefinition`, each applied once by the same rule as a step change: `added_step` (a part whose `step` is a new
step id, with the whole reviewed step and its `corrected_step_sha256`; a step of that id that is not exactly it is refused)
and `edges_changed` (a list of `{before?, after?}`: an edge `before` found exactly once is replaced by `after` or removed, an
`after` with no `before` is added; a record already applied changes nothing, and an edge in any other state is refused).
- `edit-keeps-the-cut-it-hands-in.json` (workflow:make-one-piece-edit): `edit#keep` runs after `edit`, `edit#again` and
  `edit#continue` and before `review`. It is a program step (`python3 -I .claude/hooks/lib/keep_a_handed_cut.py` in the
  ai-command-center checkout, stdin the run, the owner database and the handed answers) that keeps, through keep_first and
  workflow:keep-a-thing, every recipe file the answer names and every source its edit names in Files by identity (a held
  source sends no byte) and the cut as the owner's deliverable with `facts.made_by_run` naming the step that handed it in
  and `facts.recipe` (`cut-recipe/1`: made_by, root, files, sources, not_found, renderer). `edit#continue` no longer asks
  its answerer to keep the cut by hand (its command named `--role final`, which keep_first refuses).
- `fix-once-keeps-the-cut-it-hands-in.json` (workflow:make-one-piece-checks-fix-once): `edit#fix#keep` does the same after
  `edit#fix` and before `checks#regather`; the re-gather refuses a cut no one kept as below.
- `checks-refuse-a-cut-no-one-kept.json` (workflow:make-one-piece-checks): when no kept thing names this run's edit step,
  `checks#gather` routes `no-kept-cut` to `checks#gather#no-kept-cut`, which fails with "no kept cut for <identity>: <why>"
  instead of `checks#after-lips` failing on a missing `clip_quality_ready` binding.
Why: run 1796769923 (Dec 9 2026) waited at its checks until its corrected cut was kept by hand, and a kept cut named only
its own bytes, so its inputs were lost when its run's scratch drained after the run completed.
`explainer-personalised-ming-stock-voice-from-its-own-reference.json` (the same two steps): `voice_design` alone is a new speaker for
each line (likeness between six lines 0.28 to 0.71, mean 0.49, whatever the seed). The step now makes the stock voice's reference once
per video (`voice_design` says `stock_voice.reference_text` with the style and seed) and says every line with Ming's clone task from
that Ming-made sound: likeness 0.80 to 0.89 on the six lines, 0.917 through `sayHere` with a Voices row holding the reference, its
answer holding `voice_model` `mlx-community/Ming-3.0-tts-tiny-bf16`. The same style, seed and words make byte-identical sound (two
runs, one PCM hash), so the reference is the same in every video. No real person's voice is used.
`explainer-personalised-ming-stock-voice-tempo-from-reference.json` (the same two steps): said from the Ming-made reference, Ming
speaks at about 265 words a minute, so tempo 0.70 left six lines at 150 to 214. Tempo 0.60 gives 128 to 184, mean 159, every word of
the six lines read back (whisper-small; only "seven" written as 7), -19.9 to -20.2 LUFS.

`speech-says-one-line-at-a-time.json` (workflow:say-a-script-in-his-own-voice, `say-each` and `say-each2`, Dec 9 2026): the two loops ran
their lines in parallel and each re-say starts a speech program, so several copies of the speech model (17.99 GB active each) could be in
memory at once; `config.parallel` is now false. Applied with `do-work/correct-checks-read-bindings.mjs`; read back from the row, both loops
`parallel: false`. The program itself also waits for the one model slot (tools/generate-speech, PR 640).

`checks-gate-hands-the-cut-timeline.json` (workflow:make-one-piece-checks, `checks` and `checks#again`),
`checks-fix-once-gate-hands-the-cut-timeline.json` (workflow:make-one-piece-checks-fix-once, `checks#recheck`) and
`audience-to-publish-checks-gate-hands-the-cut-timeline.json` (the same two steps inside workflow:make-one-piece-of-content-from-audience-to-publish),
Dec 9 2026: before the gate, the piece folder also holds `cuts/timelines/<the cut file's name without .mp4>.json`, the cutter's timeline the
measure read (`steps.checks#gather.measure.timeline`). The checklist's render check reads where an assembled cut's joins are from it
(tool:check-a-rendered-video `batch --cut-timelines`); before, it read joins only from the spec's `edit.cuts`, which no assembled cut has, so the
15 joins of a 16-segment cut went unchecked and the joins check passed. Without the timeline the joins are reported not measured. Applied with
`do-work/correct-checks-read-bindings.mjs`.

Every part says what it is about and makes its point demonstrably clear (Dec 9 2026). The person: "IS IT DEMONSTRABLY CLEAR
ENOUGH THE POINT THAT IS BEING MADE? ... we can pull 1 2 5 10 of those techniques for each part of the video", and "the
entire swing should've been slow motion for both not just the contact point ... what is the video ABOUT ... this is a
BLIND UNIVERSAL AGNOSTIC GENERIC thing". The techniques are the owner's rows of kind `clarity_technique` (placed by the
owner's `where_each_kind_lives` row; writer workflow:keep-a-thing), each with `makes_clear`, `fits_when` (what a part must
be about for the move to fit), `per_medium`, `parameters`, `made_by`, `how` and `sources`. One record per recipe, applied
with `do-work/correct-checks-read-bindings.mjs --correction NAME --database D --by ACTOR`:
- `*-asks-what-each-part-is-about-and-if-it-is-clear.json`: the step that plans each part (or the cover) first answers
  what the part is about from the piece's own row or brief and script words, picks 1 to 10 rows whose `fits_when`
  matches, names what each serves, checks every edit instruction for the part against that answer whoever gave it, and
  answers a required `clarity` list: `{part, about, about_from, point, techniques: [{technique, serves, parameters}],
  instructions_checked: [{instruction, by, verdict, corrected_to}]}`. Steps: workflow:make-one-piece-edit (`edit`,
  `edit#again`, `edit#continue`), workflow:make-one-piece-film (`film`, `film#again`), workflow:make-a-2d-explainer-video
  and workflow:make-a-stickman-explainer-video (`build`), workflow:make-a-map-explainer-short (`beats`),
  workflow:make-a-personalised-explainer-video-on-any-topic-for-a-learner (`draw-the-scenes`, `draw-the-scenes#again`),
  workflow:make-one-piece-of-content-from-audience-to-publish (the cover: `titles-and-hooks`, `titles-and-hooks#again`;
  its embedded copies of edit and film follow their rows by trigger).
- `comments-ask-for-clarity-grow-the-technique-rows.json` (workflow:keep-customer-phrases-from-new-comments) adds
  `clarity#asks` (new comments that ask for something to be made clearer), `clarity#keep` (each adds or strengthens a row
  with the comment and its link as a source) and `clarity#research` (a web search adds rows with URL and a quoted line)
  between `read` and `sift`. Its filter, run in a rolled-back transaction on 8 shaped comments, found the 5 that ask and
  left out praise, a creator's own comment and one with no link.
The owner's rows were corrected in three passes on Dec 9 2026 and now hold exactly these final steps; each record,
applied to them again, answered `changed: false`. A recipe definition larger than an argument list (the content recipe,
2.3 MB: spawnSync E2BIG from the corrector's command call) is applied with the same `applyCorrection` given a `sqlRows`
that sends the statement to psql in a file.

A piece has one timeline (T20-10, Dec 9 2026). The cut rows are not it: each cut keep got a new thing id, so the six forehand cuts stopped at v23 with no head, and edit#prior-cut took "latest kept cut". The timeline is the `main` ref of the piece's project_folder thing (merge-changes-from-branches; `things.head` is its projection), moved only by a `record` that names its parent: a stale parent answers `stale` with `found_head` and writes nothing. `edit-prior-cut-reads-the-timeline-head.json` (workflow:make-one-piece-of-content-from-audience-to-publish, inside workflow:make-one-piece-edit, step `edit#prior-cut`) and `edit-prior-cut-reads-the-timeline-head-standalone.json` (workflow:make-one-piece-edit) make the step read `things.head` of `project_folder:PIECE_ID` first; only a piece with no head reads `prior_cut`, a predecessor run or a kept cut row. Applied with `do-work/correct-checks-read-bindings.mjs --correction NAME --database D --by ACTOR`; `test/edit-prior-cut-reads-the-timeline-head.test.mjs` runs the step's program against a stand-in database reader.

`keep-a-thing-names-the-version-it-was-made-from.json` (workflow:keep-a-thing, step `keep` and `record` of its inline `workflow:keep-a-thing:record-one`; T20-10, Dec 9 2026): a keep that gives `facts.version_parent` (a version id, null for the first) is refused, writing nothing, when that is not the head of its ref (`facts.version_ref`, main when not given), and the refusal names the head; the same keep passes `ref`, `parent` and `note` to the record (`facts.version_note`), which checks the parent again atomically. A keep with no `version_parent` behaves as before. `test/keep-names-the-version-it-was-made-from.test.mjs` runs the refusal's own SQL on a throwaway PostgreSQL against versions the merge tool recorded.

`keep-a-thing-passes-the-versions-set-and-expected.json` (workflow:keep-a-thing, steps `keep` and `record`; T20-10, Dec 9 2026): a piece's project thing holds its timeline as `content.files`, not as the row a keep writes, so a keep of it says which place it changes (`facts.version_set`, the record's `set`) and may name the told number it read (`facts.version_expected`, the record's `expected`). Both reach the record beside `ref`, `parent` and `note`. keep-a-thing has no list of allowed kinds: any kind with a `where_each_kind_lives` row for its owner (or a `*` row) is kept, and a kind with none is refused naming the missing row; a project thing is kept once its owner has a `project_folder` row. `test/keep-passes-the-versions-set-and-expected.test.mjs` keeps a project thing from its head (the head moves) and from an older version or told number (refused naming the head, nothing written).

Nothing is shown that the checks did not measure (Dec 9 2026). `checks-gate-keeps-the-checks-stamp.json`
(workflow:make-one-piece-of-content-from-audience-to-publish: `checks#gate`, `checks#gate#again`, `person-sees`,
`person-sees#again`): the gate keeps a checks stamp (`checks-stamp/1`: `of`, the cut's Files identity; `checks_run`, the
BLAKE3 identity of its check results over those bytes; `passed`) on the row of each ready cut every check passed, through
the agency's `.claude/hooks/lib/checks_stamp.py` (`keep_for_gate`: the kept copy's bytes verified by BLAKE3, kept through
keep_first and workflow:keep-a-thing, read back), and a cut whose stamp is not kept does not pass; person-sees says each cut
is shown only after its stamp reads back for its own bytes (`checks_stamp.py --lookup FILE`). Why: the person, Dec 9 2026 ~1:25
PM CST, about v26 previews rendered by hand and shown with no check run: "so again idk how that was structurally able to be
done by hand". The corrected gate program, run on the v26 preview's identity with every result passed, answered
`passed: false` with "its checks stamp was not kept: no kept copy ... with those bytes". Applied to the owner's row on Dec 9 2026
(3:26 PM CST) against its person-sees steps as they then stood (another correction had changed them since the first review), by
applyCorrection with a sqlRows that sends each statement to psql in a file (the recipe is larger than the engine door takes);
read back (definition sha256 a37fd3bac931...); applied again it answered `changed: false`.
One history for everything that changes (One History plan, Dec 9 2026). A piece's history is its `project_folder` thing in
`tool:merge-changes-from-branches`; these records make the steps around it read and write that history instead of loose files.
Each is applied with `do-work/correct-checks-read-bindings.mjs --correction NAME --database D --by ACTOR` and checked by
`test/one-history-records.test.mjs`:
- `keep-media-edits-and-versions-keeps-each-snapshot-as-a-version.json` (workflow:keep-media-edits-and-versions, `prove`,
  `prove#again` and their check steps): the live row kept a snapshot as one current state replaced whole while its kit lists
  `tool:merge-changes-from-branches`; the published recipe (trillion-x `marketplace/published-workflows`) keeps each snapshot as a
  version naming its parent, refuses one that names none, and joins two sessions through the merge tool. The row now says the same,
  with the tenth example attempt (a parentless snapshot, refused) in its words and in every check list.
- `person-sees-names-the-version-shown.json` (workflow:make-one-piece-of-content-from-audience-to-publish, `person-sees`,
  `person-sees#again`): a shown cut is answered with `version`, the version id of the piece it is, and each stand on it is kept
  with that version id as its `artifact_ref`, so the person's words name the version they judged.
- `publish-and-learn-keep-the-piece-history.json` (the same recipe, `publish`, `publish#again`, `learn`, `learn#again`): publish
  branches `release/accepted/<id8>` from the accepted version (frozen by the owner's row `ref_rule:*:release-accepted-is-frozen`),
  keeps each delivery shape on its own `variant/<shape>` (never merged into main: `ref_rule:*:main-never-takes-a-variant`) and each
  hook experiment on `try/<name>`, and answers `history`; learn merges the winning try into main and drops the others, answering
  `tries`. The two rule rows are things rows of kind `ref_rule` in each owner database; their facts are the ones
  `tools/merge-changes-from-branches/test/operations.test.ts` proves.
- `edit-keep-records-the-cut-on-the-piece-history.json` (inside the content workflow) and `...-standalone.json`
  (workflow:make-one-piece-edit), step `edit#keep`: the step hands its program (`.claude/hooks/lib/keep_a_handed_cut.py` in the
  ai-command-center checkout) `piece_id` and `prior` (edit#prior-cut's answer), and the program keeps the cut through
  workflow:keep-a-thing as the next version of `project_folder:PIECE_ID` (kind `project_folder`, `facts.version_ref` main,
  `facts.version_parent` the head prior-cut read, `facts.version_set` the `content.files` places it changes, `facts.version_note`
  the run and step), never as a thing of its own; a stale head is refused naming the head and nothing is written.
- `fix-once-keeps-the-fix-on-the-piece-history.json` (workflow:make-one-piece-checks-fix-once, `edit#fix#keep`): the program
  answers `version`, the version its keep recorded (read back from the ref's head, which must hold the cut and name the given
  parent), and edit#fix#keep hands that as the parent of the fixed cut, so a fix is the next version of the piece, never a cut row.
- `keep-a-thing-passes-the-version-run.json` (workflow:keep-a-thing, `keep` and `record` of `workflow:keep-a-thing:record-one`): a
  keep that gives `facts.version_run` hands it to the record as `run`, so the version names the run that made it
  (`versions.made_by_run`) and a render's review note (`facts.version_note.review`, whose run must be the record's) is kept with
  it. edit#keep's keeper gives both. `test/keep-passes-the-version-run.test.mjs` proves the note refused without the run and kept with it.
- `keep-a-thing-records-a-keep-that-names-its-ref.json` (workflow:keep-a-thing, `keep`): a keep that names `facts.version_ref` takes
  the record route even when its thing has no history yet, so the first cut of a new piece starts its main (before, three keeps of
  a new piece wrote its row three times and no version). `test/keep-records-a-keep-that-names-its-ref.test.mjs`.
- `a-correction-names-the-version-it-corrects.json` (workflow:make-a-correction-hold-everywhere, `say-each-rule`): each rule's
  bad case answers `version`, the version id of the kept thing the person saw (null only when their case is not a kept thing), so a
  correction names the version it corrects.
- `edit-steps-name-each-derived-source.json` (workflow:make-one-piece-edit: `edit`, `edit#again`, `edit#continue`) and
  `fix-once-names-each-derived-source.json` (workflow:make-one-piece-checks-fix-once: `edit#fix`): each step answers `derived`, every
  source of its edit that is not an original in Files with `made_from` {tool, recipe, from}. The keeper records it in the version
  (its bytes never go to Files) and refuses by name a source that is neither, so a version is remade on any computer.
- `nobody-declares-what-made-a-file-in-the-edit-steps.json` (workflow:make-one-piece-edit: `edit`, `edit#again`, `edit#continue`) and
  `nobody-declares-what-made-a-file-in-fix-once.json` (workflow:make-one-piece-checks-fix-once: `edit#fix`) take that `derived`
  answer and its sentence out again (Brian, Dec 9 2026, 8:44 PM CST: "the aiagen tor a human or a racon shoudlnt avhe tomaualy
  declare whtat htey did that is the abusrd part"). The tool that makes a file writes its `<file>.made-from.json` record
  (content-identity made-from.mjs / made_from.py) and the keeper reads it; continue-an-existing-cut's apply refuses, by name, a
  source with neither a record nor an original identity in Files. The audience-to-publish recipe's inline copy of the edit steps
  carried the same sentence; it read back without it after these were applied (10:15 PM CST Dec 9).
The checklist gate stamps the version it judged (`piece.header.version_field`, see ../README.md, "The checklist gate").

The question that a cut never joins two moments into one action (Dec 9 2026, Brian ~2:27 PM CST: "they did two different swings merged
together if that was on purpose for some other reason to purposely show something in between fine but in this case no it wasn't").
Five records `a-cut-never-joins-two-moments-*.json` add one sentence to the end of the `do` text of each step that places footage:
`edit`, `edit#again`, `edit#continue` (workflow:make-one-piece-edit, which the audience-to-publish recipe carries as its own copy),
`edit#fix` (workflow:make-one-piece-checks-fix-once and -next), `apply-it-in-the-editing-tool`
(workflow:make-a-piece-with-a-known-edit-technique) and `lay-out-and-render`
(workflow:make-a-private-edit-from-separate-picture-and-sound). The sentence is generic and names no client; a client's answer is its own
standing_rule, read by the step. Each record applies once and a second apply changes nothing (checked with `correctedDefinition`).
The four program-only progression workflows (make-a-progression-from-saved-matches, make-matched-movement-clips,
render-saved-matched-pairs, search-for-a-longer-progression-on-this-computer) have no step text; they place footage through
tool:assemble-a-plan-into-a-cut, which refuses the join.

Ordered outcomes are checked in order (Dec 9 2026). A `covers` check whose one listed value is the whole expected list (a prove step's
`outcomes`, a find step's `answers`, a feed) never holds when the values at its path are a list of words: covers asks that each listed
value appears among them, and no word is a list, so a step answered exactly as its intent says was refused (a calendar task workflow's
prove step, outcomes kept, repeated, kept, kept, repeated, refused, ... matching the expected list item for item, refused twice). 58
records named `<recipe>-checks-ordered-outcomes-with-equals-in-order.json` turn each such rule (136 in all) into the `equals-in-order`
kind (recipe-check-kinds.json: the values at path are exactly the listed values, in order and number). Each record changes, for the
rule at index i of step S and of its correction round S#again: the rule in `config.context.checks.i`, its `holds` binding in
`S#checks` `config.value.held.i` and its `wrong` binding in `S#wrong` `config.value.problems.i.wrong`, both made by checkBindings; the
bindings each row held were recomputed from the old rule and matched before any record was written. Proved on the engine: the
calendar workflow's corrected prove checks pass the expected outcomes and refuse the same outcomes with two swapped.

The render check judges each part of a cut the content pipeline makes (Dec 9 2026). tool:check-a-rendered-video serves-about
judges a cut's parts only from the spec's `clarity` parts with their spine `segments`, and the pipeline handed it none, so it found
an empty set. Four records: `make-one-piece-edit-names-each-parts-segments-for-the-render-check` (edit, edit#again, edit#continue)
and `make-one-piece-film-names-each-parts-segments-for-the-render-check` (film, film#again) add `segments` (the ids of the spine
segments that show the part) to each clarity part, required, and keep the answer beside the cut as cuts/clarity/<cut>.json;
`make-one-piece-checks-hands-the-clarity-parts-to-the-render-check` (checks, checks#again) and
`make-one-piece-checks-fix-once-hands-the-clarity-parts-to-the-render-check` (checks#recheck) put that answer and the cut's edit
into the spec the render check reads, so a serves or told-apart FAIL is a failed check. Each changes its recipe once and nothing on a
second apply.

The edit step that changes an existing cut (Dec 9 2026, workflow:make-one-piece-edit; applied by
`do-work/correct-checks-read-bindings.mjs --correction NAME --database trillion_x_pursuits_for_who_runs_it --by ACTOR`, read back,
the embedded copy in workflow:make-one-piece-of-content-from-audience-to-publish following by its trigger):
- `edit-continue-branches-each-correction-and-merges-n-way` (edit#continue, edit#keep): the render names the person's render-check
  limits (their check-a-rendered-video settings row, read with tools/settings), every operation tool:continue-an-existing-cut
  names, one try/<name> branch per independent correction from the head applied at once, one N-way merge into main through
  tool:merge-changes-from-branches (a conflict parks on conflict/main/<id8>), the merged edit previewed at 540p, and edit#keep
  keeping the cut after the merge (lesson L232; Brian, Dec 9 2026 4:22 PM CST). Measured by
  grade_rule:independent-edits-of-a-piece-branch-and-merge-n-way.
- `edit-continue-lays-audio-by-role` (edit#continue): every audio placement carries its role (voice, music, effect, room) and music
  and effects are placements of their own; the step names each placement lacking a role, since continue-an-existing-cut writes none yet.
- `edit-prior-cut-reads-the-timeline-the-piece-names` (edit#prior-cut): the head is read from the thing the piece row names in
  facts.timeline, never from an id built from the piece id. Measured by grade_rule:a-piece-names-its-timeline-as-a-fact.

Animated explainers are judged part by part too (Dec 9 2026). Their kits render with no composition edit, so serves-about could
not place their parts. Four records, `<workflow>-judges-each-part-by-its-span` (make-a-2d-explainer-video: build, check;
make-a-stickman-explainer-video: build, check; make-a-map-explainer-short: beats, check, check#again;
make-a-personalised-explainer-video: draw-the-scenes, draw-the-scenes#again, check-it): the planning step gives, for a part
that shows several things at once, its span and cells in the rendered video and the marks laid over them (optional fields of
each clarity part), and the check step after the render runs tool:check-a-rendered-video serves-about on that answer; a
told-apart FAIL is a failed law. Each changes its recipe once and nothing on a second apply.

The proof step of `workflow:proof-checks-failure-goes-back-to-edit` judges the cuts it made (t11, Dec 9 2026). Its rule check on
the checks step was a sentence an answerer read, so a run answered it with one passed loudness result and completed with no
grade_rule read. `proof-checks-judge-the-cuts-and-send-failures-to-edit` adds `checks#judge` (and `checks#recheck#judge`): the
engine runs page-critic's judge (`rules_of_kind: "media-file"`, every measured grade_rule that reads a media file, such as
grade_rule:previews-are-played-not-exported) over exactly the cuts `edit#answer` (or `edit#fix`) names, each probed in Files by
its identity and the role its answer gives (a new required `role` on each cut of edit, edit#again and edit#fix). A finding makes
`checks#failed` true, so the run goes back to `edit#fix` (handed what the judge found as `judged`) and then to `checks#recheck`,
judged the same way; a judge that gives no report refuses the step (`checks#unjudged`). Applies once and changes nothing on a
second apply.

`hear-the-recording-answers-the-words` (workflow:make-short-videos-from-footage, hear-the-recording; t11, Dec 9 2026):
tool:hear-a-recording keeps the transcript in Files and answers only its count unless keep_transcript is false, so the
cut-and-caption and suggest-cuts steps, which read output.segments as the timed words, received 446 (a number): a 28 s preview
had 0 captions and suggest-cuts answered NO_TRANSCRIPT. The step now asks for the words themselves. Applies once.

`tell-and-bring-back-settles-a-task-someone-took` (workflow:tell-and-bring-back-a-computer-that-stops-running-its-work; t18-14,
Dec 9 2026): the settled step updated a bring-back task only while its status was To do or Waiting, so a task an AI had taken
(In progress) stayed open after its finding closed, and `recovered` runs once per finding, so nothing tried again. The status
list now includes In progress. Applies once; the one who applies it keeps a copy of the original row first.

`tell-and-bring-back-settles-from-its-findings-state` (same workflow, applied after the record above; t18-14, Dec 9 2026): the
settled step still ran only for a finding that recovered in that same run, so a task skipped once was never looked at again. It
now settles every open task of this workflow whose finding (`details.finding`) is Done, in whichever run sees it, so the outcome
follows the state and not a one-time event. `recovered` still records each outage and the running-again notice once.

`check-the-style-reads-the-voice-rules` (workflow:make-short-videos-from-footage, check-the-style; t11, Dec 9 2026): the step
handed tool:check-against-a-persons-rules-and-verdicts only {stage, units}, so the tool refused every run (rules is a non-empty
list), and its words named a word_checks table that exists in no database. A new step voice-rules reads the person's
voice_law_patterns rows whose channel is video (as workflow:publish-an-article-from-a-customer-question reads the website's)
from the run's own store, and check-the-style is handed them as rules. Applies once.

`check-the-style-judges-the-clip-words-and-refuses` (workflow:make-short-videos-from-footage; t11, Dec 9 2026): check-the-style
judged the whole transcript, not the clip's words, and its passed:false answer reached no edge, so a clip whose words broke
the person's rules was handed on. choose-the-clip now answers clip_text (the transcript words between from and to),
check-the-style judges it, and a failed check stops the run at check-the-style#back-to-choose-the-clip with the findings
(the way buyer-words#back-to-research stops a run). Applies once.

A record may change the recipe's `input_schema` column, the contract `wf` checks a start's input against (Dec 9 2026,
dec8-e1b): its `input_schema` part holds the reviewed `original_sha256`, `corrected_sha256` and `changes` (the same path
changes as a step's). The corrector compares the column as it was read in its one write and reads it back; a record with no
`input_schema` part never writes the column. `change-a-computer-row-takes-its-work-place` (workflow:change-a-computer-row)
adds `work_place` to its closed schema: `wf` hands the request's work place in every start's input and refuses a run that
names none, so the schema had refused every start. Applies once with the same
`do-work/correct-checks-read-bindings.mjs --correction NAME --database D --by ACTOR`.

`final-words-are-computed-make-one-piece-edit.json`, `final-words-are-computed-make-one-piece-checks.json` and
`final-words-are-computed-make-one-piece-checks-fix-once.json` (2026-12-09, `changes` form): `edit#continue` runs the render
check's `final-words-match-the-outline` on each made cut with `--script` (the piece's accepted script lines) and `--words`
(tool:time-words-in-a-recording on the final mix), and a review reads that diff, never judging words by ear; `checks`,
`checks#again` and `checks#recheck` take that check's verdict from the measure, every differing word counting, and answer a
mishearing by timing the words again. Why: Brian, 9:12 PM CST, the v30 forehand cut said "drag" for "the racket tip drags" and
passed a review that read the word timer's output ("how do we have a part of the system already that made this shit
impossible"); grade_rule:final-words-match-the-outline-is-computed. Applied to trillion_x_pursuits_for_who_runs_it at 10:29 PM
CST with read_back true.

`edit-continue-cites-the-persons-words-for-each-part` (workflow:make-one-piece-edit `edit#continue`, Dec 9 2026): the
operations file carries `said` {person, rows [{id, by, at, words, parts}]}, the person's own correction and review rows read
from their store, and every op carries `cites` [{row, words}] quoting a row of `said` that records the op's part;
`edits[].cites` names those rows. A builder's brief, a lead's message or a plan is never cited. tool:continue-an-existing-cut
refuses an op that cites nothing, cites anyone but the person, quotes words its row does not hold, or whose cited rows do not
record its part (grade_rule:an-approved-part-changes-only-when-the-persons-words-ask-for-it). Why (Brian, 9:10 PM CST:
"the structure that locks shit in, that locks it so that y'all don't go fucking something up that was fine"): v30 of the Ethos
forehand short cut away from span 02, the approved Federer comparison, because a lead's brief listed "federer"; the op named
span 02, so the unnamed-part lock let it through. Applies once with the same
`do-work/correct-checks-read-bindings.mjs --correction NAME --database D --by ACTOR`.

`edit-keeps-every-word-the-person-said` (workflow:make-one-piece-edit `edit#continue` and `review`, Dec 9 2026): edit#continue
hands in `words_folder` and keeps every word or sound the person said unless their own cited words name it; review writes a miss
about the person's own speech, or about a part they did not ask to change, as a question for them, never as something to change.
tool:continue-an-existing-cut refuses a batch that stops playing a word the person said that no cited row of theirs names
(grade_rule:speech-the-person-said-stays-unless-they-name-it). Why (Brian: "why did you remove the so,... ITS A HUMAN FUCKING
THIGN"): v31 of the Ethos forehand short removed the So before "then" on a reviewer's finding. Applies once with the same
`do-work/correct-checks-read-bindings.mjs --correction NAME --database D --by ACTOR`.

A cut is a version, not an exported file (Brian, 9:32 PM CST Dec 9 2026: "like premiere pro, for every edit I ... am not seeing
a million different exported shit"). `a-cut-is-a-version-in-the-edit-steps.json` (workflow:make-one-piece-edit: `edit`,
`edit#again`, `edit#continue`, `review`, `edit#keep`): every edit step hands in its cut as `cuts: [{version, ref, aspect}]` and
`made: [{piece, kind, version, ref}]`, the version of the piece's timeline it kept (a correction on its own try/<name> ref merged
into main; a fresh build recorded with tool:merge-changes-from-branches op record); `review` answers `{version, reviewer, passed,
misses}` after playing that version in the one player; `edit#keep` (keep_a_handed_cut.py keep_handed_version) reads the
version back and writes no cut; the review gate (trillion-x workflow-host piece_gate, af89998) judges the version id; the
checks measure its preview from the segment cache (play-an-edit.mjs --serve false). A file is made only by Export. Applies once
with `do-work/correct-checks-read-bindings.mjs --correction NAME --database D --by ACTOR`.

`review-takes-the-persons-own-words.json` (workflow:make-one-piece-edit `review`; team-lead 12:10 AM CST Dec 10 2026): the person
the run acts for is a reviewer who made none of the cut. When another actor carries their review it names `reviewer` = the run's
person and `said: {transcript, message, words}`; trillion-x workflow-host piece_gate reads those words back from the chat
transcript (a user line the person typed, never a message carried in) and counts the review as theirs. Why: Brian accepted v32
("the video is good it can now be exported.", 10:19 PM CST Dec 9) and no gate decision counted it, and every AI of the session
shares one actor id, so none can review what it made. Applies once with the same corrector.

Everything after the edit starts from the accepted version (Dec 10 2026, wave1-cascade-builder). Brian (relayed by team-lead,
after-edit cascade plan): one seed "is supposed to go down many branches and leaves ... automatically triggered ... no one is
triggering these things manually ... no provider named". The corrector gains a third step form, `removed_step` (a part whose
`step` names the step, `removed_step: true` and its reviewed `original_step_sha256`): the step is removed once, a step of that id
that is not exactly the reviewed one is refused, a recipe that no longer holds it changes nothing, and a result whose edges still
name a removed step is refused (`edge_names_a_removed_step`), so the same record removes its edges with `edges_changed`.
- `content-ends-at-the-accepted-version.json` (workflow:make-one-piece-of-content-from-audience-to-publish): person-sees#answer
  goes to the new `accept` step (tool:merge-changes-from-branches op branch, `release/accepted/<8 hex>` of the version person-sees
  answered, the mark publish used to make), then `time-target`, and the run ends. The publish and learn groups (20 steps, 22
  edges) leave the row; person-sees says the accept step reads the decision; `rules#read` no longer reads rules for publish and
  learn. The steps 287 to 268, edges 349 to 328; `wf check` walks the corrected definition. What publish and learn did is done by
  leaf workflow rows of each pursuit whose fires_when matches a `release/accepted/` ref made in its own statements (where the
  pursuit's database, place statements, change added, after.place refs, after.change made, after.key starts with
  release/accepted/), each reading its seed from the version layer's `accepted_versions` view
  (tools/merge-changes-from-branches/read-data/accepted-versions.sql), and by workflow:record-a-published-piece-and-its-verdict
  when a post's numbers are kept. `grade_rule:no-workflow-posts-after-it-marks-a-version-accepted` fails a row that marks and posts.
- `edit-review-by-the-person-marks-the-version-accepted.json` (workflow:make-one-piece-edit): a piece made by standalone edit
  runs is accepted at review, where the person's own words (said, read back by the review gate) count as their review, and
  nothing marked it. `review#accept` marks the version the person passed with the same `release/accepted/<8 hex>` mark, on an
  `on_result` edge from review that holds only when a passing review carries said.
- `results-read-the-post-from-a-routed-row-change.json` (workflow:record-a-published-piece-and-its-verdict): `read-the-post`
  reads the post id from `fact.after` (the routed post_numbers row) and falls back to `fact.key`.


`buyer-words-take-the-audience-from-the-piece-row-*.json` (Dec 10 2026, three records, applied in this order by the same
`do-work/correct-checks-read-bindings.mjs`; grade_rule:an-edit-reads-what-it-needs-from-the-piece-row): a piece row names who
it is for in `facts.audience`, but `workflow:read-the-buyers-words-by-slot` took the audience only from its input, a site or the one
audience its store holds, so `workflow:make-one-piece-checks` stopped at `checks#buyer-words` (run 1796967029-26566564901000)
although the piece row named `tennis-player`.
- `...-read-the-buyers-words-by-slot.json`: its `read` step takes an optional `piece` (the input schema gains it) and chooses the
  audience from the input, then that piece row's `facts.audience`, then the site, then the one audience the store holds.
- `...-make-one-piece-checks.json` and `...-make-one-piece-edit.json`: `checks#buyer-words` and `edit#buyer-words` pass the
  start input's `piece` (the edit's `piece_id`) when there is one.
Proof: `make-one-piece-checks` started on head 1f:901f9ee9... with no `audience` read `tennis-player`, complete, 194 usable
phrases (run 1796967496-31793931576000); it then stops at `checks#gather` only because that version has no rendered preview in Files.

A cut handed in as a version is measured from its own preview (Dec 10 2026). `checks-measure-the-version-given-as-cut.json`
(workflow:make-one-piece-checks): a cut is a version of the piece's timeline, never an exported file, so checks#gather had no picture
to measure and refused a version ("no kept cut for None"). The new step `checks#version-preview` (after `checks#buyer-words`, before
`checks#gather`) makes the version's one 540p preview with the existing player program
(`play-an-edit-from-its-recipe` `play-an-edit.mjs --serve false`) in the work place's preview cache for the piece
(`<work place>/.git/scratch/<piece>/preview-cache`), rendering only the segments whose recipe changed; the program writes the
preview's made-from record, which names the version. `checks#gather` takes the cut from the edit step's file when it handed one,
else from the preview, reads the file completely (its BLAKE3 identity is the cut) and refuses it unless the record beside it names
that version and those bytes. The version is the edit step's `cuts.0.version`, else the run's input `cut`; the database is the run's
input `database` when no earlier step read one. Apply with `do-work/correct-checks-read-bindings.mjs --correction NAME --database D --by ACTOR`.
`checks-verdicts-key-the-version-given-as-cut.json` (same recipe, `checks#verdicts`, Dec 11 2026): piece_gate decides by version, so a
check that measures a version writes its verdict rows for that version id. With no `made` list from the edit step, the step makes one
for the piece whose timeline is the run's `piece` (kind: its latest gate decision's, else Video, ref main); a made version's verdicts
are keyed by the version id whatever identity or path a result cites for the preview it measured.
`checks-measure-a-versions-preview-at-the-preview-stage.json` (same recipe, `checks#gather`, Dec 11 2026): the preview of a version is
540p by design, so the request asks `measure-a-cut-against-its-limits` for `stage: preview` and the checks the format's
`limits.stages` names for the final stage (render-width, render-height) are left for the final, not failed on a 540p picture.
`checks-made-cut-is-the-one-gather-verified.json` (same recipe, the checks and their held claims, Dec 11 2026): "Only cuts made in this run are checked"
and "Only checked cuts are ready" compared results with the edit step's cut files, which a version-handed or standalone cut never has; they now compare with
the one cut checks#gather verified as this run's (the edit step's file when it handed one, else the version's preview).
`checks-copy-consistency-rereads-a-version-preview.json` (same recipe, `checks#copy-consistency`, Dec 11 2026): the reread after the consumers refused any
gather proof not of kind current-producer-local-copy; it accepts a version-preview proof too (the same complete-bytes, SHA256, length and fingerprint reread).
`checks-verdicts-made-list-is-optional.json` (same recipe, `checks#verdicts`, Dec 11 2026): the made list is read from the edit step with omit_if_missing, so a check run with no
edit step failed binding-missing instead of making the list from the given version.
`checks-gather-hands-the-versions-own-parts.json` (same recipe, `checks#version-preview` and `checks#gather`, Dec 11 2026): the player program writes the version's saved edit and
the cutter's timeline of it beside the preview (`<preview>.edit.json`, `<preview>.timeline.json`); gather hands them as `edit` and `timeline`, and takes the script from the
piece's script row `thing:ethos:script:<piece>`. Not handed: words and geometry, which the version does not hold for its current edit (its checks/ files are the v23 final's).
`checks-gather-hands-the-versions-geometry-words-and-caption-layer.json` (same recipe, `checks#version-preview` and `checks#gather`, Dec 11 2026): a version is a recipe, so its parts are made from it
beside its preview (version-parts.mjs): the geometry of every clip (clip_geometry.py), the cut's timed words (each spoken placement timed by the word timer, in the cut's seconds) and the
caption layer the edit names (overlay, its timeline, the spec of the request that drew it). Gather hands geometry, words and spec, answers `version_parts` for the render check and reads
the selected content format from the piece row (`facts.chosen_format`).
`checks-measure-the-version-with-its-layers-burned-in.json` (same recipe, `checks#version-preview`, Dec 11 2026): the checks measured the version's flat
preview, which holds picture and sound only (the page lays captions and graphics over it at play time), so no check could see a caption or a graphic. The step
passes `--checks-out <work place>/.git/scratch/<piece>/checks/<run>` to the player program, which answers the composite (the flat with every layer burned in,
made once there under its recipe's identity, never written over, its made-from record naming the version) as the cut, and names the flat beside it.
`checks-gather-resolves-the-pieces-chosen-format-as-a-library-id.json` (same recipe, `checks#gather`, Dec 11 2026): a piece row's `facts.chosen_format` is a bare format id (`format:...`), a row of the piece's own database's format_references; gather names it `<database>.format_references:<id>` so the selected-format pacing rows can be read.
`checks-a-version-given-as-cut-is-measured-and-not-fixed-by-this-run.json` (same recipe, `checks#failed` and its two edges, Dec 11 2026): a run given a version as `cut` measures it and ends after its verdicts; the fix loop belongs to the edit workflow (it reads read-records#rows). `checks#failed` answers `fix`; the edges to the fix loop and to done read it.

Sound and picture from the kept library, per beat (Dec 11 2026). Jibran: "its not jsut about music its that u giusy ddnt
do all this otehr stuff" (music, sound effects, transitions, overlays, motion graphics). Two records of the `changes` form:
- `edit-lays-kept-sound-and-picture-per-beat.json` (workflow:make-one-piece-edit: `edit`, `edit#again`, their compiled
  `#checks` and `#wrong`, and `edit#continue`): the edit answers a required `sound_and_picture`, one entry per script beat
  with `music` (a kept music_track chosen by the kind of video its kept purpose names: `video_kind` and the purpose words
  `fits`), `sound_effects` (kept sound_effect cues at their seconds), `transitions` (each join) and `overlays` (kept graphic
  or motion_template pictures), each `used` with its items or `declined` with `why`. The shape refuses an empty layer; the
  added rules (compiled by `read-data/check-bindings.mjs checkSteps`, which reproduces the live compiled checks before the
  rules are added) refuse a beat with no entry, a named id that is not a kept asset `edit#assets` read, a sound effect or
  picture missing from `assets_used` (what workflow:lay-kept-sound-and-motion-over-a-cut laid), and a music `fits` that is
  not words of a kept purpose. `edit#continue` keeps an approved part's layer unless the person's words ask, and gives a
  changed part the full layer. Tested by `test/edit-lays-kept-sound-and-picture.test.mjs`.
- `checks-measure-sound-and-picture-from-kept-assets.json` (workflow:make-one-piece-checks: `checks`, `checks#again`):
  a result for the required Video check `sound-and-picture-from-kept-assets`, measured on the rendered cut.
- `edit-continue-lays-music-and-effects-with-add-placement.json` (workflow:make-one-piece-edit: `edit#continue`): the step
  said tool:continue-an-existing-cut had no operation that adds a music or effect placement; its `add-placement` operation
  does (role music or effect, the kept row's Files identity, start, in, out, volume). The sentence now names it.

Each part's clock, and every element in its order (Dec 11 2026). Jibran: "if it is lmore a really cniemtatic or steoyr
telling based and shtuff hte music might go first ... but a video liek this tennis one in education teh music palcement
doesnt really matter to hapen first". `edit-chooses-each-part-clock-and-every-element-in-order.json` adds `edit#clock`
(per part: music, voice or action), `edit#layer-order` (the order for the video type, read from the kept row
thing:trillion_x_pursuits:edit_layer_order:by-video-type, made from the research
research:trillion_x_pursuits-2026-12-11-editing-element-order-by-video-type), `edit#layers` (a loop that decides one layer
at a time in that order, its body `workflow:make-one-piece-edit:decide-one-layer`, added with the corrector's new
`added_use`) and `edit#route` (the fresh path to `edit`, a prior cut to `edit#continue`). The per-beat `sound_and_picture`
answers all 17 element groups and names every thing with its step (kept, held, generated, made), things id, Files identity
and database; the new `thing` catalog of recipe-check-kinds.json reads each id in its owner's own database.
`checks-measure-every-element-by-its-clock.json` makes the required check run check-a-rendered-video's layer modules.

`sound-effects-are-a-ceiling-not-a-quota.json` and `edit-lays-sound-effects-on-payoffs-up-to-four.json` (team-lead, Dec 11 2026 3:4x PM CST) fix the count those two records set.
- The research's "two to four sound effects on payoffs" (Q26, Q32) is a ceiling and a target, never a quota, and it is not Jibran's rule.
- The required check `checks` and `checks#again`:
  - fails more than four effects;
  - fails an effect that is not on a measured payoff;
  - fails a beat that neither uses effects on such a payoff nor declines with a measured reason;
  - passes a cut with no payoff and no effect.
- The edit's layer step (`decide` in `workflow:make-one-piece-edit:decide-one-layer`, changed through `inside`) lays at most four, on payoffs only. A beat with no payoff declines with what was measured.
- Calibration:
  - arm-start 1f:d79670bd and inside-out 1f:867e8b66 have no effect, declined because no ball is hit. Both pass.
  - Ethos Part 3 1f:563c0b8b has two effects on contacts measured at 30.087 s and 39.700 s. It passes.

One Draft workflow per recorded path (Dec 11 2026). `the-recorded-path-drafter-keeps-one-draft-per-path.json`
(workflow:turn-a-recorded-path-into-a-workflow, `match` and `draft`): the draft step wrote one Draft `workflow_recipes` row per
recorded AI tool call, 21,082 rows from 435 recorded paths in three days, and `wf find` and `wf kinds` read every row with a
definition, so with 18 sessions reading together they timed out after 120 s. `draft` now keeps one Draft row per recorded path,
`workflow:<path_id>`, holding the path's steps as `do-N` (with `notify-N`, `approve-N` and `not-approved-N` for a step that
sends to the lead) chained by `always` edges, and leaves out a step the recorder labelled `read with ...` (it changed nothing).
A path with nothing to draft keeps no row. Recording a path again updates its Draft while the Draft keeps every step it had;
a Draft that was promoted is never overwritten. `match` counts the steps to draft without the read steps. Apply with
`do-work/correct-checks-read-bindings.mjs --correction the-recorded-path-drafter-keeps-one-draft-per-path --database D --by ACTOR`.

`checks-gather-hands-the-versions-plan.json` (2026-12-12) adds the version's plan to the request `checks#gather` builds: the player writes the version's `plan.json` (`src/rebuild/timeline/plan.json` in its file map) beside its preview as the part `plan`, and gather hands it to tool:measure-a-cut-against-its-limits as `version_plan`, where `same_recording_framing` reads each segment's `composition` as the reason its recording is framed as it is. Applied by `do-work/correct-checks-read-bindings.mjs`; the corrected step hash is proved with `correctedDefinition` (changes once, nothing on a second apply).

Withdrawn is a kept task status (Dec 12 2026). `consent-stack-keeps-the-withdrawn-status.json`
(workflow:make-a-database-for-each-pursuit, step `consent-stack`): the status list every pursuit database is made with
(`task_statuses`, inserted by the step's SQL, which `sql/consent-stack.sql` is the byte-for-byte copy of) had no `Withdrawn`
row, so `tool:workflow-run-cancel` could not withdraw a task: its write failed on the foreign key
`calendar_tasks_status_is_a_kept_status`. The row is added beside `Landed, not live` (mark todo, closed, not done, place 12) and the
file is regenerated from it. The cancel tool carries no insert of its own. Applied with
`do-work/correct-checks-read-bindings.mjs --correction consent-stack-keeps-the-withdrawn-status --database D --by ACTOR`;
applying it again changes nothing. A database made before this still needs the row once.

The Pikzels credits gate reads the account through `workspace_read` (Dec 12 2026).
`pikzels-budget-reads-the-account-through-workspace-read.json` (workflow:make-one-piece-of-content-from-audience-to-publish, step
`titles-and-hooks#pikzels-budget`): the Pikzels server (https://api.pikzels.com/mcp) folded its read tools into one tool,
`workspace_read`, called with `{request: {operation}}` (account_get, chat_list, persona_list, style_list, ...). The step called a tool
named `account_get`, which the engine answers "No tool has this id on this computer", so it said remaining 0 and no paid cover
was ever allowed. It now calls `workspace_read` with `operation: account_get`; the credits are still read from
`structuredContent.credits`. Measured on this Mac after the correction: `{remaining: 1702, monthly_limit: 25000, spent: 605,
credits: 1702}`. The content row is 1.9 MB, over the 1,114,112 bytes the engine door takes in one request, so
`do-work/correct-checks-read-bindings.mjs` could not write it through the door; the record was applied by the same applier with
`applyCorrection`'s `sqlRows` given the computer's own SQL reader (`sqlReader()` of `tools/run-sql-in-my-database`). The step's
other words that name `account_get`, `persona_list`, `style_list` or `chat_list` (answerer instructions of `titles-and-hooks` and
of workflow:choose-and-package-a-long-video-idea-then-read-where-viewers-leave) still name the old tool ids.


A versioned keep projects only a saved version. `keep-a-thing-projects-only-recorded-versions.json`
(`workflow:keep-a-thing`: `keep`, `recorded` and the record exit edges) prepares a change from the
requested ref's immutable content and names that read's parent and sequence. The merge owner's
transaction alone writes its version, ref and projected thing. The keeper verifies that saved
version before writing requested links; a stale or failed record fails the keep without writing
`facts.version_pending` or leaving an earlier row change behind. Native version fields, unrelated
facts, authorship metadata and superseded identities are preserved. A first versioned keep also
records its version; explicitly nonversioned kinds retain their existing row writer.

This correction accompanies the merge owner's full-content origin guard: replacing an existing
version names `parent` or `expected`, while an atomic `set` can apply to the head it reads.
Apply the keeper correction through the existing guarded corrector before enabling the owner
guard, and verify the native keeper result and installed source identity through the production
owner. `test/keep-projects-only-recorded-versions.test.mjs` executes the observed SQL and corrected
SQL against the merge owner's database fixture, including read/write races, failed receipts,
branch isolation and canonical fields missing from a drifted projection. The observed steps are
a test fixture, not a competing workflow definition.

`update-step-names-the-rule-rows.json` makes the update step of `workflow:make-a-correction-hold-everywhere` ask for one line naming the rule's standing_rule and grade_rule rows in a row-generated place, nothing in a hand-kept file, and a `names_rows` list on each update (Jibran, Dec 12 2026: one source of truth; grade_rule:a-rule-lives-once-as-its-rows). Its test is `test/update-step-names-the-rule-rows.test.mjs`.

`research-reaches-its-landscape.json` makes the research step of `workflow:research-brief-and-study` state its landscape: the whole, its size, how that size was counted, the person's examples as points inside it, and each node with what it gathered. Its checks count the different sources read against the declared size (check kind `distinct-reach-the-number-at`) in place of "at least five different sources" (standing_rule:a-named-example-is-one-dot-cover-the-whole-landscape, Dec 13 2026). Test: `test/research-reaches-its-landscape.test.mjs`.

`choose-the-clip-reads-the-b-roll-step-standing-rules.json` (Dec 13 2026) makes `choose-the-clip` and `choose-the-clip#again` of `workflow:make-short-videos-from-footage` read the owner's active standing rules whose applies_to names the b-roll step (the read `workflow:find-b-roll-on-the-internet-archive` broll#rules makes) beside the business's own `b_roll_rules`, so a rule such as `standing_rule:broll-is-pulled-from-the-visual-index` reaches every short this workflow makes, and every piece `workflow:make-the-piece-without-waiting-for-the-person` makes through it. No rule's words are copied into the steps. Test: `test/choose-the-clip-reads-the-b-roll-step-standing-rules.test.mjs` (fails on main, no record; passes 5 of 5 after).

`checks-gather-measures-the-versions-own-parts-and-files.json` (2026-12-15) makes `checks#gather` measure a version given as the cut by its own parts: its edit, timeline, geometry, words, overlay spec, plan and file map replace whatever the caller handed, and a part the version could not make is left out with the player's reason as the not_run reason. The player now names its `<preview>.files.json` as the part `files`, which gather hands to tool:measure-a-cut-against-its-limits as `files` (read by `grade_files_not_held_by_identity`). The spoken beats are handed as the script beside any timeline; the measure still uses the timeline's own texts when its segments carry words. Case: run 1797273027-25976314088000, version 1f:28ccd04b, where the edit step's working edit.json was measured, grade-files-held-by-identity failed 16 against 0, and final-words-match-the-outline was not run. Applied by `do-work/correct-checks-read-bindings.mjs`; proved by `test/checks-gather-measures-the-versions-own-parts-and-files.test.mjs`.

`checks-ask-hands-its-failures-as-json.json` (2026-12-15) makes `checks#ask` hand workflow:answer-a-question-before-it-reaches-the-person the failed results as JSON (`op:core.stringify` with `format: json`). It used `op:core.to_string`, which writes a list as the text [Array], so runs 1797273027 and 1797338226 asked a generic question with nothing saying which check failed. Applied by `do-work/correct-checks-read-bindings.mjs`; proved by `test/checks-ask-hands-its-failures-as-json.test.mjs`.

`question-link-is-a-filled-verified-pattern.json` (2026-12-15) makes workflow:answer-a-question-before-it-reaches-the-person's `build-action` fill every `{name}` of its `deep_link_patterns` row from the caller's `link_values` (and `{domain}` from `link_domain`; a placeholder with no value leaves no link), and makes `check-link` read the rows build-action returned: a link is verified only when its row says `link_verified`, it is https and no `{name}` is left. check-link read `output.rows.0.link_verified`, so run 1797273027 (no pattern named, no row) failed with binding-missing instead of ending at `ended-no-verified-link`. Proved by `test/question-link-is-a-filled-verified-pattern.test.mjs` (on PGlite).

`checks-ask-links-the-review-and-rewrites-a-held-question.json` (2026-12-15) makes `checks#ask` name the `deep_link_patterns` row `trillion-x-pursuits:review-a-version` with the piece and version `checks#version-preview` rendered, and makes it a do-while loop (at most 3 passes) that asks again while the question workflow ended held by the voice judge or the copy review. Run 1797338226's held question fell to the content workflow's `checks#gate`, which refused for want of a ready cut. Proved by `test/checks-ask-links-the-review-and-rewrites-a-held-question.test.mjs`.

`question-delivered-names-its-reply-key.json` (2026-12-15) makes workflow:answer-a-question-before-it-reaches-the-person's `ended-delivered` also return the `reply_key` its `contact` step made (the notice's `details.reply_key`) and the notices store `deliver` wrote to (`notices_credential`, the same binding `deliver` uses). It only adds; every field a caller read before is unchanged.

`checks-wait-on-the-persons-answer.json` (2026-12-15) makes `workflow:make-one-piece-checks` wait for the person's own answer once `checks#ask` delivered a question: an edge from `checks#ask` (only when a pass says `sent: true`) to `checks#his-answer`, an ask addressed to `person` that the question workflow precedes (the `person_steps_go_through_the_door` rule), then `checks#his-words`, a program that reads his words from the notice row itself (`answer_text`, `answered_at`, matched by id and `details.reply_key`) and fails when the notice holds no answer, then `checks#done`. Before it, a delivered question ended the checks with nothing waiting, and the content workflow's `checks#gate` failed at `checks#refused` for want of a ready cut (runs 1797273027-25976314088000 and 1797338226-78975553431000, notices 494 and 495). Proved by `test/checks-wait-on-the-persons-answer.test.mjs`.

`check-the-sort-reads-its-inputs-from-stdin.json` (Dec 16 2026, 8:15 AM CST): `check-the-sort` of
`workflow:bring-a-shared-checkout-back-to-main` handed its whole facts list and whole sort to its program as two argv strings,
so a checkout with 7,622 changed paths failed with Argument list too long (os error 7) before the program ran (run
1797428118). Both values now reach the program as one JSON object on `input.stdin`, a nested binding the engine resolves and
writes to the program's standard input; the checks and the answer are unchanged. Test:
`test/check-the-sort-reads-its-inputs-from-stdin.test.mjs` runs the corrected program on 12,000 paths (more than twice the
1 MiB argument limit; its size check is 2 MiB of input, the corrected program has no limit) and holds its four refusals.
Applied by `do-work/correct-checks-read-bindings.mjs --correction check-the-sort-reads-its-inputs-from-stdin --database D --by ACTOR`.
Other steps that pass a stringified step output on argv (`check-the-landing` of the same recipe among 26 steps of 12 recipes,
found by reading `definition` for `op:core.stringify` in an `argv` binding) carry the same limit and are each corrected by their own record.

`a-screen-job-may-name-the-address-to-open.json` (Dec 16 2026, 8:40 AM CST): the `say-the-thing` step of
`workflow:do-a-thing-on-the-macs-screen` takes an optional `url`, the http or https address `tool:click-on-this-macs-screen` opens in the
named app with action `open`. The field was first added to the stored row by a direct UPDATE (run 1797422705 opened the review
page in Arc with it), so no source held it. The record is that change as reviewed source: its original hash is the step without
the field and its corrected hash is the stored step, so applying it to the row as it is now changes nothing (read back:
`changed: false`) and applying it to a row rendered without the field adds it. Test:
`test/a-screen-job-may-name-the-address-to-open.test.mjs`.

`question-grant-id-is-never-null.json` (Dec 16 2026): `covered-check` of `workflow:answer-a-question-before-it-reaches-the-person` wrote
the grant that covered a question with the id `'grant:auto-setting:' || md5(run_key || purpose)`. A caller that gave no `run_key`
(every caller so far) made that id NULL, so the insert failed on the not-null id after the person's own approval setting had already
covered the question (run 1797411594-97766170765000). The grant is now keyed by the run when one is given (the key it always had) and
otherwise by the person, the scope and the purpose, so one covered question is one grant however many times it is asked, and
`recorded_by` names the run or `no-run-key` instead of NULL. A question that reaches the person writes no grant, as before. Proved by
`test/question-grant-id-is-never-null.test.mjs` (on PGlite); apply with `checks/requests/question-grant-id-is-never-null-20261216.request.json`.

`content-steps-answer-the-creator-vocabulary.json` (Dec 17 2026, apply-what-a-creator-teaches run 1797515103-17032363897000): the idea,
hook and script steps of `workflow:make-one-piece-of-content-from-audience-to-publish` take the craft a creator vocabulary names as
required answer fields, each with a rule that refuses an answer without it. The idea answers `evergreen_or_trending`, `validated_by`
(each with its source and why) and `rides` (trending audio, a stitch or remix, or an own piece it repurposes; empty when none); each
hook answers `opening_kind` (a `cold_open` starts inside the action); the package answers `thumbnail_test` (start, covers, why); the
script answers `stakes` on one of its beats, `re_hooks` on its beats, and `link_to_next` (but or therefore) on every beat. Read against
the accepted script of run 1797338226, every beat's devices were empty, and stakes, but/therefore and repurposing appeared nowhere in the
definition. The new check rules are appended after the ones each checked step holds (S#checks, S#wrong, S#again#checks, S#again#wrong
and idea#parse#checks), so `changeAtPath` now grows a list by one value when the last key is the list's length and no `value_before`
is given. Runs started on the earlier revision keep the definition.json they started with. Test:
`test/content-steps-answer-the-creator-vocabulary.test.mjs`. Applied by
`do-work/correct-checks-read-bindings.mjs --correction content-steps-answer-the-creator-vocabulary --database D --by ACTOR`.

`checks-judge-crops-by-picture-detail.json` (Dec 17 2026, run 1797338226): `piece_required_checks` `no-upscaled-low-quality-sources`
(Video) can name a format in `threshold.bar.detail_measure.measured_instead_for`; for that format a crop is judged by the measured
detail on the person (`format_references` `reference.framing.detail`: floor, band_from, blockiness_max, brisque_max), not by the
1.25x cap (the person, Dec 2 2026: "i meant zoom... not sure if pixel density is same"). The gather still handed clip-quality
`max_scale` 1.25 and never asked for `picture_detail`, so a Dec 4 short failed 9 of 9 clips on the cap alone, and a ruling to widen
every clip came from it. When that row names the visual format, `checks#gather` now drops `max_scale` from the clip-quality rule
(`tool:check-clip-scale-and-bitrate` takes it as optional and keeps the bit-rate floor) and adds the check `picture-detail` (measure
`picture_detail`) from the format's detail rule; a format row with no floor is named in `not_run`. Test:
`test/checks-judge-crops-by-picture-detail.test.mjs`. Applied by
`do-work/correct-checks-read-bindings.mjs --correction checks-judge-crops-by-picture-detail --database D --by ACTOR`.

`edit-reads-the-formats-style-row.json` (Dec 17 2026, task finding-no-style-rows; the person, Dec 10 2026 about 6:51 PM CST: "this is not
a skill issue, its a style instruction issue. we dont have anything that is saying what style to do at all"): each format's style row
is `reference.layer_plan` of its `format_references` row (kind `layer_plan` in the pursuit's `where_each_kind_lives`), one entry per
layer of the kept edit layer order, each pointing at its owner rows and never copying them. The new step `edit#style` reads the
entries for the layers of the piece's kept order (the same direct read as `edit#format-devices`); `edit#layers` is handed them as
`style`, each layer answers the entry id it followed, and two rules (covers, subset-of) refuse a layer the row sets that names none
and a name the row does not hold. A format with no `layer_plan` reads no rows and both rules hold. Test:
`test/edit-reads-the-formats-style-row.test.mjs`. Applied by
`do-work/correct-checks-read-bindings.mjs --correction edit-reads-the-formats-style-row --database D --by ACTOR`.

`edit-fix-continues-the-head.json` and `checks-programs-run-from-their-file.json` (Dec 17 2026, task t8k-workflow-cannot-be-skipped;
the person, Dec 9 2026 about 1:45 PM CST: "it could skip the workflow which again shouldnt be structurally possible"): after failed
checks, `edit#fix` of `workflow:make-one-piece-checks-fix-once` rebuilt the cut with tool:assemble-a-plan-into-a-cut and handed in
rendered files (`cuts[].file`), `checks#regather` measured that file with a 23 KB copy of an older gather program that cannot measure
a version, and `checks#reverdicts` wrote the verdicts under the version before the fix. Now `edit#fix` continues the piece's head with
continue-cut.mjs `--phase make-a-version`, each operation citing a failed check, and hands in `cuts [{version, ref}]`, `made` and
`prior` (no file property is left in its hand-in); `edit#fix#keep` keeps that version (keep_handed_version, the piece from
`input.piece_id`, else the edit's made piece); the new `checks#reversion-preview` makes its preview; `checks#regather` runs the same
gather program as `checks#gather`; `checks#reverdicts` writes under `edit#fix`'s made version. The gather and version-preview programs
name the person's databases and folders, so they moved byte for byte out of the checks row into the person's own hooks lib
(`gather_what_a_versions_checks_measure.py`, `make_a_versions_check_preview.py`, with their own test there), and each of the four steps
runs its file's committed bytes through `committed_hooks.py`; the records name each program only by its first line and its end. Test:
`test/edit-fix-continues-the-head.test.mjs`. Applied by `do-work/correct-checks-read-bindings.mjs --correction NAME --database D --by
ACTOR`, checks-programs-run-from-their-file first.

`make-matched-movement-clips-reads-under-its-runs-own-label.json` (Dec 17 2026, lead decision): step `prepare` of
`workflow:make-matched-movement-clips` declares `files_read` {prefix `matched`, cap_bytes 2270000000}, so wf releases `matched-RUN` for each
run at its start (caller-read-budget.mjs releaseForARun) and `make_matched_clips.job_spec` reads under it when the input names no
`stream_caller`; no shared label is released to bind to one run. Test: `test/make-matched-movement-clips-reads-under-its-runs-own-label.test.mjs`
and `tools/track-and-compare-movement/test/test_job_reads_under_its_runs_own_label.py`. Applied by
`do-work/correct-checks-read-bindings.mjs --correction make-matched-movement-clips-reads-under-its-runs-own-label --database D --by ACTOR`.

A recipe is written only from what was read (Dec 17 2026). `consent-stack-refuses-recipe-writes-not-from-what-was-read.json`
(workflow:make-a-database-for-each-pursuit, step `consent-stack`): `refuse_stale_recipe_writes` refused a stale read time and an
unnamed step removal but only recorded a write that named no `recipes.read_kept_at`, and it recorded the database's own nested
embedded-copy refresh as such a writer; it lived in one database with no source. The consent stack now carries it: an outside write
(`pg_trigger_depth()` 1) that changes what a recipe does and names no read time is refused with words that say how to name it, a
nested write the database makes itself is not asked, every change still moves `kept_at`, and `recipe_writes_without_read_time` is
dropped. Test: `test/consent-stack-refuses-recipe-writes-not-from-what-was-read.test.mjs`. Applied by
`do-work/correct-checks-read-bindings.mjs --correction consent-stack-refuses-recipe-writes-not-from-what-was-read --database D --by ACTOR`,
and its section of `sql/consent-stack.sql` run in each database that keeps `workflow_recipes`.

The run store leaves the wf folders (Dec 17 2026, retire-dot-trillion, coordinator 11:08 AM CST). `move-a-local-folder-sends-with-the-workshop-walker.json` (workflow:move-a-local-folder-into-files, step `send`): the step ran send-a-local-folder.mjs from the copied-tool registry, which the work-lives-in-one-place guard refused at 10:36 AM CST; the program now lives in the Workshop (`tools/live-namespace/do-work/send-a-local-folder.mjs`, PR 1314, 78e8d8ca82) and the step runs it from the installed tree its run names in `workshop_tree.json`, with a `--state` scratch folder. `place-each-allowed-clip-works-in-the-video-editing-projects-scratch.json` (workflow:place-each-allowed-clip-where-the-site-reads-it): nine steps fetched, read back and published clips through `~/.local/state/wf/sessions/clip-placement/clips`; they now use `/Users/brianakhtar/dev/video-editing-projects/.git/scratch/clip-placement/clips`, the video-editing project's declared scratch place. Each applied by `do-work/correct-checks-read-bindings.mjs --correction NAME --database D --by ACTOR`; the applier names the recipe's `kept_at` as the read time and reads the row back.

`release-takes-an-ios-platform.json` (Dec 17 2026, gateway-move-3 run 1797517037-35952493705000 waiting at finish-what-remains):
`workflow:release-a-mac-app-with-apples-own-tools` released only Mac apps. Its input now takes `platform` (`mac` or `ios`; absent
is `mac`), and `scheme` and `lane` are required only when `platform` is not `ios` (the engine's JSON Schema check holds `if`/`else`).
On `ios`, `check-the-mac` and `check-the-mac-again` read the vault names from `ios/app-store/listing.json`
(`build.identities_held`, `app_store_connect.key_held_name`) and need node and xcodegen; `build` runs the app's own
`node scripts/ship-apple-app.mjs ios/app-store/listing.json upload` (a pinned origin/main archive, a Keychain made from the vault
for that one run, App Store Connect, the listing's TestFlight groups) and answers route `uploaded` with the commit, version, build
number, build id and TestFlight readback from the script's `build.json`; `uploaded` goes to the new return `released-to-testflight`.
The Mac programs, edges and checks are the original's. Applied by
`do-work/correct-checks-read-bindings.mjs --correction release-takes-an-ios-platform --database D --by ACTOR`.

`question-action-may-be-a-command.json` (Dec 17 2026): run 1797529802-30981805604000 of
`workflow:answer-a-question-before-it-reaches-the-person` asked the person to run a shell script; its judge, voice and copy review
passed, but its action was a command, not a page, so it named no `link_pattern`, `check-link` answered not verified and the run
ended at `ended-no-verified-link` without sending. The input now takes `command` (`text`, `where_to_run`). When `check-link` is
not verified, `check-the-command` runs: an ask with a link pattern, or with no command, still ends at `ended-no-verified-link`; a
command is refused at `ended-command-refused` (never echoed) unless it is one line, names an absolute path, every path it names is
absolute and exists on the computer that checks it, and no pattern of the one secret list
(`tools/read-what-is-on-screen/read-data/rules.json` `secret_patterns`, read from the run's own Workshop tree, `WF_WORKSHOP_PLACE`)
matches it. `compose-text` joins the judged words and the command, verbatim in a code span, where it joined the link. Applied by
`do-work/correct-checks-read-bindings.mjs --correction question-action-may-be-a-command --database D --by ACTOR`.

`question-action-may-be-done-in-person.json` (Dec 17 2026): run 1797531912-50486211745000 asked the person to sit at the Mac in
front of its camera; the judge answered `holds` a device in their hand with a one-line `what_only_they_can_do`, the caller named
no link pattern, and the run ended at `ended-no-verified-link`. An ask done in person opens no page, like a command.
`check-the-command` and `ended-command-refused` become `check-the-action` and `ended-action-refused`: an ask with a link pattern,
or that is neither a command nor needs a device in the person's hand, still needs a verified link; a command is checked as
before; an in-person action is the judge's `what_only_they_can_do`, refused unless it is one line with no match in the one secret
list. `compose-text` joins the judged words and the action.

`question-voice-shape-refusal-is-not-held.json` (Dec 17 2026): in run 1797531642-92497463983000 an answer to
`voice/current-copy#review/review` missed its shape (a reason of 27 characters under 30); the refusal surfaced as a failure of
the `voice` action and `voice` `on_failure` went to `ended-held`, so the run ended completed as if the voice judge had held the
words. That edge now carries a condition: it is taken only when the failure's words do not say an answer does not fit what it
asks for, so a shape refusal ends the run failed and names the refused answer. Both applied by
`do-work/correct-checks-read-bindings.mjs --correction NAME --database D --by ACTOR`, in-person first.
