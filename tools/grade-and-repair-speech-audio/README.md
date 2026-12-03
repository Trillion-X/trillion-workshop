

## A cloned span keeps its original

A span graded `clone` has its raw cut (the span with its handles, mono 48 kHz) copied to `audio/original/<span>.wav` beside its clone, and its
row in `grades.json` gains `original_audio` (that file, relative to the output folder) and `original_audio_from` (the recording second its first
sample is, the same as `audio_from`). A check that measures the clone against the original (the lip-sync check against the person's own sound)
reads this file at no cost to Files.
