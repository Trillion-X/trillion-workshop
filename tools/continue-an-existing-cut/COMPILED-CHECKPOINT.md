# Continue a completed compiled cut

Use this route when a real completed layout already contains the accepted cut
clock, spoken words, graphics and audio, and repeating the planner would lose
that progress or depend on a retired source input. It is a continuation of the
same workflow run, not a new workflow and not a replacement word transcription.

The owner commits settings containing `source_job` (the ordinary immutable
continuation job), a new `revision_root` below that run's `revisions` directory,
the accepted `framing_rule`, exact raw byte/SHA256 pins for `layout` (`edit`,
`timeline`, `words`, `spec`, `framing`), and `dependencies` covering exactly every
local audio/LUT file referenced by the edit. `missing_inputs` records historical
source-word pins that are now absent; no substituted content is accepted.

`full_fit_recordings` names an original recording and an existing `anchor_clip`.
The compiler accepts a common full-picture fit only if the anchor's measured
extent is too large for every allowed crop. Raw numeric LUT grids and colour
encodings must agree before the common treatment is applied. An upscaled window
can return to its original recording only when both the saved framing and the
narration's picture metadata corroborate the exact source range. The cut frame
count and source-time meaning do not change.

`picture_replacements` names an existing source `key`, its `from` and accepted
`to` identities, and its `why`. It affects picture segments only. Existing audio
underbeds retain their original identity. Every hold inherits its actual previous
picture's treatment; its held source time and frame count remain fixed. Other
temporal or arbitrary edit operations are refused.

Run the committed entrypoint:

```sh
node tools/continue-an-existing-cut/do-work/prepare-compiled-checkpoint.mjs \
  --settings /absolute/owner-settings.json --out /absolute/new-evidence-folder
```

Preparation validates all pins before writing, verifies the inputs again after
copying, and creates an append-only revision with a normal `continuation-job.json`,
`checkpoint-lineage.json`, the derived edit, byte-identical timeline/cut words/spec,
and verified copies of all declared JSON/audio/LUT inputs. It creates no final
video. The original files and missing-input recovery contract remain unchanged.

Use the normal continuation `inspect`, `prepare-runtime` and `storyboard` phases
with that generated job. The storyboard keeps its exact captured dependencies as
well as its actual rendered frames, sheets and layout snapshots. Its keep-only
recovery can read external files only from that exact checkpoint manifest.

After reviewing the corrected storyboard, add its verified `kept-storyboard.json`
raw pin (`path`, `bytes`, `sha256`) as `checkpoint.storyboard` in the owner's job.
Run `build-checkpoint`. It verifies the storyboard covers the same edit, timeline
and graphics; reads fresh geometry; applies the original person/layout checks;
renders the frozen graphics and audio with the established media renderer; runs
the original wholeness/local check gates; and keeps the deliverable and declared
inputs with the existing keeper. It does not call the planner, voice generator,
word timer or background quality planner. Source-word loss stays explicit in the
lineage. The original downstream review and publishing workflow still applies.
The exact preceding `kept-storyboard.json` producer receipt is a pinned declared
input to the final keeper as well, so its own after-keep evidence remains durable.

A full render writes `render-receipt.json` before keeping. If keeping fails, pin
that exact receipt as `checkpoint.render_receipt` and run `keep-checkpoint` with a
new phase output folder. This verifies and keeps the same existing rendered bytes,
including the receipt itself, then moves the deliverable to its original declared
destination. It never renders again to retry file metadata. An existing final,
changed artifact, changed checkpoint or competing continuation claim refuses.

When keeping must run through a separately admitted managed sender, use
`render-checkpoint` instead of `build-checkpoint`. It performs the same render and
completion gates, then stops at that identical durable `render-receipt.json`
boundary before starting any sender or keeper. Its result reports `rendered: true`,
`kept: false`, `approved: false`, the unfinished path and `next_phase: keep-checkpoint`;
it does not expose the unfinished file as a delivered final. Pin the receipt,
confirm its exact declared files through the normal Files route, and use the
existing `keep-checkpoint` phase with the reviewed receipt adoption. That phase
still runs the real keeper and only moves the final after successful keeping.
Default `build-checkpoint` behavior is unchanged, and neither route completes the
original downstream review or publishing workflow.

The successful producer preserves three distinct edit representations. `edit` is
the immutable captured plan; `render_edit` is the exact input passed to the media
renderer, including its temporary Files roads. After rendering, `actual_edit`
normalizes only those proven roads back to their Files identity and `/audio`
suffix, with every timing, source, grade and audio field checked against the plan.
If the graphics renderer genuinely omitted an optional sound, only that declared
placement is absent from a new durable actual edit. Otherwise `actual_edit`
references the unchanged captured edit. `actual_edit_evidence` pins all three
representations and records exact removed placements; the existing keeper keeps
the new evidence and any new edit before they are handed downstream. This does
not rerender or modify a video to make its metadata agree.

If another declared-input preservation pass is still active, `storyboard-samples` renders the same sampled pictures and graphics and writes the normal manifest and keep-list without starting a keeper. Its result explicitly records `kept: false` and `approved: false`. After that preservation finishes, pin the resulting manifest, sample edit, keep list and every artifact identity in a new owner job, then run `keep-storyboard` on those exact bytes. The final build still requires a real kept-storyboard receipt and visual review.

If sampling finished some pieces before a decoded-frame failure, `sample_recovery`
may pin a reviewed `existing-storyboard-sample-recovery/1` manifest. It binds the
unchanged original job, sample edit, all layout snapshots and every retained
piece/renderer sidecar. Each replacement must carry a successful, pinned still
diagnostic proving the exact original sample, source timestamp and encode settings.
The sampler copies the selected existing bytes into a new evidence folder, joins
only their video streams, and verifies the decoded pixel sequence and frame count.
It reads no source stream and rerenders no completed piece. Normal overlays,
contact sheets and the existing keeper then consume those verified pictures.
The recovery manifest and result, including the small original producer proofs,
are kept with the storyboard. Original failed outputs remain unchanged.

If a renderer defect requires a source correction after capture, `runtime_revision`
must pin a reviewed `minimal-cut-runtime-source/1` verification receipt. The
receipt binds the original and successor Git commits, the exact production-source
delta, every captured input, and the unchanged edit and frame count. The successor
may select another Workshop checkout; the interpreter, dependency policy and
environment stay fixed. A missing receipt, dirty source, undeclared production
change or different captured byte refuses before rendering. The original captured
job remains unchanged. The final keeper includes this receipt, both versions of
each changed production file, and the actual execution job alongside the original
captured inputs, so another continuation can reconstruct the source decision.
