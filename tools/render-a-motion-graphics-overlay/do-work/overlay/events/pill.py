"""pill: one short line of type in a rounded pill (a chip or label beside what it names), fading in and out.

    {"type": "pill", "id": "chip", "text": "loose arm", "font": "text_semibold", "size": 44, "fill": "green", "ink": "white",
     "height": 78, "pad_x": 30, "radius": null, "pos": [x, y], "anchor": "left|center|right", "at": s, "out": s, "fade_s": 0.2}

fill and ink are look colour names or #rrggbb; font is a look face role; radius defaults to half the height; pos is the pill's
top edge at the anchor's side (left edge, centre, or right edge). The pill is checked against the title-safe area."""
from PIL import Image, ImageDraw
from overlay import kit
from overlay.kit import SmoothSprite


def pill_image(text, fnt, fill, ink, height, pad_x, radius=None, alpha=255):
    """the pill as an RGBA image: text set on one line, vertically centred by the face's cap height"""
    tw = int(round(fnt.getlength(text)))
    w, h = tw + 2 * pad_x, int(height)
    im = Image.new('RGBA', (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle([0, 0, w - 1, h - 1], radius=h / 2 if radius is None else radius, fill=(*kit.col(fill), alpha))
    left, top, right, bottom = d.textbbox((0, 0), text, font=fnt)
    d.text((pad_x - left, (h - (bottom - top)) / 2 - top), text, font=fnt, fill=(*kit.col(ink), 255))
    return im


def fading(b, sid, im, x, y, t_in, t_out, fade, order):
    cache = {}

    def dyn(tt):
        if not (t_in <= tt < t_out + fade):
            return None, 0, 0
        k = round(min(1.0, (tt - t_in) / fade if fade else 1.0, max(0.0, 1 - (tt - t_out) / fade) if fade else 1.0), 2)
        if k not in cache:
            a = im.copy()
            a.putalpha(a.getchannel('A').point(lambda p, k=k: int(p * k)))
            cache[k] = a
        return cache[k], x, y
    sp = SmoothSprite(b, sid, None, 0, 0, t_in, 'none', 0, order=order, jitter=False)
    sp.dynamic = dyn
    sp.until = t_out + fade
    b.add(sp)


def ev_pill(self, e):
    fnt = kit.sf(e.get('font', 'text_semibold'), e['size'])
    im = pill_image(e['text'], fnt, e.get('fill', 'white'), e.get('ink', 'ink'), e.get('height', round(e['size'] * 1.77)),
                    e.get('pad_x', round(e['size'] * 0.68)), e.get('radius'))
    x, y = e['pos']
    x = {'left': x, 'center': x - im.width / 2, 'right': x - im.width}[e.get('anchor', 'left')]
    t_in, t_out, fade = self.T(e['at']), self.T(e['out']), e.get('fade_s', 0.2)
    sid = e.get('id', 'pill')
    self.safe_box(sid, x, y, x + im.width, y + im.height, t_in, t_out)
    fading(self, sid, im, int(round(x)), int(round(y)), t_in, t_out, fade, e.get('order', 80))
