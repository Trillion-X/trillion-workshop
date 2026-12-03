"""A plain text card: a coloured frame with centred lines of text and its own sound (a room tone, silence when none), drawn as a
media-composition card segment. One owner for every card: the reel's card between films (reel.py) and a plan's card piece in a cut
(cut.py, piece "card": a closing end card after the last beat), so a card is never drawn two ways.

A card's settings: seconds, colour (its background), text_colour, size, wrap_chars, line_step (line spacing as a multiple of the
size), border_px, and optional font (a font file) and noise_amplitude (a brown-noise room tone under it; silence when absent). In a
cut they come from the piece row's card (any value may be {"row": "name.key"} read from the request's rows, so the words, seconds and
colour keep their homes: the end card row and the look row).
"""
import textwrap

NEEDS = ('seconds', 'colour', 'text_colour', 'size', 'wrap_chars', 'line_step', 'border_px')


def missing(c):
    """the settings a card needs that c lacks"""
    return [k for k in NEEDS if not isinstance(c, dict) or c.get(k) is None]


def card(ident, text, c, seconds=None):
    """the card segment that shows text: wrapped at wrap_chars, lines line_step of the size apart, centred, for seconds (else the
    card's own)"""
    line = {'size': c['size'], 'color': c['text_colour'], 'gap': c['line_step'] - 1, 'border_px': c['border_px'], 'border_color': 'black@0.6'}
    if c.get('font'):
        line['font_file'] = str(c['font'])
    seg = {'id': ident, 'kind': 'card', 'duration': seconds if seconds is not None else c['seconds'], 'bg': c['colour'],
           'lines': [{**line, 'text': t} for t in textwrap.wrap(text, c['wrap_chars'])]}
    if c.get('noise_amplitude'):
        seg['audio_source'] = f"anoisesrc=color=brown:amplitude={c['noise_amplitude']}:r=48000"
    return seg
