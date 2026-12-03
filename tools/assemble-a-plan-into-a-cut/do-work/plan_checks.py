"""The cut's checks that read only the plan, the devices and the rules, run before any picture is read or anything rendered.

Each check says what it reads: "plan" (the plan, its piece rows, the devices and the rules: known before the build starts) or
"rendered" (a picture, a sound or a render: known only after them). Every plan check runs in the build's layout_check_plan stage,
before the pictures, so a plan's own fault stops the cut in seconds (Dec 3 2026: a short-form cut ran 979 s, 203 s of framing and
549 s of shot matching, before it was refused for two overlay events with no why, a fact in the plan from the start). A check that
reads a render stays where its render is.

  why      R12, every element says why it is on screen: each plan graphic has its own why or its segment's; each device event
           the plan will draw has its own why or its device's (a voiced line's style events: the event's, the style's or the
           voiced_line device's)
  times    each plan graphic gives its times in the plan_graphics device's times key and value (the source's seconds)

checks(p, lay, devices, style) -> [fault, ...]; refused(p, faults) raises them as one Refused, a fault a line.
"""
from fill import Refused

CHECKS = []


def check(reads):
    def add(fn):
        CHECKS.append({'name': fn.__name__, 'reads': reads, 'run': fn})
        return fn
    return add


def said(*whys):
    return any(isinstance(w, str) and w.strip() for w in whys)


def templates(item):
    return isinstance(item, dict) and set(item) != {'use'}


@check('plan')
def why(p, lay, devices, style):
    out = []
    for i, s in enumerate(lay['segs']):
        for g in s.get('graphics') or []:
            if not said(g.get('why'), s.get('why')):
                out.append(f"why: segment {i} graphic {g.get('id')} ({g.get('type')}: {str(g.get('text', ''))[:40]!r}) says no why, and "
                           'neither does its segment; give the graphic or the plan line a why (R12)')
    piece = lay['piece']
    used = set()
    if 'voiced_line' in piece:
        used.add('tag')
    if any(s.get('label') for s in lay['segs']):
        used.add('label')
    if any(piece[i] == 'clip' and s['clip'] in lay['sound_only'] for i, s in enumerate(lay['segs'])):
        used.add('caption')
    if any(x.get('credit') for o in lay['over'].values() for x in [o, *o.get('then', [])]):
        used.add('credit')
    for name in sorted(used):
        d = devices.get(name) or {}
        for item in [d.get('event'), *(d.get('events') or [])]:
            if templates(item) and not said(item.get('why'), d.get('why')):
                out.append(f"why: device {name}'s {item.get('type')} event says no why, and neither does the device; give the device (its event template, or the device itself) a why (R12)")
    v = devices.get('voiced_line') or {}
    styles = {style} if 'voiced_line' in piece else set()
    rec = (devices.get('recorded') or {}).get('captions') or {}
    if rec.get('style') and 'clip' in piece:
        styles.add(rec['style'])
    for name in sorted(x for x in styles if x):
        st = (v.get('styles') or {}).get(name) or {}
        for item in st.get('events') or []:
            if templates(item) and not said(item.get('why'), st.get('why'), v.get('why')):
                out.append(f"why: voiced_line style {name}'s {item.get('type')} event says no why, and neither do the style or the "
                           'voiced_line device; give one (R12)')
    return out


@check('plan')
def times(p, lay, devices, style):
    pg = devices.get('plan_graphics') or {}
    key, value = (pg.get('times') or {}).get('key'), (pg.get('times') or {}).get('value')
    return [f"times: segment {i} graphic {g.get('id')} gives {key} as {g.get(key)!r}; the cutter reads {key}: {value}"
            for i, s in enumerate(lay['segs']) for g in s.get('graphics') or [] if key and g.get(key) != value]


def checks(p, lay, devices, style):
    """every plan check's faults, in order"""
    return [f for c in CHECKS if c['reads'] == 'plan' for f in c['run'](p, lay, devices, style)]


def refused(p, faults):
    if faults:
        raise Refused(f"{p.slug}: the plan fails {len(faults)} check(s) read from the plan alone, before any picture is made:\n" + '\n'.join(faults))
