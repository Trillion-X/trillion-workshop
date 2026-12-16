# Select the rendered-video tool's public check names

Original task: `record:calendar-task:plan-one-piece-one-history:finding-required-checks-with-no-measurer`.

The current `workflow:make-one-piece-checks` asks its checker, in `checks` and `checks#again`, to select thirteen rendered-video checks for `sound-and-picture-from-kept-assets`. Four names in that sentence are Python module names: `motion_blur`, `text_size`, `sound_balance` and `sound_harsh`. The existing command-line selector uses the public keys `motion-blur`, `text-size`, `sound-balance` and `sound-harsh`. Its `_checks` function only loads known public keys, so the original literal list selects nine checks and silently omits four.

The correction changes exactly those four names in the two existing instruction strings. It does not change any check, threshold, stage, reviewer, approval, required flag, result writer, edge or media. The current CLI's behavior for unknown selections is a separate producer-owner finding; this record does not edit that tool.

The regression executes the existing CLI selector function with a recording module importer. It verifies that the original list omits four names and the corrected list selects all thirteen. It does not execute the selected modules, read video bytes, measure media or produce a media verdict. It also verifies exact field-only changes, guarded concurrent edits, replay and preservation of an unrelated verdict-writer change.

This test reuses the original recipe fixture introduced by PR970 at `abb0eb88c5829ca6c3fb1d69f67e9833950caa19`. The fixture path is `tools/workflows/test/fixtures/make-one-piece-checks-before-measured-spans.json`, blob `16c236ef5207d56fb42cb0a7ffe9cc6df15c8536`. The current corrector's pure `correctedDefinition` API is sufficient for this test. Production correction must use the existing guarded corrector compatible with the installed recipe-write guard, including the read-token requirement when the strict guard is active.

Apply through the existing correction owner only after distinct review and the usual native check, reading the latest canonical recipe head first. Do not replay, reset or replace a running original content workflow merely to apply these instructions. Preserve approved Part1 v36 and Part4.
