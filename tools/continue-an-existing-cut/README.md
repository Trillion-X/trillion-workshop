# Continue an existing cut

This tool resumes the cutter operation another session left behind. It preserves the original request and plan, the already generated voice takes, the Files caller, checks, keeper, and `made_by_run`. It does not create or answer a workflow run.

The owner's job settings belong in the owner's repository or store. The Workshop contains only this reusable mechanism. A job committed with a source step can run through `tool:check-a-commit-in-a-clean-checkout`: that tool executes the commands in the exact reviewed commit with its explicit `use-this-computer-as-you` capability. No caller command array or additional workflow-container permission is introduced here.

## Phases

| Phase | Work |
| --- | --- |
| `inspect` | Verify original identity and pinned JSON; inventory work, specifications, voice takes, competing claims and the expected final. No subprocess starts. |
| `timeline` | Run the existing installed cutter's `timeline` against that exact request and slug; retain its complete logs and structured answer. |
| `lay-out` | Claim this continuation and run the existing cutter's `lay-out` to prepare its edit, graphics, specifications and stills without encoding a final. This changes derived work files and must follow the inventory review. |
| `build` | Refuse any existing final, claim this continuation exclusively, recheck the inputs, then run the installed cutter's single-plan `build`. Its own checks, Files release and keeper remain in force. |

Run `inspect` first and review any existing final before deciding whether another build is necessary. Both `lay-out` and `build` refuse an existing final and share the exclusive continuation claim. The cutter's layout phase can replace its own derived edit, graphics and stills, so inspect the work inventory first. A layout is material for a storyboard review, not evidence that such a review or any required storyboard keeping has happened. A claim left by a terminated process remains visible: inspect its recorded owner and the actual process before releasing it. This tool never steals a claim.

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

The request's `made_by_run` must equal `run`, its selected plan must be exactly `plans.folder/<slug>.json`, and its work/seen/specs folders must stay inside its original `scratch`. Both request layers must use existing voice takes. The program invokes only the fixed cutter entrypoint with `-I`, the chosen phase, the original request, and one slug. Its PATH begins with the owner's existing runtime folders and retains the host's remaining PATH.

## Invocation and evidence

```sh
node tools/continue-an-existing-cut/do-work/continue-cut.mjs --job /owner/committed-job.json --phase inspect --out /owner/check-output
```

The output folder must be separate from the original run scratch. Each phase writes `<phase>.json`. A cutter phase also writes `<phase>-started.json`, `<phase>.stdout.log`, and `<phase>.stderr.log`. The final stdout line contains `result`; an unsuccessful phase or invalid input exits nonzero. Every result retains the original run identity, input pins, observed cutter source hash, existing artifact metadata, process exit, and cutter answer when available.

A successful build is a rendered cut, not the completion of the owner's workflow. Its remaining visual review, audio review, publication and delivery steps still belong to that original run.

## Checks

Run `node --test tools/continue-an-existing-cut/test/continue-cut.test.mjs`. The tests use temporary original-run folders and a small Python fixture; they never read real assets. They prove that changed inputs and identity fail before effects, an existing final is preserved, claims cannot be stolen, canonical formatting does not break continuity, and actual subprocess results and logs survive both success and failure.
