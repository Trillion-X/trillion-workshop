"""boxed_words: spoken words as captions in a rounded box, a few words at a time; a word said so far is in the ink colour,
a word still to come in the upcoming colour (a reel's caption: the box is always one line, centred).

    {"type": "boxed_words", "id": "cap", "text": "this loose relaxed arm", "times": [s, s, ...], "out": s,
     "font": "text_semibold", "size": 56, "fill": "white", "ink": "ink", "upcoming": "#969696", "height": 104, "pad_x": 32,
     "radius": 26, "center_x": 540, "bottom": 1232, "group": {"max_words": 4, "break_after": ".,?!", "hold_s": 0.25}}

times: one start time per word of text (split on spaces); ends (optional): one end time per word. A group runs from its first
word's time until the next group's first word or its last word's end plus hold_s, whichever is sooner, and never past out; without
ends a word ends at the next word's start, and the last group holds until out. With ends, the last group of the cut's last caption stays
to the end of the picture when the look's `caption_tail` section ({"hold_to_end_s": s}) is given and the picture runs on after that
group's last word by no more than s seconds, even past the event's `out` (a person's rule; a look without the section holds nothing). The
render's last-frame check does not count that box: the picture ends with it.

Every box is placed inside the placement area (Build.area: the title-safe area, and the spec's `safe_zone` when it names one, the edit's
rectangle clear of the platforms' interface). A group wider than the area is broken at its words into boxes shown one after another,
each from its first word's time, so the box stays one line at the caption's own size; a box asked at center_x and bottom that reaches
past the area is moved just far enough to sit inside it. A word that cannot fit in a box of its own stops the render by name.
`drop_ending_comma` (optional, false when not given): true leaves the comma off a box's last word, so a box broken at a comma's pause
reads "up top", not "up top,"; a comma inside a box stays. A caption's words are shown as given unless the request asks for this."""
from PIL import Image, ImageDraw
from overlay import kit, look, stage
from overlay.events.pill import fading


def groups_of(words, times, max_words, breaks):
    out, cur = [], []
    for w, t in zip(words, times):
        cur.append((w, t))
        if len(cur) >= max_words or (w and w[-1] in breaks):
            out.append(cur)
            cur = []
    if cur:
        out.append(cur)
    return out


def shown(words, e):
    """The words a box shows: as given, or with its last word's trailing comma left off when the event asks (drop_ending_comma)."""
    if not (words and e.get('drop_ending_comma') is True):
        return words
    return words[:-1] + [words[-1].rstrip(',') or words[-1]]


def box_width(words, fnt, e):
    return int(round(fnt.getlength(' '.join(shown(words, e))))) + 2 * e.get('pad_x', 32)


def fitted(self, group, fnt, e, sid):
    """A group as boxes that each fit the placement area's width: broken at its words, greedily, in order. A word too wide for a box
    of its own stops the render by name."""
    room = self.area[2] - self.area[0]
    boxes, cur = [], []
    for item in group:
        if cur and box_width([w for w, *_ in cur + [item]], fnt, e) > room:
            boxes.append(cur)
            cur = []
        if not cur and box_width([item[0]], fnt, e) > room:
            raise SystemExit(f"{self.id}: {sid} says \"{item[0]}\", {box_width([item[0]], fnt, e)}px wide in its box at size {e['size']}, wider than the "
                             f"{room}px the caption may take [{self.area[0]}..{self.area[2]}]; give a smaller size or another word")
        cur.append(item)
    return boxes + [cur] if cur else boxes


def line_image(group, lit, fnt, e):
    """the box with the group's words, the first lit words in ink and the rest in the upcoming colour"""
    words = shown([w for w, _ in group], e)
    text = ' '.join(words)
    pad, h = e.get('pad_x', 32), int(e.get('height', round(e['size'] * 1.86)))
    w = box_width(words, fnt, e)
    im = Image.new('RGBA', (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle([0, 0, w - 1, h - 1], radius=e.get('radius', h / 4), fill=(*kit.col(e.get('fill', 'white')), 255))
    left, top, right, bottom = d.textbbox((0, 0), text, font=fnt)
    x, y = pad - left, (h - (bottom - top)) / 2 - top
    for k, word in enumerate(words):
        colour = e.get('ink', 'ink') if k < lit else e.get('upcoming', '#969696')
        d.text((x, y), word, font=fnt, fill=(*kit.col(colour), 255))
        x += fnt.getlength(word + ' ')
    return im


def closing_hold(self, e, last_end, t1):
    """The end of an event's last caption: t1 (its words' end plus hold_s), or the end of the picture when this is the last caption of the
    cut and the picture runs on after its last word by no more than the look's caption_tail.hold_to_end_s seconds (a person's rule: a caption
    that would leave only a moment before the picture ends stays to the end; one with longer left ends with its words). A look without the
    section holds nothing to the end."""
    limit = look.SECTIONS.get('caption_tail', {}).get('hold_to_end_s')
    if limit is None:
        return t1
    caps = [c for c in self.shot['events'] if c.get('type') == 'boxed_words']
    if max(caps, key=lambda c: self.T((c.get('ends') or c['times'])[-1])) is not e:
        return t1
    end = self.T(self.shot['duration_s'])
    return end if 0 <= end - last_end <= limit else t1


def ev_boxed_words(self, e):
    words = e['text'].split()
    times = [self.T(t) for t in e['times']]
    ends = [self.T(t) for t in e['ends']] if e.get('ends') else None
    if ends is not None and len(ends) != len(times):
        raise SystemExit(f"{self.id}: {e.get('id', 'cap')} gives {len(times)} times and {len(ends)} ends; give one end per word")
    if len(times) != len(words):
        raise SystemExit(f"{self.id}: {e.get('id', 'cap')} gives {len(words)} words and {len(times)} times; give one time per word")
    g = e.get('group', {})
    groups = groups_of(words, list(zip(times, ends or [None] * len(times))), g.get('max_words', 4), g.get('break_after', '.,?!'))
    fnt = kit.sf(e.get('font', 'text_semibold'), e['size'])
    sid = e.get('id', 'cap')
    groups = [box for grp in groups for box in fitted(self, [(w, t[0], t[1]) for w, t in grp], fnt, e, sid)]
    t_end = self.T(e['out'])
    for n, group in enumerate(groups):
        t0 = group[0][1]
        nxt = groups[n + 1][0][1] if n + 1 < len(groups) else t_end
        held = False
        if ends is not None:
            t1 = min(nxt, t_end, group[-1][2] + g.get('hold_s', 0.25))
            if n == len(groups) - 1:
                to_end = closing_hold(self, e, group[-1][2], t1)
                held, t1 = to_end != t1, to_end
        else:
            t1 = t_end if n == len(groups) - 1 else min(nxt, group[-1][1] + g.get('hold_s', 0.25))
        t1 = max(t1, t0 + 1 / stage.FPS)
        group = [(w, t) for w, t, _ in group]
        for lit in range(1, len(group) + 1):
            a = group[lit - 1][1]
            b = group[lit][1] if lit < len(group) else t1
            if b <= a:
                continue
            im = line_image(group, lit, fnt, e)
            part = f'{sid}-{n}-{lit}'
            x, y = self.held_inside(im.width, im.height, e['center_x'] - im.width / 2, e['bottom'] - im.height, part)
            self.safe_box(part, x, y, x + im.width, y + im.height, a, b)
            fading(self, part, im, int(round(x)), int(round(y)), a, b, 0, e.get('order', 85))
            if held and lit == len(group):
                self.held_to_end.append((int(x), int(y), int(x + im.width) + 1, int(y + im.height) + 1))
