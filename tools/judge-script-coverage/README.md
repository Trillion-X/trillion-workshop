# judge-script-coverage

Says, line by line, whether the recordings made for a script hold a good take of each line, and which lines must be filmed again.
One program, `do-work/judge_script_coverage.py`, two modes of one request (`mode`):

    python3 -I do-work/judge_script_coverage.py --request REQUEST.json     (or the request on standard input)

| Mode | Request | Answer |
|------|---------|--------|
| `align` | `lines` `[{id, text, say?}]` in script order, `recordings` `[{identity, label?, words: [{text, start, end}]}]`, `bars?`, `rubric?`, `examples?`, `sound?`, `face?` | `rows` (per line: `best_take` with its span and measures, `other_takes`, `verdict` judge / redo / missing, `why`), `judge_input` (the lines whose take passed every measure), `not_measured` |
| `verdicts` | `aligned` (the align answer), `model` (the delivery judge's `{verdicts: [{id, verdict: pass or redo, why}]}`) | `rows` (good / redo / missing / waiting_for_judge), `card` (redo and missing lines in script order, with the words to say), `clone` (the same line ids), `counts` |

A program measures what it can: the share of the line's words spoken in order, words dropped or changed, words added, earlier
attempts at the line's first words just before the take (restarts), filler words, the longest pause inside the take, the pace, and,
when handed in, the sound's peak and clipping and whether the face is in frame. A take that fails a bar is `redo` with the measure.
A take that passes every bar is not `good` until the delivery judge says so; no verdict leaves it `waiting_for_judge`. A line no
recording reaches is `missing`. The bars are in `BARS` and each can be overridden by `bars`; the pace bar (100-260 words a minute)
was set from the owner's own hook takes, which measure 230-300 by their word times. The rows are handed in, never read here.

The workflow is `workflow:judge-script-coverage` (a row in workflow_recipes): it reads each recording's words from the owner's
transcripts, runs this program, has one model step judge delivery, and returns the card. Not yet in this program or that workflow:
the sound and face measures (the caller hands them in), wiring before a cut, and the voice clone step.

Tests: `python3 -I test/test_judge_script_coverage.py`.
