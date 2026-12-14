# check-a-script-teaches-one-topic

Checks that the script and every beat name the single topic accepted for this piece. The program reads a JSON request on standard input and returns `problems`, `topic`, `topics`, `beats` and `topic_binding`. It exits 0 after a valid JSON request; callers decide whether to continue from `problems`.

```sh
python3 -I do-work/check_a_script_teaches_one_topic.py < REQUEST.json
```

The normal input remains `{answer, format}`. An explicit `format.topics` list must mark exactly one item `piece: "this"`. The script's `answer.topic` and every `answer.beats[].topic` must match it, ignoring case, punctuation and spacing. Other topics belong to later pieces. A present but malformed or empty `topics` field cannot select a different binding path.

For a previously accepted short format that has no `topics` field, the caller may also pass `idea`, `format_evidence` and `database`. This path requires the existing format reader's actual owner-row observation and the existing accepted idea answer. It does not edit the accepted format or invent a topics list.

| Input | Meaning |
|---|---|
| `format.format_reference` | The accepted format reference. A qualified reference names its database, `format_references` table and row ID; a bare row ID also needs the run's `database`. |
| `format_evidence` | The actual format-row read: `database`, `table`, `format_id`, `source_reference`, `from_medium`, and the complete row's `row_md5`. All identity fields must match the accepted reference. |
| `format_evidence.from_medium` | The held source classification must be `short-form content format`, with case, punctuation and spacing normalized. A name, aspect ratio, duration or destination does not establish this classification. |
| `idea` | The accepted `idea#answer`, with a nonblank `chosen` ID matching exactly one object in `ideas`. |
| `answer.topic` | The explicit format's `this` topic, or the accepted chosen idea ID for the qualified legacy short-format case. |
| `answer.beats[].topic` | The same topic as the script. Every beat must name it. |

Missing, unread, ambiguous or mismatched source evidence refuses the legacy path. An explicit format topics list always remains authoritative, including for short formats. Formats without the required short-form classification continue to require the explicit topics contract.

`topic_binding.source` identifies either `format#answer.topics` or `idea#answer.chosen`. The legacy short-format result retains `topics: 0`, which is the actual number of topics in the unchanged accepted format; it reports its source observation separately. The tool checks topic labels and source binding. It does not certify semantic support, accept a content draft or approve publication. The caller must obtain the evidence from its actual owner read; the tool does not independently fetch or authenticate an arbitrary supplied object.

The full content workflow calls this program at `script#one-topic`. Its existing `script#devices` reader supplies the exact format-row observation. The ordinary authoring schemas require topics on future format answers and a topic on future scripts and beats.

Run the retained and new boundary tests with:

```sh
python3 -I test/test_check_a_script_teaches_one_topic.py
python3 -I test/test_short_format_topic_binding.py
```

The retained fixtures are trimmed copies of existing scripts. The new short-format tests use synthetic owner identifiers. Private actual run observations belong in the release evidence, not in these public source fixtures.
