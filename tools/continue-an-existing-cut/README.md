# Continue an existing cut

This tool resumes the cutter operation another session left behind. It preserves the original request and plan, the already generated voice takes, the Files caller, checks, keeper, and `made_by_run`. It does not create or answer a workflow run.

The owner's job settings belong in the owner's repository or store. The Workshop contains only this reusable mechanism. A job committed with a source step can run through `tool:check-a-commit-in-a-clean-checkout`: that tool executes the commands in the exact reviewed commit with its explicit `use-this-computer-as-you` capability. No caller command array or additional workflow-container permission is introduced here.

## Phases

| Phase | Work |
| --- | --- |
| `inspect` | Verify original identity and pinned JSON; inventory work, specifications, voice takes, competing claims and the expected final. No subprocess starts. |
| `prepare-runtime` | Verify the isolated cutter checkout has exactly the original installation's package manifest and lock, then reuse its held Node dependencies through a checkout-only symlink. No package code, installer or subprocess runs. |
| `inspect-streams` | Read the original caller and per-source stream status, then at most a 64 KiB head and tail range for each saved picture identity. No retry, decoder, release, render or keep occurs. |
| `timeline` | Run the existing installed cutter's `timeline` against that exact request and slug; retain its complete logs and structured answer. |
| `lay-out` | Claim this continuation and run the existing cutter's `lay-out` to prepare its edit, graphics, specifications and stills without encoding a final. This changes derived work files and must follow the inventory review. |
| `storyboard` | Read the saved edit, graphics specification and timeline; sample every picture span and every graphic, create contact sheets with the original grade and framing, and keep them through the original keeper before any final exists. This does not lay the cut out again. |
| `build` | Refuse any existing final, claim this continuation exclusively, recheck the inputs, then run the installed cutter's single-plan `build`. Its own checks, Files release and keeper remain in force. |

Run `inspect` first and review any existing final before deciding whether another build is necessary. `lay-out`, `storyboard` and `build` refuse an existing final and share the exclusive continuation claim. The cutter's layout phase can replace its own derived edit, graphics and stills, so inspect the work inventory first. Run `storyboard` on a successful layout when the original workflow requires a kept storyboard, then review its sheets. A claim left by a terminated process remains visible: inspect its recorded owner and the actual process before releasing it. This tool never steals a claim.

### Stream failure evidence

Use `inspect-streams` after an actual Files read failure, with the same pinned owner job. It reads source identities only from the saved edit, reopens them through the original request and caller, and captures global and per-record status before and after. Each of at most 32 identities receives one exact 64 KiB head range and, only when that response is valid, one exact tail range. It retains HTTP status, selected headers, refusal bodies, byte counts, hashes and a short hexadecimal prefix, without saving the source media. No retry or FFmpeg read-ahead obscures the failing request. The cumulative diagnostic media request bound is four MiB; a normal three-source cut asks at most 384 KiB.

The new output contains `observations.jsonl` as evidence arrives and `stream-evidence.json` after completion. The phase status `stream_evidence_collected` reports collection, while `ranges_valid` separately reports whether every asked range matched its exact content range and byte count. Neither proves decoding or approves a render. Budget, ownership and transport refusals remain intact; the helper never changes a label, release, proxy, source file or saved layout.

### Storyboard evidence

`storyboard` samples each saved picture span (including each `over.then` span) and any graphic event not already represented. The source's Files identity is reopened through the original request's Files stream and caller; an expired loopback URL is never reused. The installed media compositor draws each source frame with the saved grade, crop, framing and sharpening. Reframe tracks retain their original clock. The installed overlay renderer draws the saved graphic events at the matching cut times with transparency; the existing contact-sheet tool arranges the resulting pictures at their original aspect ratio. Captions, part tags and other graphics come from the saved specification.

The phase requires a static clip pipeline, optional source-frame holds and optional reframe tracks. It refuses transitions, speed changes, motion blur and unrecognized picture operations because a single-frame approximation would misrepresent them. It records the original edit/timeline/specification hashes and checks them again before keeping. A sample is representative storyboard evidence; it is not verification of the final encoded cut or of motion between samples.

The `storyboard-artifacts` subfolder of this phase's new output holds sheets, individual frames, a JSON manifest with the sample times, source identities, original wording, graphic coverage and look/framing fields, and a keep receipt. Its `layout` folder preserves the exact original edit, timeline and graphic-specification bytes because a later build can rewrite those scratch files. The original keeper keeps every generated video intermediary, the three layout snapshots, the sheets, individual storyboard frames and manifest as `intermediate`, with storyboard facts when its batch protocol is available. Every file must return a Files identity before the phase passes. The original scratch and saved layout are read only except for the shared continuation claim; the phase never generates voice takes or renders the full cut. Its Files identities and `kept_at` are evidence for the original workflow's storyboard requirement.

### Compare the final build with its kept storyboard

`tool:compare-a-built-cut-to-its-kept-storyboard` runs the adjacent read-only `compare-storyboard-layout.py` helper. It first verifies that the before files are the exact raw bytes recorded by the storyboard manifest. It then compares every JSON choice in the edit, timeline and graphics specification, preserving array order and JSON types. Only valid local Files stream URLs in fields named `source` become their existing `1f` identity, so a fresh stream port or session path does not count as a creative change. Text containing a URL, other fields, remote URLs, and URLs with a query or credentials are never normalized.

The before and after maps are JSON objects containing exactly `edit`, `timeline`, and `spec`, each an absolute path to its respective file. The native command can omit `--before` to use the manifest's saved `layout_snapshots`; give the before map when those snapshots have been retrieved to another computer.

```sh
python3 tools/continue-an-existing-cut/do-work/compare-storyboard-layout.py --storyboard /review/storyboard.json --before /review/before-files.json --after /review/final-files.json --out /review/layout-comparison.json
```

The new report retains the raw hashes and canonical hashes, every normalized source address, and precise JSON-pointer differences (up to 200 per file, with the total count). Changed choices return `ok: false`, `status: layout_changed`, and a nonzero exit; they require review before storyboard approval can be applied to the final build. Matching layouts return `matches_storyboard`. This result does not claim visual, audio, rights or publication approval. No input is modified and an existing report is never overwritten.

## Job settings

The job is JSON with exactly these fields:

```json
{
  "version": 1,
  "run": {"run": "original-run", "recipe": "workflow:original", "step": "edit"},
  "slug": "existing-plan",
  "request": {"path": "/owner/run/request.json", "json_sha256": "<canonical JSON SHA256>"},
  "plan": {"path": "/owner/run/plans/existing-plan.json", "json_sha256": "<canonical JSON SHA256>"},
  "supporting_json": [{"path": "/owner/run/devices.json", "json_sha256": "<canonical JSON SHA256>"}],
  "runtime": {
    "python": "/owner/existing-python/bin/python3",
    "workshop": "/owner/installed-workshop",
    "path_prefix": ["/owner/existing-python/bin", "/owner/existing-media/bin"]
  }
}
```

The exported `jsonDigest` function computes each pin from parsed JSON, recursively sorting object keys and preserving array order. Whitespace and final-newline differences therefore do not look like a creative change. The original files are never rewritten. Every `read_json` reference in the request and its supporting files must have a pin. `runtime.entrypoint_sha256` can additionally pin the installed cutter entrypoint observed by `inspect`; a later mismatch refuses before execution.

When the original word timer's exact model is already cached, `runtime.offline_models: true` runs the phase with `HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1` and `HF_DATASETS_OFFLINE=1`. This prevents model libraries from trying a remote revalidation. It does not select a different engine or model, download weights, change the original request, or alter proxy settings. A missing local model still fails through the original timer. Inspect the exact cached snapshot before using this setting; the phase receipt records it.

For a corrected cutter in an isolated source checkout, optional `runtime.node_dependencies` is `{ "source_workshop": "/owner/original-installation", "specifiers": ["@noble/hashes/blake3.js", "@noble/hashes/utils.js"] }`. These are imports the owner has checked the original tool needs. Run `prepare-runtime` as a committed step before layout, storyboard or build. It requires byte-identical `package.json` and `package-lock.json`, verifies each installed package's name and locked version, and resolves every named import inside that held package. A missing target `node_modules` becomes a symlink to the original tree's physical location; an existing entry must already be that exact symlink. It never replaces contents, downloads dependencies or changes either package file. The receipt records manifest hashes, versions, resolved entry hashes and symlink readback. Every later execution phase verifies the same tree before and after the cutter runs, preventing accidental fallback to dependencies from a parent project.

The request's `made_by_run` must equal `run`, its selected plan must be exactly `plans.folder/<slug>.json`, and its work/seen/specs folders must stay inside its original `scratch`. Both request layers must use existing voice takes. The program invokes only the fixed cutter entrypoint with `-I`, the chosen phase, the original request, and one slug. Its PATH begins with the owner's existing runtime folders and retains the host's remaining PATH.

## Invocation and evidence

```sh
node tools/continue-an-existing-cut/do-work/continue-cut.mjs --job /owner/committed-job.json --phase inspect --out /owner/check-output
```

The output folder must be separate from the original run scratch. Each phase writes `<phase>.json`. A cutter phase also writes `<phase>-started.json`, `<phase>.stdout.log`, and `<phase>.stderr.log`. The final stdout line contains `result`; an unsuccessful phase or invalid input exits nonzero. Every result retains the original run identity, input pins, observed cutter source hash, existing artifact metadata, process exit, and cutter answer when available.

A successful build is a rendered cut, not the completion of the owner's workflow. Its remaining visual review, audio review, publication and delivery steps still belong to that original run.

## Checks

Run `node --test tools/continue-an-existing-cut/test/*.test.mjs`. The tests use temporary original-run folders and a small Python fixture; they never read real assets. They prove that changed inputs and identity fail before effects, an existing final is preserved, claims cannot be stolen, canonical formatting does not break continuity, and actual subprocess results and logs survive both success and failure. Dependency fixtures cover matching-tree readback, missing and mismatched packages, ancestor fallback, foreign target contents and physical path preservation without executing package code.
