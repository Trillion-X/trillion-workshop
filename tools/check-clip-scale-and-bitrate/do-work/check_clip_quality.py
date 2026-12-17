"""Holds every clip of a cut to a scale cap and a source bitrate floor, with the numbers the cutter recorded (geometry.json, written
beside the edit by assemble-a-plan-into-a-cut: clip_geometry.py).

usage: python3 -I check_clip_quality.py < request.json     (one JSON value on stdout)
  { "geometry": "/path/geometry.json" | the geometry itself,
    "rule": { "max_scale": 1.25, "min_source_mbps_1080p": 4 } }     read by the caller from the person's required-checks row
          (piece_required_checks no-upscaled-low-quality-sources: threshold.max_value and threshold.bar.min_source_mbps_1080p)
Answer: { "verdict": "pass" | "fail", "clips": n, "failed": [ { "clip", "source", "reasons": [...], "effective_scale", "source_mbps",
          "floor_mbps", "source_width", "source_height", "start_s"?, "end_s"? } ], "worst_scale": { clip, effective_scale },
          "max_scale": the cap or null }
        start_s and end_s are the part of the cut the failed clip fills (geometry's at and at + secs), when the geometry says it.

max_scale is optional: a caller leaves it out for a format whose row judges a crop by measured detail (no-upscaled-low-quality-sources
threshold.bar.detail_measure.measured_instead_for), and only the bit-rate floor is held here.

A clip fails when its effective_scale (the picture's enlargement in the frame, its ken_burns zoom included) is over max_scale, or when its
source's bit rate is under the floor. The floor is min_source_mbps_1080p for a source of 1920 x 1080 pixels and grows with the source's
pixels (a 4K source needs four times as much), since bits are spent per pixel. A source whose bit rate is not known cannot be held to
the floor: it fails, saying so, so that a person looks.
"""
import json
import sys

PIXELS_1080P = 1920 * 1080


def seconds_of(clip):
    """The part of the cut a clip fills, in the cut's own seconds (geometry's at and secs, as clip_geometry.py writes them), so a failed
    clip names where it is: {start_s, end_s}, or nothing when the geometry does not say."""
    at, secs = clip.get('at'), clip.get('secs')
    numbers = all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in (at, secs))
    return {'start_s': round(at, 3), 'end_s': round(at + secs, 3)} if numbers and at >= 0 and secs > 0 else {}


def number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def check(geometry, rule):
    if not number(rule.get('min_source_mbps_1080p')):
        raise ValueError('rule.min_source_mbps_1080p is read from the person\'s rows by the caller and is required')
    if 'max_scale' in rule and not number(rule['max_scale']):
        raise ValueError('rule.max_scale, when given, is a number read from the person\'s rows by the caller')
    cap = rule.get('max_scale')
    failed, worst = [], None
    for clip in geometry['clips']:
        reasons = []
        scale = clip['effective_scale']
        if worst is None or scale > worst['effective_scale']:
            worst = {'clip': clip['id'], 'effective_scale': scale}
        floor = round(rule['min_source_mbps_1080p'] * clip['source_width'] * clip['source_height'] / PIXELS_1080P, 3)
        if cap is not None and scale > cap:
            reasons.append(f"clip {clip['id']} is enlarged {scale:g}x (at most {cap:g}x): its {clip['source_width']}x{clip['source_height']} "
                           f"source is spread over {clip['output']['w']:g}x{clip['output']['h']:g} pixels")
        mbps = clip.get('source_mbps')
        if mbps is None:
            reasons.append(f"clip {clip['id']}: the bit rate of its source is not known, so the {floor:g} Mbps floor cannot be held")
        elif mbps < floor:
            reasons.append(f"clip {clip['id']}: its source is {mbps:g} Mbps (at least {floor:g} Mbps for {clip['source_width']}x{clip['source_height']})")
        if reasons:
            failed.append({'clip': clip['id'], 'source': clip['source'], 'reasons': reasons, 'effective_scale': scale, 'source_mbps': mbps,
                           'floor_mbps': floor, 'source_width': clip['source_width'], 'source_height': clip['source_height'],
                           **seconds_of(clip)})
    return {'verdict': 'fail' if failed else 'pass', 'clips': len(geometry['clips']), 'failed': failed, 'worst_scale': worst, 'max_scale': cap}


def main():
    try:
        request = json.load(sys.stdin)
        geometry = request['geometry']
        if isinstance(geometry, str):
            with open(geometry) as f:
                geometry = json.load(f)
        print(json.dumps(check(geometry, request['rule'])))
    except (KeyError, ValueError, OSError) as e:
        print(json.dumps({'error': 'clip scale and bitrate: %s' % (e if isinstance(e, ValueError) else repr(e))}))
        sys.exit(2)


if __name__ == '__main__':
    main()
