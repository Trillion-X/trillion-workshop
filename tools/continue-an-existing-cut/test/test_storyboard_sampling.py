"""The render-only boundary must leave an exact keep list without claiming a keep."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

PROGRAM = Path(__file__).resolve().parents[1] / 'do-work' / 'storyboard.py'
spec = importlib.util.spec_from_file_location('storyboard_sampling', PROGRAM)
storyboard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(storyboard)


class SamplingBoundaryTests(unittest.TestCase):
    def test_rendered_evidence_can_resume_exact_keep_without_sending_or_claiming_approval(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)
            manifest, picture = out / 'storyboard.json', out / 'frame-001.jpg'
            manifest.write_text('{"protocol":"existing-cut-storyboard/1"}')
            picture.write_bytes(b'already rendered fixture')
            before = {path: path.read_bytes() for path in (manifest, picture)}
            items = [(manifest, 'intermediate'), (picture, 'intermediate')]
            answer = {'slug': 'same-cut', 'storyboard': str(manifest), 'before_full_render': True,
                      'samples': 1, 'sheets': [str(picture)], 'original_layout': {'edit': 'exact pin'}}
            with patch.object(storyboard, 'keep_files', side_effect=AssertionError('must not start a sender')):
                pending = storyboard.finish_storyboard({}, 'same-cut', items, out, object(), answer, render_only=True)
            self.assertIs(pending['kept'], False)
            self.assertIs(pending['approved'], False)
            self.assertEqual(pending['next_phase'], 'keep-storyboard')
            self.assertEqual(json.loads((out / 'rendered-storyboard.json').read_text()), pending)
            rows = [json.loads(line) for line in Path(pending['keep_list']).read_text().splitlines()]
            self.assertEqual(rows, storyboard.keep_rows(items))
            self.assertTrue(all(row['role'] == 'intermediate' for row in rows))
            self.assertFalse((out / 'kept-storyboard.json').exists())
            self.assertEqual(before, {path: path.read_bytes() for path in before})
            self.assertNotIn('kept', answer)

    def test_normal_storyboard_still_requires_and_records_the_original_keeper_result(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)
            items = [(out / 'frame.jpg', 'intermediate')]
            keeper_answer = [{'path': str(items[0][0]), 'identity': '1f:' + 'a' * 64}]
            answer = {'slug': 'same-cut', 'before_full_render': True}
            with patch.object(storyboard, 'keep_files', return_value=keeper_answer) as keep:
                result = storyboard.finish_storyboard({'keep': 'original'}, 'same-cut', items, out, 'original scratch', answer)
            keep.assert_called_once_with({'keep': 'original'}, 'same-cut', items, out, 'original scratch')
            self.assertEqual(result['kept'], keeper_answer)
            self.assertEqual(json.loads((out / 'kept-storyboard.json').read_text()), result)
            self.assertFalse((out / 'rendered-storyboard.json').exists())
            self.assertNotIn('kept', answer)


if __name__ == '__main__':
    unittest.main()
