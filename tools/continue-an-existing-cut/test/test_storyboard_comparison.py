import copy
import hashlib
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

PROGRAM = Path(__file__).resolve().parents[1] / 'do-work/compare-storyboard-layout.py'
spec = importlib.util.spec_from_file_location('compare_storyboard_layout', PROGRAM)
review = importlib.util.module_from_spec(spec)
spec.loader.exec_module(review)
ID = '1f:' + 'a' * 64


class ComparisonTests(unittest.TestCase):
    def fixture(self, root):
        values = {
            'edit': {'spine': {'segments': [{'source': 'http://127.0.0.1:7001/old/' + ID, 'in': 2.3, 'frames': 90,
                                            'grade': 'original.cube', 'reframe': {'track': [{'t': 0, 'cx': .4}]}}]}},
            'timeline': [{'seg': 0, 'start': 0, 'dur': 3.0}],
            'spec': {'events': [{'text': 'Original words', 'times': [.1, .5], 'ends': [.4, .8]}]}}
        before, after, hashes = {}, {}, {}
        for kind, value in values.items():
            before[kind] = str(root / ('before-' + kind + '.json'))
            after[kind] = str(root / ('after-' + kind + '.json'))
            raw = json.dumps(value, indent=2).encode()
            Path(before[kind]).write_bytes(raw)
            Path(after[kind]).write_bytes(raw)
            hashes[kind] = {'path': before[kind], 'bytes': len(raw), 'sha256': hashlib.sha256(raw).hexdigest()}
        manifest = root / 'storyboard.json'
        manifest.write_text(json.dumps({'protocol': 'existing-cut-storyboard/1', 'before_full_render': True,
            'run': {'run': 'original', 'recipe': 'workflow:original', 'step': 'edit'}, 'slug': 'original-plan',
            'original_layout': hashes, 'layout_snapshots': hashes}))
        return manifest, before, after, values

    def test_fresh_loopback_sources_match_with_raw_and_canonical_hashes_preserved(self):
        with tempfile.TemporaryDirectory() as folder:
            manifest, before, after, values = self.fixture(Path(folder))
            values['edit']['spine']['segments'][0]['source'] = 'http://127.0.0.1:9009/new/' + ID
            Path(after['edit']).write_text(json.dumps(values['edit']))
            result = review.compare(manifest, after)
            self.assertTrue(result['ok'])
            edit = result['files']['edit']
            self.assertNotEqual(edit['before']['sha256'], edit['after']['sha256'])
            self.assertEqual(edit['canonical_before_sha256'], edit['canonical_after_sha256'])
            self.assertEqual(edit['normalized_after_sources'][0]['identity'], ID)

    def test_every_changed_picture_graphic_and_timeline_choice_is_reported(self):
        with tempfile.TemporaryDirectory() as folder:
            manifest, before, after, values = self.fixture(Path(folder))
            clip = values['edit']['spine']['segments'][0]
            clip.update(source='http://127.0.0.1:9009/' + '1f:' + 'b' * 64, frames=91, grade='different.cube')
            clip['reframe']['track'][0]['cx'] = .5
            values['timeline'][0]['dur'] = 3.1
            values['spec']['events'][0]['text'] = 'Different words'
            values['spec']['events'][0]['ends'] = [.4, .9]
            for kind in review.KINDS:
                Path(after[kind]).write_text(json.dumps(values[kind]))
            result = review.compare(manifest, after)
            self.assertFalse(result['ok'])
            self.assertEqual(result['status'], 'layout_changed')
            self.assertEqual(result['difference_count'], 7)
            self.assertEqual({row['path'] for row in result['files']['spec']['differences']['items']},
                             {'/events/0/text', '/events/0/ends/1'})

    def test_only_source_fields_with_exact_local_files_addresses_are_normalized(self):
        url = 'http://127.0.0.1:9009/' + ID
        before = {'source': url, 'text': url, 'other': {'source': url + '?token=x'},
                  'remote': {'source': 'https://example.com/' + ID}}
        untouched = copy.deepcopy(before)
        changed = []
        result = review.canonical(before, changed)
        self.assertEqual(result['source'], ID)
        self.assertEqual(result['text'], url)
        self.assertEqual(result['other']['source'], url + '?token=x')
        self.assertEqual(result['remote'], before['remote'])
        self.assertEqual(before, untouched)
        self.assertEqual(len(changed), 1)

    def test_a_relocated_snapshot_must_still_have_the_storyboard_exact_raw_bytes(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            manifest, before, after, values = self.fixture(root)
            moved = dict(before)
            moved['edit'] = str(root / 'copied-edit.json')
            Path(moved['edit']).write_bytes(Path(before['edit']).read_bytes())
            self.assertTrue(review.compare(manifest, after, moved)['ok'])
            Path(moved['edit']).write_text(json.dumps(values['edit']))
            with self.assertRaisesRegex(ValueError, 'raw bytes recorded'):
                review.compare(manifest, after, moved)

    def test_array_order_and_json_types_are_not_silently_erased(self):
        diff = review.differences({'points': [1, 2], 'flag': True}, {'points': [2, 1], 'flag': 1})
        self.assertEqual(diff['count'], 3)
        self.assertEqual(diff['items'][0]['kind'], 'type_changed')


if __name__ == '__main__':
    unittest.main()
