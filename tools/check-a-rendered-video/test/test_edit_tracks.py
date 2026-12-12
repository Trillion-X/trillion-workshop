"""edit_opens_as_tracks: the edit exports to OpenTimelineIO and reads back as its tracks. The good case is a made-up edit with picture, a split, an overlay,
narration and music, exported by the Workshop's own exporter (media-composition export-editor-timeline.mjs). The bad cases are an export that is missing
(grade_rule:an-edit-opens-in-any-editor-as-its-tracks, the owner's Dec 9 2026 question answered with a rule against opening apps and no export), one that
lost the layer tracks, and one whose cuts no longer match the recipe. Needs node. Run: python3 test/run_tests.py test_edit_tracks.py"""
import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'do-work'))

import edit_tracks  # noqa: E402

IDENTITY = '1f:' + 'ab' * 32


def edit():
    return {
        'encode': {'width': 1080, 'height': 1920, 'fps': '30/1'},
        'spine': {'segments': [
            {'id': 'stack', 'kind': 'split', 'layout': 'v', 'duration': 3, 'frames': 90, 'speed': 0.5, 'muted': True,
             'sources': [{'source': '/Volumes/Disk A/clip one.mp4', 'identity': IDENTITY, 'in': 1, 'out': 2.5}, {'source': 'assets/two.mp4', 'in': 0, 'out': 1.5}]},
            {'id': 'after', 'kind': 'clip', 'source': 'assets/two.mp4', 'in': 1.9, 'out': 3.9666667, 'frames': 62, 'muted': True},
            {'id': 'last', 'kind': 'clip', 'source': 'assets/three.mp4', 'in': 0, 'out': 2.1, 'frames': 63},
        ]},
        'image_overlays': [{'image_path': 'cards/title.png', 'start': 0.5, 'end': 2.0}],
        'audio_graph': {'narration': [{'artifact': 'voice/hook.wav', 'start': 0, 'in': 0, 'out': 2, 'role': 'voice'}],
                        'music_bed': {'artifact': 'music/bed.wav', 'trim': [0, 5], 'volume': 0.5}},
    }


class EditOpensAsTracks(unittest.TestCase):
    def test_an_edit_the_exporter_writes_reads_back_with_no_problem(self):
        count, detail = edit_tracks.edit_opens_as_tracks(edit())
        self.assertEqual((count, detail['problems']), (0, []))
        names = [t['name'] for t in detail['tracks']]
        self.assertEqual(names[:2], ['V1', 'V2'])
        self.assertEqual(len(names), 2 + 1 + 2)      # V1, the split's second cell V2, the overlay, the music bed and the narration row

    def test_no_export_is_a_problem_naming_it(self):
        with tempfile.TemporaryDirectory() as folder:
            count, detail = edit_tracks.edit_opens_as_tracks(edit(), str(Path(folder) / 'edit.otio'))
        self.assertEqual(count, 1)
        self.assertEqual(detail['problems'][0]['what'], 'no export')

    def test_an_export_that_is_not_opentimelineio_is_not_an_export(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'edit.otio'
            path.write_text(json.dumps({'protocol': 'edit-list/1', 'cuts': []}))
            count, detail = edit_tracks.edit_opens_as_tracks(edit(), str(path))
        self.assertEqual((count, detail['problems'][0]['what']), (1, 'no export'))

    def exported(self):
        with tempfile.TemporaryDirectory() as folder:
            otio, result = edit_tracks.make_export(edit(), folder)
        self.assertEqual(result['sequence']['cuts'], 3)
        return otio

    def read_with(self, otio):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'edit.otio'
            path.write_text(json.dumps(otio))
            return edit_tracks.edit_opens_as_tracks(edit(), str(path))

    def test_an_export_that_lost_the_layer_tracks_fails_naming_each_kind(self):
        otio = self.exported()
        otio['tracks']['children'] = [t for t in otio['tracks']['children'] if t['name'].startswith('V') and t['name'] in ('V1', 'V2')]
        count, detail = self.read_with(otio)
        self.assertEqual(count, 3)
        self.assertEqual({p['what'] for p in detail['problems']}, {'image-overlay tracks', 'music tracks', 'narration tracks'})

    def test_a_cut_of_another_length_and_a_moved_in_point_and_a_reordered_picture_track_fail(self):
        otio = self.exported()
        v1 = otio['tracks']['children'][0]['children']
        v1[1]['source_range']['duration']['value'] = 40
        v1[2]['source_range']['start_time']['value'] = 12
        count, detail = self.read_with(otio)
        self.assertEqual({(p['what'], p.get('segment')) for p in detail['problems']}, {('cut length', 'after'), ('source in-point', 'last'), ('sequence length', None)})
        v1.reverse()
        self.assertIn('picture track order', {p['what'] for p in self.read_with(otio)[1]['problems']})

    def test_a_layer_with_no_length_is_not_measured_without_source_metadata_and_a_missing_track_with_it(self):
        bare = copy.deepcopy(edit())
        bare['audio_graph']['narration'] = [{'artifact': 'voice/no-length.wav', 'start': 0}]      # no out, and no probe given: its length is unknown
        with self.assertRaises(edit_tracks.Unmeasurable) as caught:
            edit_tracks.edit_opens_as_tracks(bare)
        self.assertIn('narration 0', str(caught.exception))
        # a probe that does not cover the layer leaves it unplaced: now a mismatch of the recipe and its export
        count, detail = edit_tracks.edit_opens_as_tracks(bare, None, {'/elsewhere.wav': {'duration': 3}})
        self.assertIn('layer not placed', {p['what'] for p in detail['problems']})
        self.assertIn('narration tracks', {p['what'] for p in detail['problems']})
        # a real mismatch is still counted when a layer is not measured
        with tempfile.TemporaryDirectory() as folder:
            otio, _ = edit_tracks.make_export(bare, folder)
            otio['tracks']['children'][0]['children'][1]['source_range']['duration']['value'] = 40
            path = Path(folder) / 'lengths.otio'
            path.write_text(json.dumps(otio))
            self.assertGreaterEqual(edit_tracks.edit_opens_as_tracks(bare, str(path))[0], 1)

    def test_generated_sound_that_names_no_file_is_not_a_missing_track(self):
        spoken = copy.deepcopy(edit())
        spoken['audio_graph']['narration'].append({'start': 1, 'name': 'made voice'})
        self.assertEqual(edit_tracks.edit_opens_as_tracks(spoken)[0], 0)

    def test_an_edit_with_no_spine_is_unmeasurable_never_a_pass(self):
        with self.assertRaises(edit_tracks.Unmeasurable):
            edit_tracks.edit_opens_as_tracks({'spine': {'segments': []}})

    def test_a_graded_and_cropped_edit_round_trips_its_looks_and_an_export_that_drops_them_fails(self):
        """the owner's words were about the edit opening as the edit, looks included (Part D of the export carries them as metadata.trillion.looks)"""
        looked = copy.deepcopy(edit())
        looked['spine']['segments'][1].update({'grade': 'lut3d=file=${LUT}', 'grade_lut_ref': IDENTITY, 'crop': {'x': 0, 'y': 10, 'w': 1080, 'h': 1500}})
        self.assertEqual(edit_tracks.edit_opens_as_tracks(looked)[0], 0)
        with tempfile.TemporaryDirectory() as folder:
            otio, _ = edit_tracks.make_export(looked, folder)
            entry = otio['tracks']['children'][0]['children'][1]
            self.assertEqual(entry['metadata']['trillion']['looks']['crop'], looked['spine']['segments'][1]['crop'])
            del entry['metadata']['trillion']['looks']
            path = Path(folder) / 'dropped.otio'
            path.write_text(json.dumps(otio))
            count, detail = edit_tracks.edit_opens_as_tracks(looked, str(path))
        self.assertEqual({(p['what'], p['look']) for p in detail['problems']}, {('look not exported', 'grade'), ('look not exported', 'grade_lut_ref'), ('look not exported', 'crop')})


if __name__ == '__main__':
    unittest.main()
