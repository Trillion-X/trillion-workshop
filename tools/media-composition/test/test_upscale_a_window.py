"""upscale-a-window.py on a made-up recording, with a stand-in model (torch's own 2x upsampling) and stand-ins for the Files
stream, the Files keep and the facts store: the window is drawn at the rate asked, scaled to the frame, kept, judged on its
samples (an upscaler that draws a made-up bar fails on invented edges) and its fact written once under the cutter's part and
settings. Needs torch, numpy, Pillow and ffmpeg; skips and says why without them."""
import importlib.util
import io
import json
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from contextlib import redirect_stdout
from pathlib import Path

HERE = Path(__file__).resolve().parent
try:
    import numpy  # noqa: F401
    import torch
    from PIL import Image  # noqa: F401
    HAVE, WHY = shutil.which('ffmpeg') is not None and shutil.which('b3sum') is not None, 'needs ffmpeg and b3sum'
except ImportError as e:  # pragma: no cover
    HAVE, WHY = False, f'needs torch, numpy and Pillow ({e})'


# the recording a window is read from, by its Files identity: the made clip's record names it
WIDE = '1f:' + 'ab12cd34' * 8


def load():
    spec = importlib.util.spec_from_file_location('upscale_a_window', HERE.parent / 'do-work' / 'upscale-a-window.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Twice(torch.nn.Module if HAVE else object):
    """the stand-in model: 2x bicubic, and with `bar` a bright made-up bar drawn into every picture"""
    def __init__(self, bar=False):
        super().__init__()
        self.bar = bar

    def forward(self, x):
        y = torch.nn.functional.interpolate(x.float(), scale_factor=2, mode='bicubic', align_corners=False).clamp(0, 1)
        if self.bar:
            y[:, :, 100:110, 20:180] = 1.0
        return y.to(x.dtype)


@unittest.skipUnless(HAVE, WHY)
class UpscaleAWindow(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.video = self.tmp / 'wide.mp4'
        subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'gradients=size=640x360:rate=30:speed=0.01', '-vf', 'drawbox=x=260:y=200:w=80:h=60:color=white:t=fill', '-t', '2', '-pix_fmt', 'yuv420p',
                        str(self.video)], check=True)
        self.step = load()
        self.kept, self.rows = [], []
        sys.modules['streams'] = types.SimpleNamespace(urls_for=lambda req, ids: {i: str(self.video) for i in ids})
        self.addCleanup(sys.modules.pop, 'streams', None)
        self.step.files_road.keep_dated = lambda call, path, original, media: (self.kept.append((path, original)), ('1f:made', f'/2026-12-03/{original}'))[1]
        self.step.measured_facts.read_rows = lambda facts, ids: list(self.rows)
        self.step.measured_facts.write_rows = lambda facts, rows: (self.rows.extend(rows), len(rows))[1]

    def ask(self, bar=False):
        self.step.model_of = lambda settings, shell, device=None: (Twice(bar), 'cpu', torch.float32)
        req = {'windows': [{'identity': WIDE, 'part': '0.500+1.000/abc', 'in': 0.5, 'out': 1.5, 'fps': 10, 'crop': 'crop=202:360:219:0',
                            'size': [202, 360], 'samples': [{'t': 0.2, 'box': [20, 40, 160, 300]}, {'t': 0.8, 'box': [20, 40, 160, 300]}]}],
               'frame': {'width': 216, 'height': 384}, 'settings': {'model': {'identity': '1f:model', 'name': 'm'}, 'model_identity': '1f:model',
               'scale': 2, 'dtype': 'float32', 'scaler': 'lanczos', 'encode': ['-c:v', 'libx264', '-crf', '12'], 'frame': [216, 384]},
               'detail': {'floor': 0.0, 'band_from': 0.6, 'invented_share_max': 0.004, 'invented_tile_max_px': 110},
               'facts': {'sql': ['none'], 'database': 'd', 'table': 'recording_facts'}, 'files_stream': {'shell': 'the-installed-command'},
               'work': str(self.tmp / 'work')}
        sys.stdin = io.StringIO(json.dumps(req))
        self.addCleanup(setattr, sys, 'stdin', sys.__stdin__)
        out = io.StringIO()
        with redirect_stdout(out):
            code = self.step.main()
        return code, [json.loads(line) for line in out.getvalue().splitlines()]

    def test_the_window_is_drawn_kept_judged_and_its_fact_written_once(self):
        code, said = self.ask()
        self.assertEqual(code, 0)
        made = said[0]
        self.assertTrue(made['passes'], made['why'])
        self.assertEqual(made['frames'], 10)
        path, original = self.kept[0]
        probe = json.loads(subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries',
                                           'stream=width,height,nb_read_frames', '-of', 'json', path], capture_output=True, text=True).stdout)['streams'][0]
        self.assertEqual((probe['width'], probe['height'], int(probe['nb_read_frames'])), (216, 384, 10))
        self.assertEqual(original, 'upscaled-ab12cd34-0.500-1.500.mp4')
        # the clip's record names the recording it was read from and the window's seconds of it (the encoder read a pipe)
        record = json.loads(Path(path + '.made-from.json').read_text())
        self.assertEqual([item['identity'] for item in record['inputs']], [WIDE])
        self.assertEqual((record['recording'], record['source_in'], record['source_out']), (WIDE, 0.5, 1.5))
        self.assertTrue(record['tool'] and record['recipe'].startswith('1f:'), 'the tool and recipe the encoder recorded are kept')
        row = self.rows[0]
        self.assertEqual((row['identity'], row['fact'], row['part']), (WIDE, 'upscaled_window', '0.500+1.000/abc'))
        self.assertEqual(row['fingerprint'], self.step.measured_facts.fingerprint(json.loads(json.dumps({
            'model': {'identity': '1f:model', 'name': 'm'}, 'model_identity': '1f:model', 'scale': 2, 'dtype': 'float32', 'scaler': 'lanczos',
            'encode': ['-c:v', 'libx264', '-crf', '12'], 'frame': [216, 384]}))))
        self.assertEqual(len(row['value']['samples']), 2)
        self.assertIn('invented_share', row['value']['samples'][0])
        code, said = self.ask()
        self.assertEqual((said[-1]['result']['made'], said[-1]['result']['already_kept'], len(self.kept)), (0, 1, 1), 'made once')

    def test_an_upscaler_that_draws_what_was_never_recorded_fails_on_invented_edges(self):
        code, said = self.ask(bar=True)
        self.assertEqual(code, 0)
        self.assertFalse(said[0]['passes'])
        self.assertIn('invented edges', said[0]['why'])
        self.assertEqual(len(self.kept), 1, 'a made clip is kept whatever it measures')

    def test_a_short_source_cannot_be_recorded_as_a_complete_window(self):
        window = {'identity': WIDE, 'part': '1.500+1.000/short', 'in': 1.5, 'out': 2.5, 'fps': 10,
                  'crop': 'crop=202:360:219:0', 'size': [202, 360], 'samples': []}
        settings = {'scale': 2, 'encode': ['-c:v', 'libx264', '-crf', '12'], 'scaler': 'lanczos'}
        with self.assertRaisesRegex(RuntimeError, 'was not complete'):
            self.step.draw(Twice(), 'cpu', torch.float32, self.video, window, settings,
                           {'width': 216, 'height': 384}, self.tmp / 'partial.mp4')
        self.assertEqual(self.kept, [])
        self.assertEqual(self.rows, [])


if __name__ == '__main__':
    unittest.main()
