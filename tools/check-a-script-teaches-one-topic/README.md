# check-a-script-teaches-one-topic

Says whether a script teaches exactly one topic. One program, `do-work/check_a_script_teaches_one_topic.py`, reads
`{answer, format}` on standard input and prints `{problems, topic, topics, beats}`. It always exits 0; the caller reads `problems`.

    python3 -I do-work/check_a_script_teaches_one_topic.py < REQUEST.json

| Input | Meaning |
|-------|---------|
| `format.topics` | `[{topic, piece}]`: exactly one has `piece: "this"`, the rest are later episodes |
| `answer.topic` | the one thing the script teaches; it must equal the 'this' topic (case, punctuation and spacing ignored) |
| `answer.beats[].topic` | every beat's topic; it must equal `answer.topic` |

It is the step `script#one-topic` of `workflow:make-one-piece-of-content-from-audience-to-publish`. The test fixtures in
`test/fixtures/` are trimmed copies of a passing script (7 beats), a script with no topic naming (24 beats), and the test builds
a two-topic script.

Tests: `python3 -I test/test_check_a_script_teaches_one_topic.py`.
