"""Render the cutter's room fill through the compositor and run the production sound measures on the result."""
import copy
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from types import SimpleNamespace
from blake3 import blake3

from fixture_world import ffmpeg, request, run_tool
from test_assemble import cut, pair_words, pair_world

import measure_a_cut
import test_kept_facts


class RoomBridge(unittest.TestCase):
    def test_donor_must_be_audible_steady_and_clear_of_the_saved_words(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lay = {'srcs': {'owner': ''}}
            spec = {'clear_s': 0.05, 'min_gap_s': 0.25, 'donor': {'clip': 'owner', 'from': 0.2, 'to': 0.6}}
            plan = SimpleNamespace(slug='room', clip_words=lambda _: [], source=lambda _: 'test-owner-source')
            with patch.object(cut.streams, 'exact_sound', side_effect=lambda source, *_: source):
                for name, signal in (
                    ('silence', 'anullsrc=r=48000'),
                    ('transient', 'aevalsrc=0.0005*sin(2*PI*220*t)+if(between(t\\,0.31\\,0.4)\\,0.3*sin(2*PI*400*t)\\,0):s=48000'),
                ):
                    path = root / f'{name}.wav'
                    ffmpeg('-f', 'lavfi', '-i', signal, '-t', '1', str(path))
                    lay['srcs']['owner'] = str(path)
                    with self.assertRaisesRegex(cut.Refused, 'does not contain steady, audible room'):
                        cut.room_donors(plan, lay, spec)
                plan.clip_words = lambda _: [{'start': 0.614, 'end': 0.7}]
                with self.assertRaisesRegex(cut.Refused, 'overlaps a saved word or its guard'):
                    cut.room_donors(plan, lay, spec)

    def test_recordings_with_different_rooms_are_brought_to_the_cuts_room_within_the_cap(self):
        def sound(room_db):
            return {'a': 0.0, 'gain': 0.0, 'l10': [room_db] * 200, 's10': 0.01}
        sounds = {'quiet': sound(-60.0), 'mid': sound(-55.0), 'loud': sound(-40.0)}
        plan = SimpleNamespace(slug='rooms', span_sound=lambda seg, rules, src: sounds[seg['clip']], clip_words=lambda clip: [])
        cut.edged_words, real = (lambda p, seg, rules, srcs, purpose: []), cut.edged_words
        try:
            lay = {'segs': [{'clip': 'quiet'}, {'clip': 'mid'}, {'clip': 'loud'}, {'clip': 'quiet'}], 'srcs': {c: c for c in sounds}}
            spans = {0: {}, 1: {}, 2: {}, 3: {'converted_voice': True}}
            rules = {'audio': {'room_bed': {'level': {'cap_db': 8, 'tolerance_db': 1.0}}}}
            out = cut.room_levels(plan, lay, spans, rules)
            self.assertEqual(out['cut'], -52.0, 'the loudest room, no more than the cap above the quietest')
            self.assertEqual(sorted(out['lift']), [0, 1], 'the quietest two are lifted; the loud one and the re-voiced span are not')
            self.assertAlmostEqual(10 * __import__('math').log10(10 ** (-60 / 10) + 10 ** (out['lift'][0] / 10)), -52.0, delta=0.01)
            rules['audio']['room_bed']['level'] = None
            self.assertEqual(cut.room_levels(plan, lay, spans, rules), {'cut': None, 'lift': {}}, 'off')
        finally:
            cut.edged_words = real

    def test_a_donor_is_found_before_the_first_word_when_none_is_named_and_refused_when_there_is_no_room(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / 'rec.wav'
            # 2 s of steady room, then speech from 2.0 s
            ffmpeg('-f', 'lavfi', '-i', 'anoisesrc=r=48000:d=2:a=0.0005:s=3', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=2:sample_rate=48000',
                   '-filter_complex', '[1:a]volume=0.3[s];[0:a][s]concat=n=2:v=0:a=1', str(path))
            lay = {'srcs': {'owner': str(path)}, 'segs': []}
            spec = {'clear_s': 0.05, 'min_gap_s': 0.25}
            words = [{'start': 2.0, 'end': 3.9, 'text': 'speech'}]
            plan = SimpleNamespace(slug='room', clip_words=lambda _: words, source=lambda _: 'test-owner-source')
            with patch.object(cut.streams, 'exact_sound', side_effect=lambda source, *_: source):
                donors = cut.room_donors(plan, lay, spec)
                self.assertEqual(list(donors), ['owner'])
                found = donors['owner']['stretches']
                self.assertTrue(all(b <= 2.0 - spec['clear_s'] + 1e-6 for _, b, _ in found), 'room clear of the first word')
                self.assertGreaterEqual(max(b - a for a, b, _ in found), 1.5, 'the whole run of room before the first word, not one short sample')
                words[0] = {'start': 0.05, 'end': 3.95, 'text': 'speech'}
                with self.assertRaisesRegex(cut.Refused, 'no recording in the edit has 0.3 s of steady, audible room'):
                    cut.room_donors(plan, lay, spec)

    def test_measured_room_bridges_silent_pauses_and_a_replaced_moving_span(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            world = pair_world(root, -60)
            plan_path = world['plans'] / 'pair-fixture.json'
            plan = json.loads(plan_path.read_text())
            text = 'Room stays under this voice.'
            take = world['voice'] / 'take.wav'
            take.with_suffix('.txt').write_text(text)
            ffmpeg('-f', 'lavfi', '-i', 'aevalsrc=if(between(t\\,0.16\\,0.55)\\,0.2*sin(2*PI*220*t)\\,0):s=48000:d=1.0',
                   '-c:a', 'pcm_s24le', str(take))
            take.with_suffix('.words.json').write_text(json.dumps({'words': [
                {'text': word, 'start': 0.16 + 0.08 * i, 'end': 0.23 + 0.08 * i} for i, word in enumerate(text.split())
            ]}))
            # The speech recordings have at most 0.72 s of clear room. The quieter background recording provides a donor outside
            # its shown interval long enough for every stretch the cut fills (room is never looped), so this exercises the
            # explicit donor and its gain match.
            donor = world['media'] / 'room.mp4'
            ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24000/1001:duration=9',
                   '-f', 'lavfi', '-i', 'anoisesrc=r=48000:d=9:a=0.00043:s=23',
                   '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-b:a', '256k', str(donor))
            identity = '1f:' + blake3(donor.read_bytes()).hexdigest()
            identity_file = world['media'] / 'identities.json'
            identity_file.write_text(json.dumps({**json.loads(identity_file.read_text()), identity: str(donor)}))
            (world['words'] / 'room.words.json').write_text(json.dumps({'source': identity, 'words': [
                {'text': 'outside', 'start': 8.85, 'end': 8.95}
            ]}))
            first, second, _ = plan['segments']
            words = pair_words()
            first.update(to=words[4]['end'], text='one two three four. five', cloned=True)
            second.update({'from': words[3]['start'], 'text': 'four. five six seven eight.'})
            plan['segments'] = [first, {'kind': 'ask', 'text': text, 'over': {'clip': 'room', 'from': 0, 'to': 1.35,
                                                                                 'own_sound': 'replace'}}, second]
            plan_path.write_text(json.dumps(plan))
            req = request(world)
            store = root / 'store.py'
            store.write_text(test_kept_facts.STORE)
            req['facts'] = {'sql': [sys.executable, '-I', str(store), str(root / 'facts.json')], 'database': 'x', 'table': 'recording_facts'}
            req['overlay_renderer']['specs']['cut']['encode'] = {'codec': 'qtrle'}  # no owner rows to read on a test computer
            req['rows'] = {'format': {'breath_min': 0.3, 'room_join_max_db': 3, 'bridge_joins': True},
                           'room': {'donor': {'clip': 'room', 'from': 1.5, 'to': 8.6}}}
            req['rules'] = {'edges': {'breath_s': {'row': 'format.breath_min'}},
                            'audio': {'room_bed': {'bridge_joins': {'row': 'format.bridge_joins'}, 'min_gap_s': 0.8,
                                                    'donor': {'row': 'room.donor'}}}}
            checks = [{'id': 'breath', 'measure': 'breath_s', 'at_least': {'row': 'format.breath_min'}},
                      {'id': 'room', 'measure': 'room_join', 'at_most': {'row': 'format.room_join_max_db'}}]

            def build(setting, mode):
                target = root / mode
                target.mkdir()
                local = copy.deepcopy(req)
                local['rows']['format']['bridge_joins'] = setting
                local['folders'] = {key: str(target / Path(value).name) for key, value in req['folders'].items()}
                with patch.dict(os.environ, {'FAKE_RENDERER_SILENT': '1'}):
                    code, out = run_tool('build', local, 'pair-fixture')
                self.assertEqual(code, 0, out)
                saved = out['result']
                work = target / 'measure'
                work.mkdir()
                value = measure_a_cut.run({'cut': saved['cut'], 'timeline': saved['timeline'], 'cut_words': saved['words'],
                                           'rows': req['rows'], 'checks': checks}, work)
                return saved, {item['id']: item for item in value['checks']}

            before, old = build(False, 'before')
            after, fixed = build(True, 'after')
            if os.getenv('ROOM_BRIDGE_PRINT_MEASURES'):
                print(json.dumps({'old': old, 'fixed': fixed}, indent=2))
            self.assertIs(old['room']['passed'], False, old['room'])
            self.assertGreater(old['room']['value'], 30, old['room'])
            self.assertIs(fixed['room']['passed'], True, fixed['room'])
            self.assertIs(fixed['breath']['passed'], True, fixed['breath'])
            self.assertEqual([row[0] for row in fixed['room']['detail']['joins'] if row[1] is None], [], fixed['room'])
            self.assertEqual(len(fixed['room']['detail']['joins']), 2)
            self.assertEqual(json.loads(Path(before['words']).read_text())['words'], json.loads(Path(after['words']).read_text())['words'])
            self.assertEqual(Path(before['timeline']).read_bytes(), Path(after['timeline']).read_bytes())

            def timeline_audio(made):
                return json.loads(Path(made['edit']).read_text())['audio_graph']['narration']

            beds = [row for row in timeline_audio(after) if row.get('ambient_from')]
            self.assertTrue(beds, 'the bridge records its original source interval')
            for bed in beds:
                self.assertGreaterEqual(bed['ambient_from']['in'], 1.5, 'a slice of the named donor')
                self.assertLessEqual(bed['ambient_from']['out'], 8.6, 'a slice of the named donor')
                self.assertIn('volume=', bed['audio_filters'])
                self.assertNotIn('aloop', bed['audio_filters'], 'room is never looped')
                self.assertNotIn('recording', bed)
                self.assertNotIn('converted_voice', bed)
            keys = ('name', 'start', 'in', 'out', 'recording', 'converted_voice', 'original', 'picture_over')
            def speech(made):
                return [{k: row[k] for k in keys if k in row} for row in timeline_audio(made)
                        if row.get('recording') or row.get('picture_over')]
            self.assertEqual(speech(before), speech(after))
            self.assertEqual(len(speech(after)), 3)
            self.assertTrue(speech(after)[0]['converted_voice'])


if __name__ == '__main__':
    unittest.main()
