"""Coverage/refusal checks and one real FFmpeg/Files-stream storyboard fixture."""
import copy
import hashlib
import importlib.util
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

HERE = Path(__file__).resolve().parent
WORKSHOP = HERE.parents[2]
PROGRAM = HERE.parent / 'do-work' / 'storyboard.py'
spec = importlib.util.spec_from_file_location('storyboard', PROGRAM)
storyboard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(storyboard)
ID = '1f:' + 'a' * 64


def times(event, fields):
    return [event['at'], event['out']]


class SelectionTests(unittest.TestCase):
    def test_each_then_span_and_short_graphic_is_represented_without_changing_layout(self):
        plan = {'segments': [{}, {}]}
        clips = [{'id': '00', 'kind': 'clip', 'source': ID, 'in': 3.3, 'out': 6.3, 'frames': 90},
                 {'id': '00b', 'kind': 'clip', 'source': ID, 'in': 69.4, 'out': 72.1, 'frames': 81},
                 {'id': '01', 'kind': 'clip', 'source': ID, 'in': 12.2, 'out': 13.2, 'frames': 30}]
        edit = {'spine': {'segments': clips}}
        before = copy.deepcopy(edit)
        views, total = storyboard.windows(edit, plan, 30)
        samples = storyboard.choose_frames(views, {'events': [{'id': 'very-short-tag', 'at': .1, 'out': .3},
                    {'id': 'late-tag', 'at': 4.0, 'out': 5.2}]}, 30, total, times, {})
        self.assertEqual({x['clip_id'] for x in samples}, {'00', '00b', '01'})
        self.assertEqual({g for x in samples for g in x['graphics']}, {'very-short-tag', 'late-tag'})
        self.assertEqual(edit, before)
        second = next(x for x in samples if x['clip_id'] == '00b')
        self.assertAlmostEqual(second['source_s'], 69.4 + second['local_s'])

    def test_one_frame_keeps_grade_crop_and_same_reframe_clock(self):
        clip = {'id': '00', 'kind': 'clip', 'source': ID, 'in': 12, 'out': 14, 'frames': 60,
                'matrix': 'bt709', 'matrix_from': 'default: the stream says no matrix and has 1920 lines (HD is Rec.709)',
                'grade': 'lut3d=file=look.cube', 'crop_rect': {'x': .2, 'y': 0, 'w': .6, 'h': 1},
                'reframe': {'track': [{'t': 0, 'cx': .2}, {'t': 2, 'cx': .8}]}, 'sharpen': .1}
        before = copy.deepcopy(clip)
        sample = {'index': 2, 'source_s': 13, 'local_s': 1}
        frame = storyboard.one_frame(clip, sample, 'http://127.0.0.1:12/fresh/' + ID)
        self.assertEqual(frame['still'], {'at': 13})
        self.assertEqual(frame['grade'], clip['grade'])
        self.assertEqual(frame['crop_rect'], clip['crop_rect'])
        self.assertEqual(frame['matrix_from'], clip['matrix_from'])
        self.assertEqual(storyboard.windows({'spine': {'segments': [clip]}}, {'segments': [{}]}, 30)[1], 60)
        self.assertEqual([p['t'] for p in frame['reframe']['track']], [-1, 1])
        self.assertEqual(clip, before)

    def test_source_is_reopened_by_identity_and_unsupported_time_effects_refuse(self):
        self.assertEqual(storyboard.source_identity('http://127.0.0.1:8765/old-stream/' + ID), ID)
        for invalid in ('/home/someone/movie.mp4', 'https://example.com/' + ID, 'http://127.0.0.1:12/' + ID + '?token=x'):
            with self.assertRaises(ValueError):
                storyboard.source_identity(invalid)
        clip = {'id': '00', 'kind': 'clip', 'source': ID, 'in': 0, 'out': 1, 'frames': 30, 'speed': .5}
        with self.assertRaisesRegex(ValueError, 'unsupported temporal'):
            storyboard.windows({'spine': {'segments': [clip]}}, {'segments': [{}]}, 30)
        clip.pop('speed')
        with self.assertRaisesRegex(ValueError, 'transitions'):
            storyboard.windows({'spine': {'segments': [clip], 'transitions': [{'duration': .2}]}}, {'segments': [{}]}, 30)


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('node'), 'real storyboard test needs FFmpeg and Node')
class RenderTests(unittest.TestCase):
    def test_a_valid_container_with_no_decoded_picture_cannot_pass_as_a_storyboard(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            path = out / 'empty.mp4'
            made = subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=size=16x16:rate=30',
                                   '-t', '0', '-c:v', 'libx264', str(path)], capture_output=True, text=True)
            self.assertEqual(made.returncode, 0, made.stderr)
            self.assertTrue(path.is_file())
            with self.assertRaisesRegex(ValueError, 'must decode exactly 1 pictures'):
                storyboard.verify_sampled_frames(path, 1, out)
            self.assertTrue((out / 'sampled-frames-probe.stdout.json').is_file())

    def test_real_source_sampling_overlay_composition_and_keeps_preserve_original_layout(self):
        sys.path.insert(0, str(WORKSHOP / 'tools/assemble-a-plan-into-a-cut/test'))
        from fixture_world import make_world, request
        from PIL import Image
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            world = make_world(root / 'original')
            req = request(world)
            req['voice'].pop('say')
            # A batch keeper fixture returns the real BLAKE3 content identities,
            # so recovery must verify bytes rather than accept an arbitrary 1f.
            keeper = root / 'keeper.py'
            keeper.write_text("import json, subprocess, sys\nfrom pathlib import Path\n"
                              "for line in Path(sys.argv[1]).read_text().splitlines():\n"
                              " row=json.loads(line)\n"
                              " digest=subprocess.check_output(['b3sum','--',row['path']],text=True).split()[0]\n"
                              " print(json.dumps({**row,'identity':'1f:'+digest,'kept':True}))\n")
            req['keep']['many_argv'] = [sys.executable, str(keeper), {'fill': 'list'}]
            run = {'run': 'original-fixture', 'recipe': 'workflow:original', 'step': 'edit'}
            req['made_by_run'] = run
            plan = {'slug': 'story-fixture', 'format': {'option': 'chain', 'medium': 'film'},
                    'segments': [{'kind': 'opening', 'clip': 'take-one', 'from': 1, 'to': 2, 'text': 'first beat'},
                                 {'kind': 'reply', 'clip': 'take-two', 'from': 3, 'to': 4, 'text': 'second beat'}]}
            ids = {Path(path).stem: identity for identity, path in json.loads((world['media'] / 'identities.json').read_text()).items()}
            fps, dur = 24000 / 1001, 24 / (24000 / 1001)
            clips = [{'id': '00', 'kind': 'clip', 'source': 'http://127.0.0.1:1/expired/' + ids['take-one'], 'in': 1, 'out': 1 + dur, 'frames': 24,
                      'grade': 'eq=saturation=0', 'muted': True},
                     {'id': '01', 'kind': 'clip', 'source': 'http://127.0.0.1:1/expired/' + ids['take-two'], 'in': 3, 'out': 3 + dur, 'frames': 24, 'muted': True}]
            work = Path(req['folders']['work']) / plan['slug']
            work.mkdir(parents=True)
            for name in ('seen', 'specs'):
                Path(req['folders'][name]).mkdir(parents=True)
            layout = {'edit': {'encode': {'width': 640, 'height': 360, 'fps': '24000/1001'}, 'spine': {'segments': clips}},
                      'timeline': [{'seg': i, 'start': i * dur, 'dur': dur} for i in range(2)]}
            paths = [work / (name + '.json') for name in layout]
            for path, value in zip(paths, layout.values()):
                path.write_text(json.dumps(value))
            sp = Path(req['folders']['specs']) / (plan['slug'] + '.json')
            sp.write_text(json.dumps({'id': plan['slug'], 'frame': [640, 360], 'duration_s': 2 * dur,
                'events': [{'id': 'caption1', 'at': 0, 'out': dur - .1, 'box': [20, 20, 80, 80]},
                           {'id': 'caption2', 'at': dur, 'out': 2 * dur - .1, 'box': [20, 20, 80, 80]}]}))
            paths.append(sp)
            plan_path = world['plans'] / (plan['slug'] + '.json')
            plan_path.write_text(json.dumps(plan))
            req_path = world['root'] / 'request.json'
            req_path.write_text(json.dumps(req))
            job = {'runtime': {'workshop': str(WORKSHOP), 'entrypoint_sha256': hashlib.sha256((WORKSHOP / 'tools/assemble-a-plan-into-a-cut/do-work/assemble.py').read_bytes()).hexdigest()},
                   'request': {'path': str(req_path), 'json_sha256': 'a' * 64}, 'plan': {'path': str(plan_path), 'json_sha256': 'b' * 64},
                   'supporting_json': [], 'run': run, 'slug': plan['slug']}
            job_path = root / 'job.json'
            job_path.write_text(json.dumps(job))
            before = {path: path.read_bytes() for path in [*paths, req_path, plan_path]}
            out = root / 'storyboard'
            ran = subprocess.run([sys.executable, '-I', str(PROGRAM), '--job', str(job_path), '--out', str(out)], capture_output=True, text=True, timeout=120)
            self.assertEqual(ran.returncode, 0, ran.stdout[-2000:] + ran.stderr[-2000:])
            result = json.loads(ran.stdout.strip().splitlines()[-1])['result']
            self.assertEqual(result['samples'], 2)
            self.assertTrue(result['before_full_render'])
            self.assertGreater(len(result['kept']), 4)
            self.assertTrue(all(storyboard.IDENTITY.fullmatch(row['identity']) for row in result['kept']))
            manifest = json.loads(Path(result['storyboard']).read_text())
            self.assertEqual(manifest['decoded_samples'], {'decoded_frames': 2, 'width': 640, 'height': 360})
            self.assertEqual(set(manifest['layout_snapshots']), {'edit', 'timeline', 'spec'})
            for saved in manifest['layout_snapshots'].values():
                self.assertEqual(Path(saved['path']).read_bytes(), before[Path(saved['original_path'])])
                self.assertIn(saved['path'], {row['path'] for row in result['kept']})
            self.assertEqual({path: path.read_bytes() for path in before}, before)
            self.assertFalse((Path(req['folders']['seen']) / (plan['slug'] + '.mp4')).exists())
            first = Image.open(out / 'frame-001.jpg')
            self.assertEqual(first.size, (640, 360))
            self.assertGreater(min(first.getpixel((40, 40))), 245, 'the original renderer\'s opaque caption must appear on the source frame')
            pixel = first.getpixel((300, 170))
            self.assertLessEqual(max(pixel) - min(pixel), 6, 'the original desaturation must survive the YUV and JPEG quantization')

            recovery_spec = importlib.util.spec_from_file_location('keep_storyboard', PROGRAM.with_name('keep-storyboard.py'))
            recovery = importlib.util.module_from_spec(recovery_spec)
            recovery_spec.loader.exec_module(recovery)
            pin = lambda path: {'path': str(path), 'sha256': hashlib.sha256(Path(path).read_bytes()).hexdigest()}
            job['storyboard'] = {'manifest': pin(out / 'storyboard.json'), 'keep_list': pin(out / 'keep-list.jsonl'),
                'sample_edit': pin(out / 'sample-edit.json'), 'storyboard_entrypoint_sha256': manifest['runtime']['storyboard_entrypoint']['sha256'],
                'artifacts': [{'path': row['path'], 'identity': row['identity'], 'bytes': Path(row['path']).stat().st_size} for row in result['kept']]}
            job_path.write_text(json.dumps(job))
            original_artifacts = {path: path.read_bytes() for path in out.rglob('*') if path.is_file()}
            sys.path.insert(0, str(WORKSHOP / 'tools/assemble-a-plan-into-a-cut/do-work'))
            import assemble
            import media
            import streams
            with patch.object(media, 'render', side_effect=AssertionError('keep-only rendered media')), \
                 patch.object(streams, 'urls_for', side_effect=AssertionError('keep-only reopened source media')):
                recovered = recovery.run(job_path, root / 'recovered-keeps')
            self.assertFalse(recovered['rerendered'])
            self.assertFalse(recovered['approved'])
            self.assertEqual(recovered['kept'], result['kept'])
            self.assertEqual(recovered['decoded_samples'], manifest['decoded_samples'])
            self.assertEqual({path: path.read_bytes() for path in original_artifacts}, original_artifacts)
            self.assertEqual({path: path.read_bytes() for path in before}, before)

            with self.subTest('changed original layout refuses before keeper'):
                paths[0].write_text('{}')
                with patch.object(recovery.storyboard, 'keep_files', side_effect=AssertionError('unexpected keep')):
                    with self.assertRaisesRegex(ValueError, 'original saved layout changed'):
                        recovery.run(job_path, root / 'changed-layout')
                paths[0].write_bytes(before[paths[0]])
            with self.subTest('changed existing picture refuses before keeper'):
                picture = Path(result['kept'][0]['path'])
                picture.write_bytes(original_artifacts[picture] + b'changed')
                with patch.object(recovery.storyboard, 'keep_files', side_effect=AssertionError('unexpected keep')):
                    with self.assertRaisesRegex(ValueError, 'byte count changed'):
                        recovery.run(job_path, root / 'changed-picture')
                picture.write_bytes(original_artifacts[picture])
            with self.subTest('manifest edits refuse at raw pin'):
                (out / 'storyboard.json').write_text('{}')
                with self.assertRaisesRegex(ValueError, 'Reviewed storyboard file changed'):
                    recovery.run(job_path, root / 'changed-manifest')
                (out / 'storyboard.json').write_bytes(original_artifacts[out / 'storyboard.json'])
            with self.subTest('a syntactically valid but wrong keeper identity is not success'):
                wrong = copy.deepcopy(result['kept'])
                wrong[0]['identity'] = '1f:' + '0' * 64
                with patch.object(recovery.storyboard, 'keep_files', return_value=wrong):
                    with self.assertRaisesRegex(ValueError, 'identity different'):
                        recovery.run(job_path, root / 'wrong-kept-identity')
                self.assertFalse((root / 'wrong-kept-identity/kept-storyboard.json').exists())
            with self.subTest('an extra file cannot enter the reviewed keep list'):
                outside = root / 'unrelated.txt'
                outside.write_text('unrelated')
                modified = copy.deepcopy(job)
                modified['storyboard']['artifacts'].append({'path': str(outside), 'identity': '1f:' + '0' * 64, 'bytes': 9})
                listing = out / 'keep-list.jsonl'
                with listing.open('a') as stream:
                    stream.write(json.dumps({'path': str(outside), 'role': 'intermediate', 'facts': {'purpose': 'storyboard', 'made_before_full_render': True}}) + '\n')
                modified['storyboard']['keep_list'] = pin(listing)
                job_path.write_text(json.dumps(modified))
                with patch.object(recovery.storyboard, 'keep_files', side_effect=AssertionError('unexpected keep')):
                    with self.assertRaisesRegex(ValueError, 'keep list must cover exactly'):
                        recovery.run(job_path, root / 'unrelated-keep')
                listing.write_bytes(original_artifacts[listing])


if __name__ == '__main__':
    unittest.main()
