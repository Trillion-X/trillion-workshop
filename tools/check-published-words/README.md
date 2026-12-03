# check-published-words

Holds every word a piece will publish to the person's word rules, and reads a model's verdicts on whether each line speaks to
the viewer or is a note from the maker. One program, `do-work/check_published_words.py`, two modes of one request (`mode`):

    python3 -I do-work/check_published_words.py --request REQUEST.json     (or the request on standard input)

| Mode | Request | Answer |
|------|---------|--------|
| `laws` | `rules` (rows `{id, pattern, says, only_channels?, skip_channels?, flags?}`), `channel?` (default `video`), `beats`, `hooks`, `titles`, `rewrites`, `judge` (`{rubric, examples}`, required unless `without_judge` is true), `without_judge?` | `passed`, `failures` (line, rule, what it says, the match), `problems`, `checked`, `rules`, `lines`, `judge_input` |
| `judge` | `model` (the model step's answer: `choices[0].message.content` holds `{"verdicts":[{id, verdict: teaches or maker_note, why}]}`), `lines` (the laws answer's lines) | `passed`, `failures`, `judged`, `problems` |

A published line is each spoken or on-screen beat, each hook, each title and the words on a cover; a rewrite (`{id, after}`)
replaces the line of its id. A beat written new for this piece (`new_in_piece`) must say what the viewer gets from it
(`viewer_gets`). The rows are handed in, never read here: the person's own database stays the one home of their rules. Nothing
passes on silence: no rules, no lines, an unreadable pattern, no readable verdicts, and a line with no verdict each fail.

Tests: `python3 -I test/test_check_published_words.py`.
