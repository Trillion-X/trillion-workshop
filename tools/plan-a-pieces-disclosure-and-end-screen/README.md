# plan-a-pieces-disclosure-and-end-screen

Before a cut is posted: what each place must be told about its voice, and where its end screen and cards go. One program,
`do-work/plan_disclosure_and_end_screen.py`, reads the edit's own data (the cutter's `edit.json`, `timeline.json`, the plan and the
script's beats) and the place rows of `tools/social-posts/read-data/post-places.json`, and answers a plan or its refusals. It posts and
sets nothing.

    python3 -I do-work/plan_disclosure_and_end_screen.py --request REQUEST.json     (or the request on standard input)

| Rule | Where it comes from | Refuses when |
|------|---------------------|--------------|
| Disclosure | a `voiced line` narration entry of `edit.json` (the cutter's generated voice), matched to its timeline segment; the place row's `synthetic_disclosure` `{setting, value, the_sender_sets_it}` | a generated voice is in the cut and a place has no setting, or its sender does not send it yet; otherwise it answers `settings_by_platform` |
| `next_in_series` live | `live: {ref: {url, seen_live}}` | its target is not seen live |
| End-screen window | `cta_block`, held to the place row's `end_screen.max_seconds` | under `end_screen.min_seconds` (names the shortfall), or over a teaching line (a segment whose script beat has `teach`; names the line and where to start) |
| Elements | each call to action's `target.kind` (next_in_series, best_for_viewer, site_link, channel) and `placements` (card or end_screen, at seconds) | a kind the place has no element for, a time outside the cut or the window |

The place rows say how each place is told; a place with no `end_screen` row is skipped, one with no `synthetic_disclosure` refuses a
generated voice. Tests carry two real pieces' numbers: `python3 -I test/test_plan_disclosure_and_end_screen.py`.
