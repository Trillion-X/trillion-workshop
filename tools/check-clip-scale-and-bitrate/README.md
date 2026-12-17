# check-clip-scale-and-bitrate

Holds every clip of a cut to a scale cap and a source bitrate floor, with numbers instead of an eye. The cutter
(`tools/assemble-a-plan-into-a-cut`, `do-work/clip_geometry.py`) writes `geometry.json` beside each `edit.json` and names it in its
result (`geometry`): per clip, the source's width, height and bit rate, the crop box, the output box, the scale and the ken_burns zoom.
`do-work/check_clip_quality.py` reads it:

    python3 -I do-work/check_clip_quality.py < { "geometry": "/path/geometry.json", "rule": { "max_scale": 1.25, "min_source_mbps_1080p": 4 } }

The rule comes from the person's required-checks row (`no-upscaled-low-quality-sources`: `threshold.max_value` and
`threshold.bar.min_source_mbps_1080p`). A clip fails when it is enlarged over `max_scale` (zoom included), or when its source's bit rate is
under the floor; the floor is the 1080p number for a 1920 x 1080 source and grows with the source's pixels. A source with no known bit rate
fails, so a person looks. The answer names each failed clip and its numbers, and the part of the cut it fills as `start_s` and `end_s`
(the geometry's `at` and `at + secs`, in the cut's own seconds) when the geometry says it; the checks' verdict writers keep those as the
verdict's `evidence.spans`, which the review player draws on its scrub bar.
