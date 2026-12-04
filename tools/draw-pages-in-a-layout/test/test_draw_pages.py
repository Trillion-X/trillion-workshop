"""The page drawer on made-up notes pages: two pages draw as 1080x1350 JPEGs, a loose line and an overfull page are refused,
the drawn words are only the judged words, and a missing Chromium is refused in words
(run: python3 test/test_draw_pages.py). Needs Pillow and a headless Chromium (CHROME, Playwright's cache, or PATH)."""
import html
import base64
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.environ.get('DRAW_PAGES_TOOL', os.path.join(HERE, '..', 'do-work', 'draw_pages.py'))

spec = importlib.util.spec_from_file_location('draw_pages', TOOL)
draw_pages = importlib.util.module_from_spec(spec)
spec.loader.exec_module(draw_pages)

try:
    from PIL import Image
    PILLOW = True
except ImportError:
    PILLOW = False

try:
    CHROMIUM = draw_pages.find_chromium()
except draw_pages.Refusal:
    CHROMIUM = None

# The example layout: the notes-page CSS, with the structural classes it styles. Its text is data; the tool adds none.
LAYOUT_CSS = """*{margin:0;padding:0;box-sizing:border-box}
html,body{background:#fff;color:#141414;font-family:"Helvetica Neue",Helvetica,Arial,sans-serif}
.t{font-size:70px;line-height:1.16;font-weight:400;letter-spacing:-1px;margin-bottom:56px}
.t mark{background:#fff59a;padding:0 10px;box-decoration-break:clone;-webkit-box-decoration-break:clone}
h2{font-size:43px;font-weight:700;margin:0 0 22px}
ul{margin:0 0 54px 34px}
li{font-size:35px;line-height:1.34;margin-bottom:14px;padding-left:8px}
.p{padding:100px 92px 0}"""

DECK = """PAGE 1
A player on how to *stay calm* & keep score
Breathe before the serve
- Count two breaths before each point
- Look at the strings, not the net
Keep the same routine
- Same ball bounce every time
PAGE 2
Reset between points
- Walk to the back line
- Say one word to yourself
"""

CARD_CSS = """*{margin:0;padding:0;box-sizing:border-box}
html,body{background:#f7eedd;color:#17150f;font-family:Arial,sans-serif}
.p.card{display:flex;flex-direction:column;padding:80px 76px 64px;background:#f7eedd}
.card h2{font-size:24px;line-height:1.2;margin:0 0 26px}
.card ul{list-style:none;padding:0;margin:0}
.card li{font-weight:700;line-height:1.05}
.card .i{display:block;flex:1 1 0;min-height:250px;width:100%;margin-top:30px;object-fit:contain;object-position:left bottom}"""
CARD_LAYOUT = {'width': 825, 'height': 1125, 'css': CARD_CSS,
               'fit': [{'kind': 'card', 'selector': 'li', 'min_px': 40, 'max_px': 124}],
               'print': {'size_in': [2.5, 3.5], 'bleed_in': 0.125, 'dpi': 300}}


def run_tool(request):
    """Runs the tool on one request file; returns (exit status, the last stdout line parsed)."""
    work = tempfile.mkdtemp()
    try:
        path = os.path.join(work, 'request.json')
        with open(path, 'w', encoding='utf-8') as handle:
            json.dump(request, handle)
        run = subprocess.run([sys.executable, TOOL, path], capture_output=True, text=True, timeout=600)
        return run.returncode, json.loads(run.stdout.strip().splitlines()[-1]), run
    finally:
        shutil.rmtree(work, ignore_errors=True)


def request(pages, folder, css=LAYOUT_CSS, **layout):
    return {'pages': pages, 'folder': folder, 'layout': {'css': css, **layout}}


SKIP = (not PILLOW and 'needs Pillow: python3 -m pip install -U pillow') or (
    CHROMIUM is None and 'needs a headless Chromium: set CHROME or install chromium-headless-shell with Playwright') or None


@unittest.skipIf(SKIP, SKIP or '')
class Drawing(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.work = tempfile.mkdtemp()

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.work, ignore_errors=True)

    def folder(self, name):
        return os.path.join(self.work, name)

    def test_two_pages_draw_two_jpegs_of_the_page_size(self):
        code, answer, run = run_tool(request(DECK, self.folder('deck')))
        self.assertEqual(code, 0, run.stderr)
        self.assertEqual(answer['pages'], 2)
        self.assertEqual(len(answer['files']), 2)
        for number, path in enumerate(answer['files'], 1):
            self.assertTrue(path.endswith(f'{number:02d}.jpg'), path)
            self.assertTrue(os.path.isabs(path))
            with Image.open(path) as image:
                self.assertEqual(image.format, 'JPEG')
                self.assertEqual(image.size, (1080, 1350))
            self.assertTrue(os.path.exists(os.path.join(self.folder('deck'), f'{number:02d}.html')))
            self.assertTrue(os.path.exists(os.path.join(self.folder('deck'), f'{number:02d}.png')))

    def test_a_pdf_asked_for_holds_every_page_at_the_page_size_with_its_words_as_text(self):
        code, answer, run = run_tool({**request(DECK, self.folder('pdf'), width=825, height=1125), 'pdf': True})
        self.assertEqual(code, 0, run.stderr)
        self.assertEqual(answer['pdf'], os.path.join(self.folder('pdf'), 'pages.pdf'))
        with open(answer['pdf'], 'rb') as handle:
            data = handle.read()
        self.assertTrue(data.startswith(b'%PDF'))
        self.assertEqual(len(re.findall(rb'/Type\s*/Page[^s]', data)), 2)
        boxes = {tuple(round(float(n)) for n in box.split()) for box in re.findall(rb'/MediaBox\s*\[([^\]]+)\]', data)}
        self.assertEqual(boxes, {(0, 0, 619, 844)})  # 825 x 1125 CSS px = 618.75 x 843.75 pt

    def test_no_pdf_unless_asked(self):
        code, answer, run = run_tool(request(DECK, self.folder('no-pdf')))
        self.assertEqual(code, 0, run.stderr)
        self.assertNotIn('pdf', answer)
        self.assertFalse(os.path.exists(os.path.join(self.folder('no-pdf'), 'pages.pdf')))

    def test_a_line_that_is_not_title_heading_or_bullet_is_refused_by_name(self):
        pages = 'PAGE 1\nA player on how to *stay calm*\nHeading\nA loose sentence with no dash'
        code, answer, _ = run_tool(request(pages, self.folder('loose')))
        self.assertEqual(code, 1)
        self.assertIn('line 3 "Heading" is not a title, a heading or a bullet', answer['error'])
        self.assertFalse(os.path.exists(self.folder('loose')), 'no page is written when one is refused')

    def test_a_page_with_too_many_bullets_is_refused_as_running_past_the_page(self):
        bullets = '\n'.join(f'- Point {number} about keeping one steady routine in every game and every set' for number in range(40))
        code, answer, _ = run_tool(request(f'PAGE 1\nA long page\nMany points\n{bullets}', self.folder('long')))
        self.assertEqual(code, 1)
        self.assertRegex(answer['error'], r'^page 1 runs past the page by \d+ px; use fewer words$')
        self.assertFalse(os.path.exists(self.folder('long')))

    def test_the_drawn_words_are_only_the_judged_words(self):
        code, _, run = run_tool(request(DECK, self.folder('words')))
        self.assertEqual(code, 0, run.stderr)
        judged = set(re.findall(r'[a-z0-9]+', DECK.lower()))
        for number in (1, 2):
            with open(os.path.join(self.folder('words'), f'{number:02d}.html'), encoding='utf-8') as handle:
                markup = handle.read()
            body = re.sub(r'<style>.*?</style>', ' ', markup, flags=re.S)
            drawn = html.unescape(re.sub(r'<[^>]+>', ' ', body))
            words = set(re.findall(r'[a-z0-9]+', drawn.lower()))
            self.assertTrue(words, 'the page draws words')
            self.assertEqual(words - judged, set(), f'page {number} draws words that were not judged')
        with open(os.path.join(self.folder('words'), '01.html'), encoding='utf-8') as handle:
            self.assertIn('<mark>stay calm</mark>', handle.read(), 'the starred title words are marked, the stars not drawn')

    def test_a_missing_chromium_is_refused_in_words(self):
        saved = os.environ.get('CHROME')
        os.environ['CHROME'] = os.path.join(self.work, 'no-such-browser')
        try:
            code, answer, _ = run_tool(request(DECK, self.folder('nobrowser')))
        finally:
            if saved is None:
                del os.environ['CHROME']
            else:
                os.environ['CHROME'] = saved
        self.assertEqual(code, 1)
        self.assertIn('CHROME is set to', answer['error'])

    def test_cards_keep_their_images_fit_separately_and_print_at_the_declared_physical_size(self):
        image_path = self.folder('saved-scene.png')
        Image.new('RGB', (800, 400), '#285d50').save(image_path)
        short = 'Keep your eyes on the ball.'
        long = ' '.join(['Take one steady breath and choose the next point.'] * 3)
        pages = f'PAGE 1 card\nFirst player\n- {short}\n~ {image_path}\nPAGE 2 card\nSecond player\n- {long}\n~ {image_path}'
        code, answer, run = run_tool({'pages': pages, 'folder': self.folder('cards'), 'layout': CARD_LAYOUT, 'pdf': True})
        self.assertEqual(code, 0, run.stderr)
        sizes = []
        for number, path in enumerate(answer['files'], 1):
            with Image.open(path) as picture:
                self.assertEqual(picture.size, (825, 1125))
                self.assertLess(picture.getpixel((200, 900))[0], 100, 'the saved green scene is actually drawn')
            with open(self.folder(f'cards/{number:02d}.html'), encoding='utf-8') as handle:
                markup = handle.read()
            self.assertIn('class="p card"', markup)
            self.assertIn('data:image/png;base64,', markup)
            self.assertNotIn('<script>', markup, 'the final font sizes are frozen, not rerun by a reader')
            sizes.append(int(re.search(r'font-size:\s*(\d+)px', markup.split('</style>', 1)[1]).group(1)))
        self.assertEqual(sizes[0], 124)
        self.assertTrue(40 <= sizes[1] < sizes[0], sizes)
        with open(answer['pdf'], 'rb') as handle:
            data = handle.read()
        self.assertEqual(len(re.findall(rb'/Type\s*/Page[^s]', data)), 2)
        boxes = {tuple(round(float(n)) for n in box.split()) for box in re.findall(rb'/MediaBox\s*\[([^\]]+)\]', data)}
        self.assertEqual(boxes, {(0, 0, 198, 270)})
        with open(self.folder('cards/pages.html'), encoding='utf-8') as handle:
            markup = handle.read()
        self.assertIn(short, markup)
        self.assertIn(long, markup)
        self.assertIn('data-page="1"', markup)
        self.assertIn('data-page="2"', markup)

    def test_a_card_that_cannot_fit_at_the_declared_minimum_is_refused_without_files(self):
        words = ' '.join(['Every word remains visible.'] * 80)
        code, answer, _ = run_tool({'pages': f'PAGE 1 card\nPlayer\n- {words}', 'folder': self.folder('no-fit'), 'layout': CARD_LAYOUT})
        self.assertEqual(code, 1)
        self.assertIn('does not fit at the minimum font size', answer['error'])
        self.assertFalse(os.path.exists(self.folder('no-fit')))

    def test_a_font_fit_selector_without_a_target_is_refused(self):
        layout = {**CARD_LAYOUT, 'fit': [{'kind': 'card', 'selector': '.missing', 'min_px': 40, 'max_px': 124}]}
        code, answer, _ = run_tool({'pages': 'PAGE 1 card\nPlayer\n- Stay calm.', 'folder': self.folder('no-target'), 'layout': layout})
        self.assertEqual(code, 1)
        self.assertIn('matches no text', answer['error'])
        self.assertFalse(os.path.exists(self.folder('no-target')))


class Refusals(unittest.TestCase):
    def test_the_text_must_start_at_page_one(self):
        with self.assertRaisesRegex(draw_pages.Refusal, 'pages are numbered 1, 2, 3 in order'):
            draw_pages.parse_pages('PAGE 2\nTitle\n- a point')

    def test_page_one_needs_a_title_line(self):
        with self.assertRaisesRegex(draw_pages.Refusal, 'needs its title on the line right after PAGE 1'):
            draw_pages.parse_pages('PAGE 1\n- a point')

    def test_a_heading_with_no_bullet_under_it_is_refused(self):
        with self.assertRaisesRegex(draw_pages.Refusal, 'line 4 "Ending" is not a title, a heading or a bullet'):
            draw_pages.parse_pages('PAGE 1\nTitle\n- a point\nEnding')

    def test_the_layout_is_css_only(self):
        with self.assertRaisesRegex(draw_pages.Refusal, "holds '<'"):
            draw_pages.layout_of({'layout': {'css': '</style><b>x</b>'}})

    def test_title_marks_are_drawn_inside_mark_and_text_is_escaped(self):
        self.assertEqual(draw_pages.title_html('A <b>*big* & bold*'), 'A &lt;b&gt;<mark>big</mark> &amp; bold*')

    def test_typed_first_card_keeps_speaker_as_a_heading_and_keeps_its_quote(self):
        page = draw_pages.parse_pages('PAGE 1 card\nPlayer & coach\n- A <deliberate> point.')[0]
        self.assertIsNone(page['title'])
        self.assertEqual(page['kind'], 'card')
        self.assertEqual(page['blocks'], [{'h2': 'Player & coach'}, {'ul': ['A <deliberate> point.']}])

    def test_an_image_requires_an_explicit_local_path(self):
        with self.assertRaisesRegex(draw_pages.Refusal, 'absolute local file path'):
            draw_pages.parse_pages('PAGE 1 card\nPlayer\n- A point.\n~ https://example.test/scene.jpg')

    def test_print_pixels_include_the_declared_bleed(self):
        value = draw_pages.print_of(CARD_LAYOUT, 825, 1125)
        self.assertEqual(value['full_size_in'], [2.75, 3.75])
        self.assertEqual(value['dpi'], 300)
        with self.assertRaisesRegex(draw_pages.Refusal, 'must match'):
            draw_pages.print_of(CARD_LAYOUT, 1080, 1350)

    def test_a_fit_rule_cannot_invert_or_escape_its_bounds(self):
        for rule in [{'kind': 'card', 'selector': 'li', 'min_px': 40, 'max_px': 39},
                     {'kind': 'card', 'selector': 'li{}', 'min_px': 40, 'max_px': 124}]:
            with self.assertRaises(draw_pages.Refusal):
                draw_pages.fit_of({'fit': [rule]})

    def test_inline_and_file_how_inputs_reach_the_same_native_page_validation(self):
        with tempfile.TemporaryDirectory() as folder:
            value = request('PAGE 2\nTitle\n- One point.', os.path.join(folder, 'output'))
            path = os.path.join(folder, 'request.json')
            with open(path, 'w', encoding='utf-8') as handle:
                json.dump(value, handle)
            answers = []
            for args, stdin in [([path], None), ([], json.dumps(value)), ([], json.dumps({'request': path}))]:
                run = subprocess.run([sys.executable, TOOL, *args], input=stdin, capture_output=True, text=True, timeout=15)
                self.assertEqual(run.returncode, 1, run.stderr)
                answers.append(json.loads(run.stdout.strip().splitlines()[-1]))
            self.assertEqual(answers[0], answers[1])
            self.assertEqual(answers[1], answers[2])
            self.assertIn('pages are numbered 1, 2, 3 in order', answers[0]['error'])
            self.assertFalse(os.path.exists(os.path.join(folder, 'output')))


@unittest.skipUnless(PILLOW, 'needs Pillow')
class SavedImages(unittest.TestCase):
    def test_the_exact_saved_bytes_are_embedded_and_missing_images_are_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, 'scene.png')
            Image.new('RGB', (50, 30), '#285d50').save(path)
            with open(path, 'rb') as handle:
                saved = handle.read()
            pages = draw_pages.parse_pages(f'PAGE 1 card\nPlayer\n- A point.\n~ {path}')
            draw_pages.keep_images(pages)
            block = pages[0]['blocks'][-1]
            self.assertEqual(base64.b64decode(block['data_uri'].split(',', 1)[1]), saved)
            os.unlink(path)
            self.assertIn('data:image/png;base64,', draw_pages.page_body(pages[0]))
            with self.assertRaisesRegex(draw_pages.Refusal, 'image could not be read'):
                draw_pages.keep_images(draw_pages.parse_pages(f'PAGE 1 card\nPlayer\n- A point.\n~ {path}'))


if __name__ == '__main__':
    unittest.main()
