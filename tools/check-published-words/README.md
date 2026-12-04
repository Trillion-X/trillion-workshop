# check-published-words

Holds every word a piece will publish to the person's word rules, and reads a model's verdicts on whether each line speaks to
the viewer or is a note from the maker. The Python entry point keeps two modes of one request (`mode`), and its laws adapter
uses the existing shared rules-and-verdicts judge and literal recording-span matcher. Run from the full Workshop checkout
with Python, Node 22.6 or newer, and the checkout's locked Node dependencies available:

    python3 -I do-work/check_published_words.py --request REQUEST.json     (or the request on standard input)

| Mode | Request | Answer |
|------|---------|--------|
| `laws` | `rules` (rows `{id, pattern, says, only_channels?, skip_channels?, flags?, when?, unless?, held_when?}`), `channel?` (default `video`), `beats`, `hooks`, `titles`, `rewrites`, `judge` (`{rubric, examples}`, required unless `without_judge` is true), `without_judge?`, `spoken_spans?`, `spoken_fold?`, `origin_words?` | `passed`, `status`, `failures` (line, rule, what it says, the match), `held`, `origins`, `rule_results`, `problems`, `checked`, `rules`, `lines`, `judge_input` |
| `judge` | `model` (the model step's answer: `choices[0].message.content` holds `{"verdicts":[{id, verdict: teaches or maker_note, why}]}`), `lines` (the laws answer's lines) | `passed`, `failures`, `judged`, `problems` |

A published line is each spoken or on-screen beat, each hook, each title and its explicit `cover_words`; a rewrite (`{id, after}`)
replaces the line of its id. A beat written new for this piece (`new_in_piece`) must say what the viewer gets from it
(`viewer_gets`). The rows are handed in, never read here: the person's own database stays the one home of their rules. Nothing
passes on silence: no rules, no lines, an unreadable pattern, no readable verdicts, and a line with no verdict each fail.

The internal `cover` picture description is not published text, and `pikzels.title_text` is a provider title receipt, not the
words on the cover. A title with a picture description must name `cover_words`, even when the explicit value is an empty string.
This prevents a missing extraction from looking like a clean cover.

For recorded speech, provide `spoken_spans` with `{clip, from, to, text, speaker_verified}` and the owner's `spoken_fold`.
The shared `withSpokenOrigins` function derives the origin from literal words in those spans. A changed or newly added line,
an unverified speaker, or no cited span does not receive the original speaker's treatment. Rule rows use `when`, `unless` and
`held_when` over those derived facts; this tool contains no named word exception. `unless` requires the companion shared-judge
implementation. It can exclude the owner's proven original words while still checking missing or unverified origins;
`origin_words` must match the owner's configured labels. A held finding still returns
`passed: false`. Mechanical and factual rules remain applicable as their own rows specify.

Unicode property expressions use the shared ECMAScript judge; PostgreSQL word-boundary spellings and bracket atoms
`[:upper:]`, `[:lower:]`, `[:digit:]`, `[:xdigit:]` and `[:ascii:]` are adapted at this boundary. Case classes use Unicode
case properties including titlecase, matching the owner's C.UTF-8 locale for the tested ASCII, accented and titlecase
characters. PostgreSQL character classes outside ASCII depend on locale; this adapter is not a general PostgreSQL regex
interpreter. Other POSIX classes, collating elements and equivalence classes are refused explicitly. Escaped text is not
rewritten as a class. Broken rules and an unavailable Node/shared-judge dependency fail visibly instead of passing unchecked text.

Tests: `python3 -I test/test_check_published_words.py`. The exclusion integration case requires the companion shared-judge change in PR426. Apply that dependency before testing or installing this revision. The 22-test combined run verifies the owner-configured origin vocabulary, PostgreSQL bracket handling, execution through a linked checkout, and keeps unverified speech, changed wording and mechanical faults checked.
