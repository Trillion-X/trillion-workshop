"""Run every test in test_assemble.py, test_media_probe.py, test_trim_line_end_tics.py, test_sound_edges.py, test_framing.py, test_breath_picture.py, test_room_fill.py, test_cut_in_the_wrong_place.py and the others listed below and print one JSON line: {"ok", "ran", "failures": [...]}. Exit 0 only when all pass."""
import io
import json
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

loader = unittest.defaultTestLoader
suite = unittest.TestSuite([
    loader.loadTestsFromName('test_assemble'),
    loader.loadTestsFromName('test_media_probe'),
    loader.loadTestsFromName('test_trim_line_end_tics'),
    loader.loadTestsFromName('test_segment_store'),
    loader.loadTestsFromName('test_keeper'),
    loader.loadTestsFromName('test_layout_dry_check'),
    loader.loadTestsFromName('test_sound_edges'),
    loader.loadTestsFromName('test_colour'),
    loader.loadTestsFromName('test_framing'),
    loader.loadTestsFromName('test_breath_picture'),
    loader.loadTestsFromName('test_cut_in_the_wrong_place'),
    loader.loadTestsFromName('test_room_fill'),
    loader.loadTestsFromName('test_motion_graphics_renderer_row'),
    loader.loadTestsFromName('test_read_faces'),
])
stream = io.StringIO()
result = unittest.TextTestRunner(stream=stream, verbosity=2).run(suite)
sys.stderr.write(stream.getvalue())
failures = [{'test': str(t), 'trace': tb.strip().splitlines()[-6:]} for t, tb in result.failures + result.errors]
print(json.dumps({'ok': result.wasSuccessful(), 'ran': result.testsRun, 'failures': failures}))
sys.exit(0 if result.wasSuccessful() else 1)
