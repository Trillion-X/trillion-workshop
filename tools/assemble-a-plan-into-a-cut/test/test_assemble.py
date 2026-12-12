"""The cutter's tests, on made-up data only: pure readers first, then real ffmpeg runs on recordings drawn by ffmpeg, with a
stand-in renderer, face reader, checker and speaker (test/fixtures). Run: python3 test/run_tests.py"""
import hashlib
import json
import re
import math
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / 'do-work'), str(HERE.parent / 'read-data')]

import cut  # noqa: E402
import assemble  # noqa: E402
import graphics  # noqa: E402
import media  # noqa: E402
import plans  # noqa: E402
import plan_checks  # noqa: E402
from fill import Refused, bind, fill, stdin_json  # noqa: E402
from fixture_world import FIX, PY, fake_renderer_row, make_world, pieces, request, run_tool  # noqa: E402
import spans  # noqa: E402
from plan_pieces import aspects_of, is_slides, pieces_of, span_key  # noqa: E402
from timing import caption_chunks, shifted, times_of, word_times  # noqa: E402

TABLE = {'default': {'hook': {'piece': 'clip'}, 'reply': {'piece': 'clip'}, 'ask': {'piece': 'voiced_line', 'tag': 'made-up tag'}, 'note': {'piece': 'skip'}},
         'formats': {'format_a': {}, 'format_b': {'note': {'piece': 'clip'}}}, 'aspects_by_medium': {'film': ['16:9 640x360'], 'tall': ['9:16 360x640']}}
FIELDS = {'keys': ['at', 'out', 'ready_at'], 'suffix': '_at', 'lists': ['times', 'hits']}


def plan(option, kinds):
    return {'slug': 'made-up', 'format': {'option': option}, 'segments': [{'kind': k} for k in kinds]}


class Pieces(unittest.TestCase):
    def test_a_format_row_overlays_the_default(self):
        self.assertEqual(pieces_of(plan('format_a', ['hook', 'note']), TABLE)['note']['piece'], 'skip')
        self.assertEqual(pieces_of(plan('format_b', ['hook', 'note']), TABLE)['note']['piece'], 'clip')

    def test_a_format_with_no_row_and_an_unnamed_kind_are_refused(self):
        with self.assertRaisesRegex(Refused, 'format format_c is not renderable yet'):
            pieces_of(plan('format_c', ['reply']), TABLE)
        with self.assertRaisesRegex(Refused, 'segment kind page has no piece for format format_a'):
            pieces_of(plan('format_a', ['reply', 'page']), TABLE)
        with self.assertRaisesRegex(Refused, 'format None is not renderable yet'):
            pieces_of({'slug': 'made-up', 'segments': []}, TABLE)

    def test_a_piece_the_cutter_does_not_make_is_refused(self):
        odd = {**TABLE, 'formats': {'format_a': {'hook': {'piece': 'hologram'}}}}
        with self.assertRaisesRegex(Refused, 'piece hologram is not one the cutter makes'):
            pieces_of(plan('format_a', ['hook']), odd)

    def test_aspects_follow_the_medium_and_the_plan_may_add_more(self):
        p = {'format': {'medium': 'tall', 'aspects_also': ['16:9 640x360']}}
        self.assertEqual(aspects_of(p, TABLE), [('9:16 360x640', 360, 640), ('16:9 640x360', 640, 360)])
        with self.assertRaisesRegex(Refused, 'medium radio has no aspects'):
            aspects_of({'slug': 'x', 'format': {'medium': 'radio'}}, TABLE)

    def test_a_plan_is_all_slides_or_all_film(self):
        table = pieces()
        deck = {'slug': 'd', 'format': {'option': 'deck'}, 'segments': [{'kind': 'page'}]}
        self.assertTrue(is_slides(deck, pieces_of(deck, table)))
        mixed = {**deck, 'format': {'option': 'deck'}, 'segments': [{'kind': 'page'}, {'kind': 'reply'}]}
        with self.assertRaisesRegex(Refused, 'mix stills and cuts'):
            is_slides(mixed, pieces_of(mixed, table))

    def test_the_span_key_is_clip_from_to(self):
        self.assertEqual(span_key({'clip': 'take-one', 'from': 1.0, 'to': 2.345}), 'take-one_1.00_2.35')


class Templates(unittest.TestCase):
    def test_fill_by_side_join_each_if_on_side_and_why(self):
        t = {'a': {'fill': 'x'}, 'b': {'by_side': {'left': 1, 'right': 2}}, 'c': {'join': ['n', {'fill': 'x'}]}, 'd': ['--s', {'each': 'xs'}],
             'e': {'if': 'gone', 'then': 1}, 'f': {'if': 'x', 'then': {'fill': 'x'}}, 'on_side': {'left': {'pos': 1}, 'right': {'end': 2}}, 'why': 'note',
             'g': {'inner': {'why': 'deep note', 'k': 3}}}
        self.assertEqual(fill(t, {'x': 5, 'xs': [1, 2], 'gone': None}, 'right'),
                         {'a': 5, 'b': 2, 'c': 'n5', 'd': ['--s', 1, 2], 'f': 5, 'end': 2, 'g': {'inner': {'k': 3}}})

    def test_a_template_naming_an_unmeasured_value_is_refused(self):
        with self.assertRaisesRegex(Refused, 'names "nothing"'):
            fill({'a': {'fill': 'nothing'}}, {'x': 1})

    def test_command_json_stdin_is_optional_and_uses_the_existing_templates(self):
        self.assertIsNone(stdin_json({'argv': ['a-command']}, {}))
        payload = {'value': {'fill': 'measured'}, 'args': [{'each': 'numbers'}], 'why': 'semantic command input',
                   'stands': [{'why': 'literal nested reason', 'artifact': {'fill': 'artifact'}}],
                   'selected': {'if': 'enabled', 'then': {'why': 'conditional reason', 'array': [{'why': 'array reason'}]}}}
        values = {'measured': {'text': 'café'}, 'numbers': [1, 2], 'artifact': 'made-up-ref', 'enabled': True}
        self.assertEqual(json.loads(stdin_json({'stdin_json': payload}, values)),
                         {'value': {'text': 'café'}, 'args': [1, 2], 'why': 'semantic command input',
                          'stands': [{'why': 'literal nested reason', 'artifact': 'made-up-ref'}],
                          'selected': {'why': 'conditional reason', 'array': [{'why': 'array reason'}]}})
        self.assertEqual(stdin_json({'stdin_json': None}, {}), 'null')
        with self.assertRaisesRegex(Refused, 'JSON value'):
            stdin_json({'stdin_json': {'fill': 'not_json'}}, {'not_json': float('nan')})

    def test_keep_why_propagates_through_selected_branches_arrays_and_on_side(self):
        template = {'branch': {'by_side': {'left': {'why': 'selected side', 'array': [{'why': 'inside array'}]},
                                         'right': {'why': 'other side'}}},
                    'on_side': {'left': {'why': 'merged side'}, 'right': {'why': 'other merge'}},
                    'conditional': {'if': 'enabled', 'then': {'why': 'selected conditional'}},
                    'joined': {'join': ['prefix ', {'by_side': {'left': {'why': 'joined value'}, 'right': 'other'}}]}}
        kept = fill(template, {'enabled': True}, 'left', keep_why=True)
        self.assertEqual(kept['branch'], {'why': 'selected side', 'array': [{'why': 'inside array'}]})
        self.assertEqual(kept['why'], 'merged side')
        self.assertEqual(kept['conditional'], {'why': 'selected conditional'})
        self.assertIn('joined value', kept['joined'])
        stripped = fill(template, {'enabled': True}, 'left')
        self.assertEqual(stripped['branch'], {'array': [{}]})
        self.assertNotIn('why', stripped)
        self.assertEqual(stripped['conditional'], {})

    def test_bind_reads_paths_and_values_from_their_owners(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            (base / '.git').mkdir()
            (base / 'sub').mkdir()
            (base / 'owner.json').write_text(json.dumps({'checker': {'line': 7, 'file': {'here': 'sub/f.txt'}}}))
            req = {'p': {'here': 'sub/a.json'}, 'w': {'workshop': 'tools/x'}, 'r': {'repository': 'owner.json'},
                   'n': {'read_json': {'repository': 'owner.json'}, 'at': ['checker', 'line']}, 'whole': {'read_json': {'repository': 'owner.json'}}}
            out = bind(req, str(base / 'sub'), '/workshop-root')
            self.assertEqual(out['p'], str(base / 'sub' / 'sub' / 'a.json'))
            self.assertEqual(out['w'], '/workshop-root/tools/x')
            self.assertEqual(out['r'], str(base / 'owner.json'))
            self.assertEqual(out['n'], 7)
            self.assertEqual(out['whole']['checker']['file'], str(base / 'sub' / 'f.txt'))
            with self.assertRaisesRegex(Refused, r'has no \[.checker., .nope.\]'):
                bind({'n': {'read_json': {'repository': 'owner.json'}, 'at': ['checker', 'nope']}}, str(base / 'sub'), '/w')


class CommandChecks(unittest.TestCase):
    """Real command transport and verdicts on made-up requests, without media, models or ffmpeg."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.work = Path(self.temp.name)

    def row(self, payload, **settings):
        return {'id': 'json-check', 'argv': [PY, str(FIX / 'json_command.py')], 'stdin_json': payload,
                'result_exit_path': ['result', 'exit'], **settings}

    def check(self, payload, **settings):
        return cut.run_checks([self.row(payload, **settings)], {}, self.work)[0]

    def test_process_zero_with_a_failed_semantic_result_cannot_pass(self):
        failed = self.check({'response': {'result': {'exit': 1}}})
        self.assertEqual((failed['process_exit'], failed['exit'], failed['passed'], failed['advisory']), (0, 1, False, False))
        good = self.check({'response': {'result': {'exit': 0}}})
        self.assertTrue(good['passed'])
        self.assertIsNone(good['response_error'])

    def test_held_semantic_result_uses_the_rows_codes_and_final_advisory_policy(self):
        plan_file = self.work / 'plan.json'
        plan_file.write_text(json.dumps({'slug': 'made-up', 'segments': []}))
        row = self.row({'response': {'answer': {'status_code': 73}}}, result_exit_path=['answer', 'status_code'], advisory_exit_codes=[73])
        req = {'plan_checks': [row]}
        go, (result,) = assemble.plan_checks(req, plan_file, self.work)
        self.assertEqual((go, result['passed'], result['advisory'], result['exit']), (True, False, True, 73))
        self.assertFalse(assemble.plan_checks({**req, 'advisory_stops': True}, plan_file, self.work)[0])
        self.assertFalse(assemble.plan_checks({'plan_checks': [{**row, 'advisory_exit_codes': []}]}, plan_file, self.work)[0])

    def test_broken_response_or_nonzero_process_never_passes_or_becomes_advisory(self):
        payloads = [
            {'raw_stdout': 'not JSON'}, {'raw_stdout': ''}, {'response': {}},
            {'response': {'error': 'made-up refusal', 'result': {'exit': 0}}},
            {'response': {'result': {}}}, {'response': []},
            *({'response': {'result': {'exit': value}}} for value in (None, '0', 0.0, True)),
            {'response': {'result': {'exit': 0}}, 'process_exit': 9},
        ]
        for payload in payloads:
            with self.subTest(payload=payload):
                result = self.check(payload, pass_exit_codes=[0, 9, None], advisory_exit_codes=[0, 9, None])
                self.assertFalse(result['passed'])
                self.assertFalse(result['advisory'])
                self.assertTrue(result['response_error'])

    def test_invalid_declared_exit_path_cannot_fall_back_to_process_zero(self):
        for path in ([], 'result.exit', [True]):
            with self.subTest(path=path):
                result = self.check({}, result_exit_path=path)
                self.assertFalse(result['passed'])
                self.assertTrue(result['response_error'])

    def test_default_argv_rows_keep_their_existing_process_exit_behavior(self):
        file = self.work / 'given.txt'
        file.write_text('made-up')
        row = {'id': 'argv-check', 'argv': [PY, str(FIX / 'fake_checker.py'), '2', 'made-up hold', str(file)],
               'pass_exit_codes': [2], 'advisory_exit_codes': [2]}
        result = cut.run_checks([row], {}, self.work)[0]
        self.assertEqual((result['exit'], result['passed'], result['advisory']), (2, True, True))
        self.assertNotIn('response_error', result)

    def test_two_plan_checks_receive_their_own_actual_plan_json(self):
        row = self.row({'actual_plan': {'fill': 'plan'}, 'plan_text': {'fill': 'plan_text'},
                        'capture': {'join': [{'fill': 'work'}, '/received.json']}})
        for slug in ('first-made-up', 'second-made-up'):
            plan = {'slug': slug, 'segments': [{'kind': 'note', 'text': slug}], 'why': 'actual plan data stays intact'}
            file = self.work / f'{slug}.json'
            file.write_text(json.dumps(plan))
            work = self.work / slug
            self.assertTrue(assemble.plan_checks({'plan_checks': [row]}, file, work)[0])
            received = json.loads((work / 'received.json').read_text())
            self.assertEqual(received['actual_plan'], plan)
            self.assertEqual(json.loads(received['plan_text']), plan)

    def test_renderer_json_gets_the_actual_spec_paths_and_numeric_still_seconds(self):
        capture = self.work / 'renderer-input.json'
        row = {**fake_renderer_row(), 'argv': [PY, str(FIX / 'json_command.py')], 'stills_argv': [],
               'stdin_json': {'spec': {'fill': 'spec'}, 'spec_file': {'fill': 'spec_file'}, 'out': {'fill': 'out'},
                              'stills': {'fill': 'stills_seconds'}, 'legacy_stills': {'fill': 'stills'}, 'capture': str(capture)}}
        renderer = graphics.Renderer(row, cut.rules_of({}, (640, 360)))
        spec = {'id': 'actual-spec', 'duration_s': 2, 'events': []}
        out = renderer.render(self.work, spec, spec['id'], stills=[0.25, 1])
        sent = json.loads(capture.read_text())
        self.assertEqual(sent['spec'], spec)
        self.assertEqual(json.loads(Path(sent['spec_file']).read_text()), spec)
        self.assertEqual(sent['out'], str(out))
        self.assertEqual(sent['stills'], [0.25, 1.0])
        self.assertTrue(all(type(t) is float for t in sent['stills']))
        self.assertEqual(sent['legacy_stills'], ['0.25', '1'])

    def test_check_plans_cli_checks_actual_files_and_stops_on_semantic_failure(self):
        plans_folder = self.work / 'plans'
        plans_folder.mkdir()
        for slug in ('first', 'second'):
            (plans_folder / f'{slug}.json').write_text(json.dumps({'slug': slug, 'segments': [{'kind': 'note', 'text': slug}]}))
        row = self.row({'actual_plan': {'fill': 'plan'}, 'capture': {'join': [{'fill': 'work'}, '/received.json']}})
        req = {'plans': {'folder': str(plans_folder)}, 'folders': {'work': str(self.work / 'work')}, 'plan_checks': [row],
               'voice': {'say': [{'argv': ['/must-not-run-a-speaker']}]}, 'overlay_renderer': {'argv': ['/must-not-render']}}
        code, output = run_tool('check-plans', req)
        self.assertEqual(code, 0, output)
        self.assertTrue(output['result']['all_allowed'])
        for slug in ('first', 'second'):
            received = json.loads((self.work / 'work' / slug / 'plan-checks' / 'received.json').read_text())
            self.assertEqual(received['actual_plan']['slug'], slug)
        row['stdin_json']['response'] = {'result': {'exit': 1}}
        code, output = run_tool('check-plans', req, 'second')
        self.assertEqual(code, 1, output)
        self.assertFalse(output['result']['all_allowed'])
        (checked,) = output['result']['plans'][0]['plan_checks']
        self.assertEqual((checked['process_exit'], checked['exit'], checked['passed']), (0, 1, False))
        self.assertEqual(output['result']['plans'][0]['slug'], 'second')

    def test_run_cli_cannot_report_success_when_no_plan_was_selected(self):
        plans_folder = self.work / 'plans'
        plans_folder.mkdir()
        req = {'plans': {'folder': str(plans_folder)}, 'folders': {'work': str(self.work / 'work')}}
        code, output = run_tool('run', req)
        self.assertNotEqual(code, 0, output)
        self.assertIn('no plan with segments was selected for run', output['error'])

    def test_run_cli_preserves_the_failed_check_and_exits_nonzero(self):
        plans_folder = self.work / 'plans'
        plans_folder.mkdir()
        (plans_folder / 'selected.json').write_text(json.dumps({
            'slug': 'selected', 'format': {'option': 'made-up'}, 'segments': [{'kind': 'note'}]}))
        row = self.row({'response': {'result': {'exit': 73}}}, advisory_exit_codes=[73])
        req = {'plans': {'folder': str(plans_folder)}, 'folders': {'work': str(self.work / 'work')},
               'pieces': {'formats': {'made-up': {}}}, 'plan_checks': [row], 'advisory_stops': True}
        code, output = run_tool('run', req)
        self.assertNotEqual(code, 0, output)
        self.assertFalse(output['result']['all_made'])
        (plan,) = output['result']['plans']
        self.assertEqual(plan['status'], 'plan check stopped it')
        self.assertEqual(plan['plan_checks'][0]['exit'], 73)

    def test_run_cli_keeps_a_build_refusal_and_exits_nonzero(self):
        plans_folder = self.work / 'plans'
        plans_folder.mkdir()
        (plans_folder / 'selected.json').write_text(json.dumps({
            'slug': 'selected', 'format': {'option': 'made-up'}, 'segments': [{'kind': 'note'}]}))
        req = {'plans': {'folder': str(plans_folder)}, 'folders': {'work': str(self.work / 'work')},
               'pieces': {'formats': {'made-up': {}}}, 'owner': 'made_up', 'scratch': str(self.work)}
        code, output = run_tool('run', req)
        self.assertNotEqual(code, 0, output)
        self.assertFalse(output['result']['all_made'])
        (plan,) = output['result']['plans']
        self.assertEqual(plan['status'], 'refused')
        self.assertTrue(plan['why'])

    def test_run_cli_cannot_call_an_unrenderable_plan_made(self):
        plans_folder = self.work / 'plans'
        plans_folder.mkdir()
        (plans_folder / 'selected.json').write_text(json.dumps({
            'slug': 'selected', 'format': {'option': 'unknown'}, 'segments': [{'kind': 'note'}]}))
        req = {'plans': {'folder': str(plans_folder)}, 'folders': {'work': str(self.work / 'work')},
               'pieces': {'formats': {'made-up': {}}}}
        code, output = run_tool('run', req)
        self.assertNotEqual(code, 0, output)
        self.assertFalse(output['result']['all_made'])
        self.assertEqual(output['result']['plans'][0]['status'], 'format not renderable')


class Times(unittest.TestCase):
    def test_every_time_at_any_depth_moves_and_nothing_else_does(self):
        e = {'type': 'made-up', 'at': 12.0, 'release_at': 18.0, 'pos': [60, 40], 'w': 620, 'fade_s': 0.4,
             'layers': [{'text': 'a', 'at': 13.0, 'px': 28}], 'floor': {'at': 15.0, 'hits': [15.2, 15.6]}, 'stamps_at': [13.0, 14.0],
             'lit': {'times': [12.1, 12.2], 'dim': 0.75}, 'words_at': ['word', 0.2]}
        s = shifted(e, -10.0, FIELDS)
        self.assertEqual((s['at'], s['release_at'], s['layers'][0]['at'], s['floor']['at'], s['floor']['hits']), (2.0, 8.0, 3.0, 5.0, [5.2, 5.6]))
        self.assertEqual((s['pos'], s['w'], s['fade_s'], s['layers'][0]['px'], s['lit']['dim']), ([60, 40], 620, 0.4, 28, 0.75))
        self.assertEqual((s['stamps_at'], s['lit']['times'], s['words_at']), ([3.0, 4.0], [2.1, 2.2], ['word', 0.2]))
        self.assertEqual(max(times_of(s, FIELDS)), 8.0)

    def test_shown_words_take_the_heard_times(self):
        heard = [{'text': 'What', 'start': 0.3, 'end': 0.5}, {'text': 'is', 'start': 0.6, 'end': 0.7}, {'text': 'this?', 'start': 0.8, 'end': 1.1}]
        self.assertEqual(word_times(['What', 'is', 'this?'], heard, 2.0), [0.3, 0.6, 0.8])
        self.assertEqual(word_times(['What', 'new', 'is', 'this?'], heard, 2.0), [0.3, 0.45, 0.6, 0.8])

    def test_captions_break_after_stops_never_after_a_dangling_word(self):
        rules = {'aim_words': 4, 'min_words': 2, 'min_s': 0.1, 'max_words': 5, 'dangling_words': ['and'], 'clause_words': [], 'stops': '.?!', 'commas': ',;:',
                 'cost': {'after_stop': 0, 'after_comma': 1, 'before_clause': 2, 'elsewhere': 6, 'after_dangling': 100, 'per_word_off_aim': 0.1, 'short': 50}}
        words = [{'text': w, 'start': k * 0.3, 'end': k * 0.3 + 0.2} for k, w in enumerate('one two three four. five six and seven eight.'.split())]
        chunks = [' '.join(w['text'] for w in c) for c in caption_chunks(words, rules)]
        self.assertEqual(chunks, ['one two three four.', 'five six and seven eight.'])
        self.assertEqual(caption_chunks(words, {**{k: v for k, v in rules.items() if k != 'max_words'}, 'dense_words': 4, 'room_words': 1})[0][-1]['text'], 'three')


class SpanSound(unittest.TestCase):
    """the grade row decides a span's sound: the source only when as-is, else its graded file; a missing row or file stops the cut"""
    seg = {'clip': 'take-one', 'from': 10.0, 'to': 20.0}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        folder = Path(self.tmp.name)
        (folder / 'p.json').write_text(json.dumps({'slug': 'p', 'format': {'option': 'chain'}, 'segments': []}))
        (folder / 'p').mkdir()
        self.p = cut.Plan({'pieces': pieces(), 'grades': {'file': 'grades.json', 'as_is': 'kept', 'recreated_key': 'made'}}, folder / 'p.json')
        self.sid = span_key(self.seg)

    def tearDown(self):
        self.tmp.cleanup()

    def test_as_is_plays_the_source_and_a_graded_span_its_file(self):
        self.assertEqual(self.p.span_audio(self.seg, {self.sid: {'treatment': 'kept'}}, 'cam.mp4'), ('cam.mp4', 0.0))
        (self.p.folder / 'fixed.wav').write_bytes(b'made-up')
        got = self.p.span_audio(self.seg, {self.sid: {'treatment': 'fixed', 'audio': 'fixed.wav', 'audio_from': 9.85}}, 'cam.mp4')
        self.assertEqual(got, (str(self.p.folder / 'fixed.wav'), 9.85))
        self.assertTrue(self.p.recreated(self.seg, {self.sid: {'made': True}}))

    def test_no_row_or_a_missing_graded_file_stops_the_cut(self):
        with self.assertRaisesRegex(Refused, f'span {self.sid} has no row'):
            self.p.span_audio(self.seg, {}, 'cam.mp4')
        with self.assertRaisesRegex(Refused, 'is missing'):
            self.p.span_audio(self.seg, {self.sid: {'treatment': 'fixed', 'audio': 'gone.wav', 'audio_from': 9.85}}, 'cam.mp4')
        self.assertEqual(self.p.span_audio(self.seg, None, 'cam.mp4'), ('cam.mp4', 0.0))
        with self.assertRaisesRegex(Refused, f'span {self.sid} is graded remade .* is missing'):
            self.p.span_audio(self.seg, {self.sid: {'grade': 'remade', 'treatment': 'needs-remake', 'audio_from': 9.85}}, 'cam.mp4')

    def test_a_graded_file_named_otherwise_than_the_grader_names_it_stops_the_cut(self):
        self.p.req['grades']['audio_name'] = {'join': ['audio/', {'fill': 'span'}, '.wav']}
        (self.p.folder / 'audio').mkdir()
        (self.p.folder / 'audio' / f'{self.sid}.wav').write_bytes(b'made-up')
        (self.p.folder / 'audio' / 'other-name.wav').write_bytes(b'made-up')
        got = self.p.span_audio(self.seg, {self.sid: {'treatment': 'fixed', 'audio': f'audio/{self.sid}.wav', 'audio_from': 9.85}}, 'cam.mp4')
        self.assertEqual(got, (str(self.p.folder / 'audio' / f'{self.sid}.wav'), 9.85))
        with self.assertRaisesRegex(Refused, f'span {self.sid} .* is named audio/other-name.wav in grades.json, not audio/{self.sid}.wav'):
            self.p.span_audio(self.seg, {self.sid: {'treatment': 'fixed', 'audio': 'audio/other-name.wav', 'audio_from': 9.85}}, 'cam.mp4')


class Spans(unittest.TestCase):
    """the one lookup of a span's key, source and words that the cutter and the plan check share"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.words, self.timed = Path(self.tmp.name) / 'words', Path(self.tmp.name) / 'timed'
        self.words.mkdir()
        self.timed.mkdir()
        (self.words / 'take-one.words.json').write_text(json.dumps({'source': '/made/up/take-one.mp4', 'words': [
            {'text': 'alpha', 'start': 1.0, 'end': 1.4}, {'text': 'bravo', 'start': 1.5, 'end': 1.9}, {'text': 'charlie', 'start': 3.0, 'end': 3.4}]}))

    def tearDown(self):
        self.tmp.cleanup()

    def test_a_plan_source_wins_over_the_words_file(self):
        self.assertEqual(spans.source_for('take-one', {'segments': []}, self.words), '/made/up/take-one.mp4')  # the lookup only reads; cut.Plan.source checks the identity
        self.assertEqual(spans.source_for('take-one', {'sources': {'take-one': '/elsewhere.mov'}}, self.words), '/elsewhere.mov')
        with self.assertRaises(LookupError):
            spans.source_for('take-two', {'segments': []}, None)

    def test_a_word_timer_file_is_read_before_the_words_file(self):
        self.assertEqual([w['text'] for w in spans.clip_words('take-one', self.words, self.timed)], ['alpha', 'bravo', 'charlie'])
        (self.timed / 'take-one.json').write_text(json.dumps({'segments': [{'words': [{'word': ' delta', 'start': 1.02, 'end': 1.38}]}, {'words': []}]}))
        self.assertEqual(spans.clip_words('take-one', self.words, self.timed), [{'text': 'delta', 'start': 1.02, 'end': 1.38}])

    def test_span_words_are_the_words_inside_in_span_seconds(self):
        words = spans.clip_words('take-one', self.words)
        self.assertEqual(spans.span_words(words, {'from': 0.9, 'to': 1.9}), [{'text': 'alpha', 'start': 0.1, 'end': 0.5}, {'text': 'bravo', 'start': 0.6, 'end': 1.0}])
        self.assertEqual(spans.span_words([], {'from': 0, 'to': 1}), [])
        plan = {'segments': [{'kind': 'ask', 'clip': None}, {'kind': 'reply', 'clip': 'take-one', 'from': 1.0, 'to': 2.0}]}
        self.assertEqual([s['kind'] for s in spans.plan_spans(plan)], ['reply'])


class PlanSteps(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self.tmp.name)
        segs = [{'kind': 'reply', 'clip': 'a', 'from': 0, 'to': 2, 'text': 'x', 'label': 'old'}, {'kind': 'reply', 'clip': 'b', 'from': 1, 'to': 4, 'text': 'y'},
                {'kind': 'note', 'clip': None, 'from': None, 'to': None, 'text': 'Then: Old Name'}]
        (self.folder / 'p1.json').write_text(json.dumps({'slug': 'p1', 'id': 'X1', 'title': 'Old Name', 'segments': segs}))
        (self.folder / 'p2.json').write_text(json.dumps({'slug': 'p2', 'id': 'X2', 'title': 'Second', 'segments': []}))

    def tearDown(self):
        self.tmp.cleanup()

    def test_regroup_builds_lead_and_members_and_uses_every_clip_once(self):
        shape = {'groups': [{'lead': {'kind': 'ask', 'clip': None, 'text': 'A made-up lead?'}, 'members': [1, 0], 'member_kind': 'reply', 'labels': {'0': 'new'}}],
                 'tail': [2]}
        out = plans.regroup({'plans_folder': str(self.folder), 'shapes': {'p1': shape}, 'structure': 'made-up note'})
        p = json.loads((self.folder / 'p1.json').read_text())
        self.assertEqual([s['kind'] for s in p['segments']], ['ask', 'reply', 'reply', 'note'])
        self.assertEqual([s.get('label') for s in p['segments']], [None, None, 'new', None])
        self.assertEqual((p['structure'], out['plans'][0]['group_seconds']), ('made-up note', [5]))
        with self.assertRaisesRegex(Refused, 'used exactly once'):
            plans.regroup({'plans_folder': str(self.folder), 'shapes': {'p1': {'groups': [{'lead': {}, 'members': [1], 'member_kind': 'reply'}]}}})

    def test_retitle_renames_titles_and_the_cards_that_name_them(self):
        titles = {'titles': [{'id': 'X1', 'title': 'New Name', 'basis': 'given'}, {'id': 'X2', 'title': 'placeholder', 'basis': 'none'}], 'card_state': 'held'}
        out = plans.retitle({'plans_folder': str(self.folder), 'titles': titles, 'untitled': ['placeholder'], 'card_kind': 'note', 'card_prefixes': ['Then: '],
                             'copy_from_row': ['basis'], 'copy_from_doc': ['card_state']})
        p1, p2 = (json.loads((self.folder / f'{n}.json').read_text()) for n in ('p1', 'p2'))
        self.assertEqual((p1['title'], p1['segments'][2]['text'], p1['basis'], p1['card_state']), ('New Name', 'Then: New Name', 'given', 'held'))
        self.assertEqual((p2['title'], p2['withdrawn_title']), ('placeholder', 'Second'))
        self.assertEqual([r['title'] for r in out['plans']], ['New Name', 'placeholder'])

    def test_outline_numbers_the_segments(self):
        out = plans.outline({'plan_files': [str(self.folder / 'p1.json')]})['plans'][0]
        self.assertEqual((out['recorded_seconds'], [r['i'] for r in out['segments']]), (5, [0, 1, 2]))
        self.assertEqual((out['id'], out['title']), ('X1', 'Old Name'))

    def test_a_titles_table_marks_the_untitled_and_keeps_its_columns(self):
        titles = {'titles': [{'id': 'X1', 'title': 'New | Name', 'basis': 'given'}, {'id': 'X2', 'title': 'placeholder', 'basis': 'none'}]}
        out = plans.titles_table({'titles': titles, 'untitled': ['placeholder'], 'columns': ['basis']})
        self.assertEqual(out['table'].splitlines(), ['| ID | Title | basis |', '|---|---|---|', '| X1 | New / Name | given |', '| X2 | **placeholder** | none |'])

    def test_timelines_compare_field_by_field(self):
        a = [{'seg': 0, 'kind': 'k', 'text': 't', 'start': 0.0, 'dur': 1.0}]
        self.assertTrue(cut.compare_timelines(a, a)['same'])
        b = [{**a[0], 'dur': 1.5}]
        self.assertEqual(cut.compare_timelines(a, b)['differences'], [{'seg': 0, 'field': 'dur', 'before': 1.0, 'now': 1.5}])


class Notes(unittest.TestCase):
    def test_the_renderer_merges_segment_notes_by_its_rule(self):
        r = graphics.Renderer({**request(make_world_paths())['overlay_renderer']}, cut.rules_of({}, (640, 360)))
        specs = [{'notes': {'a': 1}, 'moves': {'m': 'x'}, 'purpose': 'p'}, {'notes': {'a': 1}, 'moves': {'m': 'y'}, 'purpose': 'p'}]
        self.assertEqual(r.merge_notes(specs, 'n'), {'notes': {'a': 1}, 'moves': {'m': 'y'}, 'purpose': 'p'})
        with self.assertRaisesRegex(Refused, 'one value per notes key'):
            r.merge_notes([{'notes': {'a': 1}}, {'notes': {'a': 2}}], 'n')


def make_world_paths():
    root = Path(tempfile.mkdtemp(prefix='assemble-paths-'))
    return {'root': root, 'plans': root / 'plans', 'voice': root / 'voice', 'words': root / 'words', 'media': root / 'media'}


class Shots(unittest.TestCase):
    """a held frame takes the shot match of the span of its clip that holds it, else that clip's nearest span"""

    def test_a_held_frame_outside_every_span_takes_its_clips_nearest(self):
        spans = {3: ('A', 10.0, 20.0), 7: ('A', 40.0, 50.0), 9: ('B', 0.0, 5.0)}
        self.assertEqual([cut.shot_of(spans, 'A', t) for t in (15.0, 38.0, 21.0)], [3, 7, 3])
        self.assertIsNone(cut.shot_of(spans, 'C', 1.0))

    def test_a_look_is_a_filter_chain_from_data(self):
        self.assertEqual(media.filter_chain([{'filter': 'lut3d', 'options': {'file': '/a b/c.cube'}}, {'filter': 'eq', 'options': {'gamma': 1.1}}]),
                         'lut3d=file=/a b/c.cube,eq=gamma=1.1')
        self.assertEqual(media.filter_chain([{'filter': 'lut3d', 'options': {'file': '/a:b.cube'}}]), "lut3d=file='/a:b.cube'")

    def test_a_look_with_a_conversion_sets_the_same_grade_on_held_and_recorded_pictures(self):
        filters = [{'filter': 'lut3d', 'options': {'file': 'camera.cube'}}]
        encoding = {'input': {'transfer': 's-log3', 'gamut': 's-gamut3.cine'},
                    'output': {'transfer': 'display', 'gamut': 'bt709'}}
        req = {'pieces': pieces(), 'looks': {'chains': {'decoded': {'filters': filters, 'encoding': encoding}, 'old': filters},
                  'by_clip': {'a': 'decoded', 'b': 'old'}}}
        with tempfile.TemporaryDirectory() as tmp:
            clip = Path(tmp) / 'cut.json'
            clip.write_text(json.dumps(plan('chain', ['opening'])))
            p = cut.Plan(req, clip)
            grade = 'lut3d=file=camera.cube'
            self.assertEqual(p.look('a'), grade)
            self.assertEqual(p.look_fields('b'), {'grade': grade})
            self.assertEqual(p.look_fields('c'), {})
            spans = {0: ('a', 1, 2)}
            self.assertEqual(cut.held(p, 0, 'a', 'a.mp4', 1, 30, spans)['grade_encoding'], encoding)
            lay = {'segs': [{'kind': 'take', 'clip': 'a', 'from': 1, 'to': 2}], 'piece': ['clip'],
                   'is_clip': [True], 'srcs': {'a': 'a.mp4'}, 'sound_only': set(),
                   'edge': [(0, 0, 0, 0)], 'frames': [30], 'over': {}}
            shots, _, _, _ = cut.pictures(p, lay, None, Path(tmp), cut.rules_of({}))
            self.assertEqual(shots[0]['grade'], grade)
            self.assertEqual(shots[0]['grade_encoding'], encoding)


class Encode(unittest.TestCase):
    def test_assembler_keeps_a_video_bitrate_from_the_encode_rules(self):
        req = {'rules': {'encode': {'target_bitrate': '45M', 'video_encoder': 'hevc_videotoolbox', 'bit_depth': 10}}}
        encoded = cut.encode_of(cut.rules_of(req, (3840, 2160)))
        self.assertEqual((encoded['target_bitrate'], encoded['video_encoder'], encoded['bit_depth']),
                         ('45M', 'hevc_videotoolbox', 10))
        self.assertNotIn('target_bitrate', cut.encode_of(cut.rules_of({}, (1920, 1080))))


class VoicedRegionFilters(unittest.TestCase):
    @staticmethod
    def pictures(source, over, work, tail_pause=0):
        class TestPlan:
            slug = 'comparison'
            look_fields = staticmethod(lambda _: {})
        plan = TestPlan()
        segment = {'kind': 'ask', 'text': 'Follow the movement', 'over': over}
        lay = {'segs': [segment], 'piece': ['voiced_line'], 'is_clip': [False], 'srcs': {'a': str(source)},
               'sound_only': set(), 'edge': {}, 'frames': {0: 120}, 'over': {0: cut.over_of(plan, 0, segment)}, 'pause': {}}
        if tail_pause:
            lay['segs'].append({'kind': 'ask', 'text': 'Keep watching', 'over': {'clip': 'a', 'from': 0}})
            lay['over'][1] = lay['segs'][1]['over']
            lay['piece'].append('voiced_line')
            lay['is_clip'].append(False)
            lay['frames'][1] = 30
            lay['pause'][1] = tail_pause
        rules = cut.rules_of({'rules': {'frame': {'fps': [30, 1]}}}, (96, 128))
        clips, _, _, _ = cut.pictures(plan, lay, None, work, rules)
        return cut.framing.with_fit(clips, rules)

    def test_voiced_comparison_masks_compose_at_clip_local_times_and_leave_swing_area_unchanged(self):
        static = {'x': 0.625, 'y': 0.0625, 'w': 0.25, 'h': 0.125, 'filter': 'negate'}
        tracked = {'x': 0.0625, 'y': 0.0625, 'w': 0.125, 'h': 0.125, 'filter': 'negate',
                   'path': [{'x': 0.0625, 'y': 0.0625, 'at': 0.0}, {'x': 0.375, 'y': 0.0625, 'at': 1.5}]}
        moved = {**tracked, 'x': 0.375, 'motion': {'toX': 0.0625, 'toY': 0.0625, 'start': 0.0, 'duration': 1.5}}
        del moved['path']
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            source = folder / 'source.mp4'
            subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
                            'color=c=0x303030:s=96x128:r=30:d=6,drawbox=x=20:y=50:w=56:h=6:color=white:t=fill',
                            '-c:v', 'libx264', str(source)], check=True)
            over = {'clip': 'a', 'from': 1, 'to': 3, 'region_filters': [static, tracked],
                    'then': [{'clip': 'a', 'from': 3.5, 'region_filters': [moved]}]}
            clips = self.pictures(source, over, folder)
            self.assertEqual([clip['in'] for clip in clips], [1, 3.5])
            self.assertEqual([clip['region_filters'] for clip in clips], [[static, tracked], [moved]])
            plain = [{k: v for k, v in clip.items() if k != 'region_filters'} for clip in clips]
            frames = {}
            for label, segments in (('original', plain), ('masked', clips)):
                output = folder / f'{label}.mp4'
                media.render({'encode': {'width': 96, 'height': 128, 'fps': '30/1', 'crf': 15, 'preset': 'ultrafast'},
                              'spine': {'segments': segments}}, output, folder / label)
                frames[label] = subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-i', str(output), '-pix_fmt', 'gray',
                                                '-f', 'rawvideo', '-'], check=True, capture_output=True).stdout
            self.assertEqual(len(frames['masked']), 120 * 96 * 128)
            self.assertEqual(len(frames['original']), len(frames['masked']))
            for f in range(120):
                local = (f % 60) / 30
                direction = min(local / 1.5, 1)
                x = round(6 + 30 * direction) if f < 60 else round(36 - 30 * direction)
                plain_frame, masked_frame = (frames[label][f * 96 * 128:(f + 1) * 96 * 128] for label in ('original', 'masked'))
                self.assertGreater(masked_frame[16 * 96 + x + 6] - plain_frame[16 * 96 + x + 6], 80, f)
                static_delta = masked_frame[16 * 96 + 72] - plain_frame[16 * 96 + 72]
                if f < 60:
                    self.assertGreater(static_delta, 80, (f, static_delta))
                else:
                    self.assertLess(abs(static_delta), 8, (f, static_delta))
                # Allow chroma resampling and compression drift at the rectangle edges.
                columns = [(x - 4, x + 12 + 4)]
                if f < 60:
                    columns.append((60 - 4, 60 + 24 + 4))
                outside = (abs(a - b) for j, (a, b) in enumerate(zip(masked_frame, plain_frame))
                           if not (4 <= j // 96 < 28 and any(lo <= j % 96 < hi for lo, hi in columns)))
                self.assertLess(max(outside), 8, f)

    def test_an_invalid_mask_refuses_and_a_breath_after_a_masked_span_keeps_its_masks(self):
        mask = {'x': 0.625, 'y': 0.0625, 'w': 0.25, 'h': 0.125, 'filter': 'negate'}
        over = {'clip': 'a', 'from': 1, 'region_filters': [mask]}
        with self.assertRaisesRegex(Refused, 'fully inside the normalized frame'):
            self.pictures('unused', {**over, 'region_filters': [{**mask, 'x': 0.9}]}, Path('.'))
        # the breath is more frames of the masked clip itself, so its masks hold over the breath too
        masked, after = self.pictures('unused', over, Path('.'), tail_pause=10)
        self.assertEqual((masked['id'], masked['frames'], masked['region_filters']), ('00', 130, [mask]))
        self.assertEqual((after['id'], after['frames']), ('01', 30))


class KeepMadeBy(unittest.TestCase):
    """The keep row is filled with the run, recipe and step that asked for the build."""
    ROW = {'argv': ['keep', {'fill': 'path'}, '--run', {'fill': 'run'}, '--recipe', {'fill': 'recipe'}, '--step', {'fill': 'step'}]}

    def setUp(self):
        import scratch
        self.scratch = scratch
        self.saved = {k: os.environ.pop(k, None) for k in ('WF_RUN', 'WF_RECIPE', 'WF_STEP')}
        self.addCleanup(lambda: [os.environ.__setitem__(k, v) for k, v in self.saved.items() if v is not None])

    def test_the_request_names_the_run_and_the_environment_stands_in(self):
        req = {'keep': self.ROW, 'made_by_run': {'run': 'r1', 'recipe': 'workflow:make-one-piece-edit', 'step': 'edit'}}
        self.scratch.require_keep(req)
        self.assertEqual(self.scratch.made_by_run(req), {'run': 'r1', 'recipe': 'workflow:make-one-piece-edit', 'step': 'edit'})
        os.environ.update(WF_RUN='r2', WF_RECIPE='workflow:x', WF_STEP='s')
        self.assertEqual(self.scratch.made_by_run({'keep': self.ROW}), {'run': 'r2', 'recipe': 'workflow:x', 'step': 's'})

    def test_a_keep_row_naming_a_run_nobody_gives_is_refused_before_the_build(self):
        with self.assertRaisesRegex(Refused, 'run'):
            self.scratch.require_keep({'keep': self.ROW})
        self.scratch.require_keep({'keep': {'argv': ['keep', {'fill': 'path'}]}})
class Whys(unittest.TestCase):
    def test_an_event_takes_its_own_why_else_the_first_given_and_none_is_left_bare(self):
        import graphics
        self.assertEqual(graphics.with_why({'id': 'a', 'why': 'own'}, 'device')['why'], 'own')
        self.assertEqual(graphics.with_why({'id': 'a'}, None, ' ', 'device', 'plan')['why'], 'device')
        self.assertNotIn('why', graphics.with_why({'id': 'a'}, None, ''))
        self.assertEqual(graphics.with_why('not an event', 'x'), 'not an event')

    def test_the_renderers_spec_has_no_whys_and_the_original_keeps_them(self):
        import graphics
        spec = {'id': 's', 'events': [{'id': 'a', 'why': 'because', 'at': 1}, 'text']}
        self.assertEqual(graphics.without_why(spec)['events'], [{'id': 'a', 'at': 1}, 'text'])
        self.assertEqual(spec['events'][0]['why'], 'because')


class KeptIdentity(unittest.TestCase):
    """A keep that exits 0 must name the identity Files read back, or the cut stops by the file's name."""
    ID = '1f:' + 'ab' * 32

    def keeper(self, say):
        return {'argv': [PY, '-c', 'import sys; sys.stdout.write(sys.argv[1])', say, {'fill': 'path'}]}

    def keep(self, say):
        import scratch
        with tempfile.TemporaryDirectory() as d:
            final = Path(d) / 'cut.mp4'
            final.write_bytes(b'x')
            return scratch.keep_videos({'keep': self.keeper(say)}, 'piece', d, final)

    def test_a_bare_identity_and_keep_firsts_json_line_are_read(self):
        self.assertEqual(self.keep(self.ID)[-1]['kept'], self.ID)
        self.assertEqual(self.keep('{"kept": true, "identity": "%s", "role": "deliverable"}' % self.ID)[-1]['kept'], self.ID)

    def test_exit_0_with_no_identity_or_kept_false_stops_the_cut_by_name(self):
        for say in ('', 'kept it', '{"kept": false, "error": "no"}', '{"kept": true}', '{"kept": true, "identity": "1f:short"}'):
            with self.assertRaisesRegex(Refused, r'piece: the keep of 1 video\(s\) exited 0 but named no identity .*cut\.mp4', msg=say):
                self.keep(say)


class TakeWords(unittest.TestCase):
    """A take's cached word times hold only for the take they were made from."""
    def test_a_take_made_again_under_its_name_is_timed_again_and_then_kept(self):
        with tempfile.TemporaryDirectory() as tmp:
            take, count = Path(tmp) / 'line.wav', Path(tmp) / 'timed.count'
            take.with_suffix('.words.json').write_text(json.dumps({'words': [{'text': 'Try', 'start': 0.74, 'end': 1.14}]}))
            os.utime(take.with_suffix('.words.json'), (1, 1))  # made long before the take below
            take.write_bytes(b'new take')
            timer = Path(tmp) / 'timer.py'
            timer.write_text('import json, sys\nfrom pathlib import Path\n'
                             f'c = Path({str(count)!r}); c.write_text(str(int(c.read_text()) + 1 if c.exists() else 1))\n'
                             'json.dump({"words": [{"text": "let", "start": 0.05, "end": 0.2}]}, open(sys.argv[2], "w"))\n')
            row = {'argv': [sys.executable, str(timer), {'fill': 'media'}, {'fill': 'out'}]}
            self.assertEqual(cut.take_words(take, row)[0]['text'], 'let', 'the old take\'s words are not used')
            self.assertEqual(cut.take_words(take, row)[0]['text'], 'let')
            self.assertEqual(count.read_text(), '1', 'timed once, then kept for this take')
            take.write_bytes(b'another take')
            cut.take_words(take, row)
            self.assertEqual(count.read_text(), '2', 'a new take under the same name is timed again')
            take.write_bytes(b'one more')
            with self.assertRaisesRegex(Refused, 'made from another take'):
                cut.take_words(take, None)


class World(unittest.TestCase):
    """the tool run for real on the made-up world"""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.world = make_world(cls.tmp.name)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def fresh(self, name, **kw):
        req = request(self.world, **kw)
        base = Path(self.tmp.name) / name
        req['folders'] = {'work': str(base / 'work'), 'seen': str(base / 'seen'), 'specs': str(base / 'specs'), 'holds_log': str(base / 'seen' / 'holds.json')}
        (base / 'work').mkdir(parents=True, exist_ok=True)
        return req

    def test_1_voice_lines_makes_each_missing_take_once(self):
        req = self.fresh('voice')
        code, out = run_tool('voice-lines', req)
        self.assertEqual(code, 0, out)
        self.assertEqual((out['result']['lines'], len(out['result']['made'])), (1, 1))
        take = Path(out['result']['made'][0]['take'])
        self.assertEqual(take.with_suffix('.txt').read_text(), 'What is the made-up question?')
        self.assertEqual(len(take.stem), 16)
        code, again = run_tool('voice-lines', req)
        self.assertEqual((again['result']['had'], again['result']['made']), (1, []))

    def test_1a_a_speaker_step_may_read_its_request_as_json_on_stdin(self):
        req = self.fresh('voice-stdin')
        req['voice'] = {'folder': str(Path(self.tmp.name) / 'voice-stdin' / 'voice'), 'say': [
            {'argv': [PY, '-c', 'import json,sys,pathlib; d=json.load(sys.stdin); pathlib.Path(d["to"]).write_text(d["words"] + "!")'],
             'stdin_json': {'words': {'fill': 'text'}, 'to': {'join': [{'fill': 'work'}, '/said.txt']}}},
            {'argv': [PY, str(FIX / 'fake_speaker.py'), {'join': [{'fill': 'work'}, '/said.txt']}, {'fill': 'out'}]}]}
        code, out = run_tool('voice-lines', req)
        self.assertEqual(code, 0, out)
        take = Path(out['result']['made'][0]['take'])
        words = json.loads(take.with_suffix('.words.json').read_text())['words']
        self.assertEqual(words[-1]['text'], 'question?!', 'the second step spoke what the first wrote from its JSON input')

    def test_1b_a_clip_named_by_path_is_refused_before_any_process_starts(self):
        req = self.fresh('by-path')
        plan = json.loads((self.world['plans'] / 'chain-fixture.json').read_text())
        plan['sources'] = {'take-one': str(self.world['media'] / 'take-one.mp4')}
        refused = Path(self.tmp.name) / 'by-path' / 'plans'
        refused.mkdir(parents=True, exist_ok=True)
        (refused / 'chain-fixture.json').write_text(json.dumps(plan))
        req['plans'] = {'folder': str(refused)}
        req['files_stream'] = {'argv': ['/made/up/never-run']}
        code, out = run_tool('timeline', req, 'chain-fixture')
        self.assertEqual(code, 1)
        self.assertIn('chain-fixture sources.take-one.identity must be a Files identity matching ^1f:[0-9a-f]{64}$', out['error'])

    def test_2_build_makes_the_cut_checks_it_and_moves_it(self):
        req = self.fresh('build')
        run_tool('voice-lines', req)
        code, timeline = run_tool('timeline', req, 'chain-fixture')
        self.assertEqual(code, 0, timeline)
        code, out = run_tool('build', req, 'chain-fixture')
        self.assertEqual(code, 0, out)
        made = out['result']
        type(self).built = made['cut']
        self.assertTrue(Path(made['cut']).is_file())
        self.assertAlmostEqual(made['seconds_made'], timeline['result']['seconds'], delta=0.1)
        self.assertEqual(json.loads(Path(made['timeline']).read_text()), timeline['result']['timeline'])
        self.assertEqual([r['kind'] for r in timeline['result']['timeline']], ['opening', 'ask', 'reply', 'reply', 'reply'])
        self.assertEqual([c['id'] for c in made['checks'] if c['passed']], ['first-check'])
        self.assertEqual([h['open_eyed'] for h in made['holds']], [True])
        spec = json.loads(Path(made['spec']).read_text())
        self.assertEqual(spec['id'], 'chain-fixture')
        self.assertIn('voice', spec)
        ids = [e.get('id') for e in spec['events']]
        self.assertIn('q01-t-lit-asker', ids)
        self.assertIn('s02-t-lit-part', ids)
        self.assertTrue(any(i and i.startswith('s04-t-lit-c') for i in ids), ids)
        leave = next(e for e in spec['events'] if e['type'] == 'leave')
        self.assertEqual(leave['targets'], ['s02-t-lit-part'])
        self.assertTrue(all(e.get('why') for e in spec['events']), 'every event says why it is on screen (R12): the device\'s reason rode onto it')
        # the written spec marks each event: every running caption chunk of the sound-only span follows the speech, whatever its
        # template carries; read text (the leave note, the pills) does not; the renderer is given the events without the mark
        self.assertTrue(all(isinstance(e['follows_speech'], bool) for e in spec['events']))
        chunks = [e for e in spec['events'] if re.search(r'-c\d+$', str(e.get('id', '')))]
        self.assertTrue(chunks and all(e['follows_speech'] for e in chunks), [(e.get('id'), e['follows_speech']) for e in chunks])
        self.assertFalse(leave['follows_speech'])
        self.assertEqual(spec['notes'], {'leave': 2, 'drop': 1})
        self.assertEqual(json.loads((Path(req['folders']['seen']) / 'holds.json').read_text())['chain-fixture'][0]['seg'], 1)
        self.edit_is_one_media_composition_edit(json.loads(Path(made['edit']).read_text()), timeline['result']['timeline'])

    def edit_is_one_media_composition_edit(self, edit, timeline):
        """the cut was rendered from one edit: a clip per segment at its frame count, the recorded spans graded by their look and the
        shot match, the held frames and the borrowed still matched like their shots, every sound a placement, one overlay layer"""
        clips = edit['spine']['segments']
        self.assertEqual(len(clips), len(timeline))
        fr = 1001 / 24000
        self.assertEqual([round(c['frames'] * fr, 4) for c in clips if 'still' not in c or 'ken_burns' in c],
                         [r['dur'] for r in timeline if r['kind'] != 'ask'])
        opening, ask, first, second, memo = clips
        self.assertTrue(all('shot_match' not in c for c in clips))
        self.assertTrue(all(c['reframe'] == {'fill_mode': 'blur', 'fill_blur': 40, 'fill_dim': 0.45} for c in clips), 'fitted over a blurred copy (cut-rules fit), never a colour chosen in code')
        # a graded clip is carried through its LUTs in 16-bit planar RGB (match-shots precise); a correction before a look, when
        # one is made, comes before the look, and the shot match's LUT last
        self.assertRegex(opening['grade'], r'^format=gbrp16le,(lut3d=file=[^,]*/grade/00\.before-look\.cube,)?lut3d=file=.*/grade/00\.cube$')
        self.assertRegex(first['grade'], r'^format=gbrp16le,(lut3d=file=[^,]*/grade/02\.before-look\.cube,)?eq=saturation=1\.1,lut3d=file=.*/grade/02\.cube$')
        self.assertEqual((ask['still']['at'] >= 0, ask['grade']), (True, first['grade']), 'the held frame is of the next span, in its look')
        self.assertEqual(memo['ken_burns'], {'zoom_from': 1, 'zoom_to': 1.04})
        self.assertTrue(first['muted'] and second['muted'])
        sounds = edit['audio_graph']['narration']
        self.assertEqual(len(sounds), 6, 'four spans, the voiced line and the overlay sound (the room beside the voiced line cannot '
                                         'cover it without being looped, so it has no bed: test_2e)')
        self.assertEqual(sounds[0]['level'], {'lufs': -16.0, 'gain_db': [-12.0, 14.0], 'tolerance_lu': 1.0})
        self.assertEqual(sounds[0]['audio_filters'], 'alimiter=limit=0.89:level=false')
        self.assertTrue(sounds[0]['name'], 'a span is named, so a refusal names it')
        voiced = [x for x in sounds if x.get('name', '').startswith('voiced line')]
        self.assertTrue(voiced, 'the voiced line is placed with a name')
        self.assertTrue(all(x['level'] == sounds[0]['level'] and x['audio_filters'] == sounds[0]['audio_filters'] for x in voiced),
                        'a voiced line is brought to the same level and limited like a span, not left at the voice take\'s own level')
        self.assertEqual(sounds[1]['start'], timeline[1]['start'])
        self.assertTrue(edit['video_overlays'][0]['source_path'].endswith('overlay.mov'))
        self.assertEqual((edit['master_loudnorm'], edit['master_true_peak_dbfs'], edit['master_loudnorm_linear']), (-16, -1.5, True))

    def test_2a_a_span_whose_voice_was_converted_is_marked_on_its_sound_placement(self):
        req = self.fresh('converted')
        plan = json.loads((self.world['plans'] / 'chain-fixture.json').read_text())
        plan['segments'][3]['cloned'] = True
        folder = Path(self.tmp.name) / 'converted' / 'plans'
        folder.mkdir(parents=True, exist_ok=True)
        (folder / 'chain-fixture.json').write_text(json.dumps(plan))
        req['plans'] = {'folder': str(folder)}
        run_tool('voice-lines', req)
        code, out = run_tool('lay-out', req, 'chain-fixture')
        self.assertEqual(code, 0, out)
        sounds = json.loads(Path(out['result']['edit']).read_text())['audio_graph']['narration']
        marked = [x for x in sounds if x.get('converted_voice')]
        self.assertEqual(len(marked), 1, 'only the span the plan says was cloned is marked; the others and the voiced line are not')
        self.assertTrue(all('converted_voice' not in x for x in sounds if x is not marked[0]))
        self.assertGreater(marked[0]['out'] - marked[0]['in'], 1.0)
        named = [x for x in sounds if x.get('recording')]
        self.assertGreaterEqual(len(named), 4, 'every recorded span names its recording, converted or not')
        self.assertTrue(all(x['recording']['identity'].startswith('1f:') for x in named))
        original = marked[0]['original']
        self.assertEqual(set(original), {'identity', 'in'}, 'the recording the span was cut from, named by its Files identity')
        self.assertRegex(original['identity'], r'^1f:[0-9a-f]{64}$')
        self.assertAlmostEqual(original['in'], marked[0]['in'], delta=3.0, msg='the original second is on the source clock (handles aside)')

    def test_2d_the_level_target_and_floor_are_read_from_the_persons_rows(self):
        req = self.fresh('level-rows')
        req['rows'] = {**req.get('rows', {}), 'loudness': {'integrated_lufs': -18.0, 'tolerance_lu': 0.5, 'silence_below_db': -50}}
        req['rules'] = {**req.get('rules', {}), 'audio': {'piece_lufs': {'row': 'loudness.integrated_lufs'}, 'tolerance_lu': {'row': 'loudness.tolerance_lu'},
                                                          'floor_db': {'row': 'loudness.silence_below_db'},
                                                          'room_bed': {'bridge_joins': False}}}
        run_tool('voice-lines', req)
        code, out = run_tool('lay-out', req, 'chain-fixture')
        self.assertEqual(code, 0, out)
        sounds = json.loads(Path(out['result']['edit']).read_text())['audio_graph']['narration']
        levelled = [x for x in sounds if 'level' in x]
        self.assertEqual(len(levelled), 5, 'four spans and the voiced line (its neighbour\'s 0.52 s of room cannot cover it, so it has no bed)')
        self.assertTrue(all({k: v for k, v in x['level'].items() if k != 'like'} == {'lufs': -18.0, 'gain_db': [-12.0, 14.0], 'tolerance_lu': 0.5, 'floor_db': -50.0} for x in levelled))

    def test_2e_a_voiced_line_gets_its_neighbours_room_only_as_long_as_the_room_lasts_never_looped(self):
        # the fixture's span beside the voiced line holds one 0.52 s pause between its words and the line lasts 2.63 s: its room
        # cannot cover the line without playing the pause again, so the line has no bed (Dec 9 2026: a 0.31 s room sample looped
        # under speech read as 'hh hh hh hh'). A bed that fits is room_fill's (test_room_fill).
        req = self.fresh('room-bed')
        run_tool('voice-lines', req)
        code, out = run_tool('lay-out', req, 'chain-fixture')
        self.assertEqual(code, 0, out)
        sounds = json.loads(Path(out['result']['edit']).read_text())['audio_graph']['narration']
        self.assertFalse([x for x in sounds if x.get('name', '').startswith('room under voiced line')], 'no bed shorter than the line, so none')
        self.assertFalse([x for x in sounds if 'aloop' in (x.get('audio_filters') or '')], 'nothing in the mix is looped')
        req = self.fresh('room-bed-off')
        req['rules'] = {**req.get('rules', {}), 'audio': {'room_bed': None}}
        run_tool('voice-lines', req)
        code, out = run_tool('lay-out', req, 'chain-fixture')
        self.assertEqual(code, 0, out)
        sounds = json.loads(Path(out['result']['edit']).read_text())['audio_graph']['narration']
        self.assertFalse([x for x in sounds if x.get('name', '').startswith('room under')])

    def test_2f_a_span_with_no_words_is_not_brought_to_the_speech_level(self):
        au = {'piece_lufs': -16.0, 'piece_gain_db': [-12.0, 14.0], 'tolerance_lu': 1.0, 'floor_db': -50}
        speech = cut.level_of(au)
        self.assertIn('tolerance_lu', speech)
        quiet = cut.wordless_level(speech, au)
        self.assertEqual(quiet, {'lufs': -16.0, 'gain_db': [-12.0, 14.0], 'wordless': True}, 'no tolerance, so no refusal for gain, and no floor cap')
        self.assertEqual(cut.wordless_level(speech, {**au, 'room_floor_db': -55})['room_floor_db'], -55)

    def test_2b_the_cut_is_kept_and_the_videos_beside_it_are_recorded_as_made_from(self):
        req = self.fresh('kept')
        run_tool('voice-lines', req)
        code, out = run_tool('build', req, 'chain-fixture')
        self.assertEqual(code, 0, out)
        kept = out['result']['kept']
        self.assertEqual([k['role'] for k in kept].count('deliverable'), 1)
        self.assertEqual(kept[-1]['path'], str(Path(req['folders']['work']).resolve() / 'chain-fixture' / 'chain-fixture.mp4'))
        self.assertEqual(len(kept), 1, 'only the cut is kept; the overlay beside it is recorded, not sent')
        self.assertTrue(kept[0]['kept'].startswith('1f:'))
        lines = (Path(req['scratch']) / 'kept.log').read_text().splitlines()
        self.assertEqual([line.split('\t')[1] for line in lines[-1:]], [kept[0]['path']])
        self.assertTrue(list(Path(req['folders']['work']).rglob('*.mov')), 'the overlay stays in the run scratch to drain')

    def test_2d_the_edit_records_each_clips_source_crop_output_scale_and_bitrate(self):
        req = self.fresh('geometry')
        run_tool('voice-lines', req)
        code, out = run_tool('lay-out', req, 'chain-fixture')
        self.assertEqual(code, 0, out)
        made = out['result']
        geometry = json.loads(Path(made['geometry']).read_text())
        edit = json.loads(Path(made['edit']).read_text())
        W, H = geometry['frame']['width'], geometry['frame']['height']
        self.assertEqual([c['id'] for c in geometry['clips']], [s['id'] for s in edit['spine']['segments'] if s.get('source')])
        row = geometry['clips'][0]
        sw, sh = row['source_width'], row['source_height']
        self.assertEqual(row['crop'], {'x': 0.0, 'y': 0.0, 'w': float(sw), 'h': float(sh)}, 'nothing is cropped')
        self.assertAlmostEqual(row['scale'], min(W / sw, H / sh), places=3, msg='the cutter fits a picture inside the frame')
        self.assertAlmostEqual(row['output']['w'], sw * row['scale'], delta=0.01)
        self.assertGreater(row['source_mbps'], 0)
        self.assertEqual(row['effective_scale'], round(row['scale'] * row['zoom'], 4))
        stand_in = [c for c, s in zip(geometry['clips'], [s for s in edit['spine']['segments'] if s.get('source')]) if s.get('ken_burns')]
        self.assertTrue(all(c['zoom'] > 1 for c in stand_in))

    def test_2d2_the_cuts_overlay_is_drawn_with_the_clip_geometry_so_captions_are_placed_by_each_shots_framing(self):
        # Jibran, Dec 11 2026: captions centred by measure, and in the bars of a shot fitted with bars; the renderer places each
        # caption box by the geometry it is handed, the same geometry.json the cutter writes beside the edit
        req = self.fresh('drawn-with-geometry')
        run_tool('voice-lines', req)
        code, out = run_tool('build', req, 'chain-fixture')
        self.assertEqual(code, 0, out)
        work = Path(req['folders']['work']) / 'chain-fixture'
        geometry = json.loads((work / 'geometry.json').read_text())
        drawn = [json.loads(p.read_text()) for p in work.rglob('specs/*.json')]
        cut = [s for s in drawn if 'geometry' in s]
        self.assertEqual(len(cut), 1, f'one overlay of the cut is drawn, with the geometry: {[s.get("id") for s in drawn]}')
        self.assertEqual((cut[0]['geometry'], cut[0]['geometry_at_s']), (geometry, 0))

    def test_2e_an_event_with_no_why_stops_the_cut_by_name_and_the_renderer_is_never_given_whys(self):
        req = self.fresh('why')
        run_tool('voice-lines', req)
        code, out = run_tool('lay-out', req, 'chain-fixture')
        self.assertEqual(code, 0, out)
        spec = json.loads(Path(out['result']['spec']).read_text())
        self.assertTrue(all(e.get('why') for e in spec['events']), 'every event says why it is on screen')
        leave = next(e for e in spec['events'] if e['type'] == 'leave')
        self.assertEqual(leave['why'], next(e['why'] for e in spec['events'] if e.get('id') == leave['targets'][0]), 'a leave is there for its target')
        self.assertTrue(any(e['why'] == 'a made-up caption: the words of a span as they are said' for e in spec['events']))
        req = self.fresh('why-missing')
        run_tool('voice-lines', req)
        del req['devices']['caption']['why']
        code, out = run_tool('lay-out', req, 'chain-fixture')
        self.assertEqual(code, 1)
        self.assertIn("why: device caption's caption event says no why", out['error'], 'refused from the plan, before any picture')
        self.assertIn('give the device', out['error'])

    def test_2c_a_write_outside_the_run_scratch_or_a_refused_keep_stops_the_cut(self):
        req = self.fresh('outside')
        elsewhere = tempfile.TemporaryDirectory()
        self.addCleanup(elsewhere.cleanup)
        req['folders']['seen'] = str(Path(elsewhere.name) / 'seen')
        code, out = run_tool('build', req, 'chain-fixture')
        self.assertEqual(code, 1)
        self.assertIn('folders.seen', out['error'])
        self.assertIn('outside the run scratch', out['error'])
        self.assertFalse((Path(elsewhere.name) / 'seen').exists())
        req = self.fresh('nokeep')
        del req['keep']
        code, out = run_tool('build', req, 'chain-fixture')
        self.assertEqual((code, 'keep.argv' in out['error']), (1, True))
        req = self.fresh('refuse')
        req['keep']['argv'][2] = str(Path(req['scratch']) / 'kept-refuse')
        run_tool('voice-lines', req)
        code, out = run_tool('build', req, 'chain-fixture')
        self.assertEqual(code, 1)
        self.assertIn('the store refused', out['error'])
        self.assertFalse((Path(req['folders']['seen']) / 'chain-fixture.mp4').exists())

    def test_2f_a_recorded_span_with_an_over_keeps_its_own_sound_and_shows_the_over_for_exactly_its_seconds(self):
        def build(name, over):
            req = self.fresh(name)
            plan = json.loads((self.world['plans'] / 'chain-fixture.json').read_text())
            if over:
                plan['segments'][0]['over'] = over
                plan['segments'][0]['talk_alone_because'] = 'a made-up reason the plan keeps'
            folder = Path(self.tmp.name) / name / 'plans'
            folder.mkdir(parents=True, exist_ok=True)
            (folder / 'chain-fixture.json').write_text(json.dumps(plan))
            req['plans'] = {'folder': str(folder)}
            run_tool('voice-lines', req)
            code, out = run_tool('build', req, 'chain-fixture')
            self.assertEqual(code, 0, out)
            made = out['result']
            return made, json.loads(Path(made['edit']).read_text()), json.loads(Path(made['timeline']).read_text())

        # the over is another moment of the span's own recording: an over of take-two would leave 13 frames of take-one between it and
        # the next segment's take-two picture, an insert too short to read that the cutter refuses (rules.seen.insert)
        over = {'clip': 'take-one', 'from': 5.0, 'to': 6.0, 'at': 1.5, 'own_sound': 'keep'}
        plain, plain_edit, plain_tl = build('no-over', None)
        made, edit, timeline = build('over', over)
        fr = 1001 / 24000
        parts = [c for c in edit['spine']['segments'] if c['id'].startswith('00')]
        self.assertEqual([c['id'] for c in parts], ['00', '00b', '00c'])
        shown = parts[1]
        self.assertEqual((shown['in'], shown['muted']), (5.0, True))
        self.assertEqual(shown['source'], parts[0]['source'], 'the over clip')
        self.assertAlmostEqual(shown['frames'] * fr, 1.0, delta=fr, msg='the over is up for exactly its from-to')
        self.assertEqual(sum(c['frames'] for c in parts), next(c for c in plain_edit['spine']['segments'] if c['id'] == '00')['frames'],
                         'the span keeps its length')
        a, b = timeline[0]['over_at']
        self.assertAlmostEqual(b - a, shown['frames'] * fr, delta=0.001)
        self.assertAlmostEqual(a, parts[0]['frames'] * fr, delta=0.001, msg='the over starts where the span reaches its at')
        # its own sound: the same placement, sample for sample, with the over's seconds marked as no mouth on screen
        mine = next(x for x in edit['audio_graph']['narration'] if x.get('name') == 'take-one_1.00_2.90')
        before = next(x for x in plain_edit['audio_graph']['narration'] if x.get('name') == 'take-one_1.00_2.90')
        self.assertEqual(mine.pop('no_mouth_on_screen'), [[a, b]])
        self.assertEqual({k: v for k, v in mine.items() if k != 'artifact'}, {k: v for k, v in before.items() if k != 'artifact'})

        def pcm(cut, seconds):
            r = subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-i', cut, '-t', str(seconds), '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-'],
                               capture_output=True, check=True)
            return r.stdout
        seconds = timeline[0]['dur'] - 0.1
        self.assertEqual(pcm(made['cut'], seconds), pcm(plain['cut'], seconds), "the span's sound is unchanged by its over")
        self.assertEqual(timeline[0]['over'], 'take-one')
        said = json.loads(Path(made['words']).read_text())['words']
        self.assertTrue(said and all(a['start'] <= b['start'] for a, b in zip(said, said[1:])), 'the cut word times, in cut seconds, for the checks')
        bad = {**over, 'own_sound': 'replace'}
        with self.assertRaises(AssertionError):
            build('over-bad', bad)


    def test_2e_a_plan_whose_last_item_is_a_card_renders_it_as_its_own_segment(self):
        req = self.fresh('card')
        plan = json.loads((self.world['plans'] / 'chain-fixture.json').read_text())
        plan['segments'].append({'kind': 'end', 'text': None})
        folder = Path(self.tmp.name) / 'card' / 'plans'
        folder.mkdir(parents=True, exist_ok=True)
        (folder / 'chain-fixture.json').write_text(json.dumps(plan))
        req['plans'] = {'folder': str(folder)}
        # the words and seconds from the end card row, the colours from the look row: one home each
        req['rows'] = {'end_card': {'words': 'Book a made-up call', 'seconds': 2.0}, 'look': {'paper': '#efe6d2', 'ink': '#222222'}}
        req['pieces']['default']['end'] = {'piece': 'card', 'card': {
            'text': {'row': 'end_card.words'}, 'seconds': {'row': 'end_card.seconds'}, 'colour': {'row': 'look.paper'},
            'text_colour': {'row': 'look.ink'}, 'size': 40, 'wrap_chars': 24, 'line_step': 1.3, 'border_px': 0}}
        run_tool('voice-lines', req)
        code, out = run_tool('build', req, 'chain-fixture')
        self.assertEqual(code, 0, out)
        made = out['result']
        timeline = json.loads(Path(made['timeline']).read_text())
        self.assertEqual(timeline[-1]['kind'], 'end')
        self.assertAlmostEqual(timeline[-1]['dur'], 2.0, delta=0.05)
        last = json.loads(Path(made['edit']).read_text())['spine']['segments'][-1]
        self.assertEqual((last['kind'], last['bg'], [x['text'] for x in last['lines']]), ('card', '#efe6d2', ['Book a made-up call']))
        self.assertEqual(last['lines'][0]['color'], '#222222')
        self.assertAlmostEqual(last['duration'], timeline[-1]['dur'], delta=0.001, msg='the card is its own segment, its own seconds')
        self.assertAlmostEqual(made['seconds_made'], timeline[-1]['start'] + timeline[-1]['dur'], delta=0.1, msg='the render holds the card')
        req['rows']['end_card'].pop('words')
        code, out = run_tool('timeline', req, 'chain-fixture')
        self.assertEqual(code, 1)
        self.assertIn('end_card.words', out['error'], 'a card whose words row is missing is refused by name')

    def test_2g_a_plan_fault_fails_in_seconds_before_any_picture_work(self):
        req = self.fresh('why-fast')
        plan = json.loads((self.world['plans'] / 'chain-fixture.json').read_text())
        plan['segments'][0]['graphics'] = [{'type': 'pill', 'id': 'p1', 'text': 'a made-up pill', 'times': 'source', 'at': 1.2, 'out': 2.0,
                                            'pos': [20, 20]}]
        folder = Path(self.tmp.name) / 'why-fast' / 'plans'
        folder.mkdir(parents=True, exist_ok=True)
        (folder / 'chain-fixture.json').write_text(json.dumps(plan))
        req['plans'] = {'folder': str(folder)}
        run_tool('voice-lines', req)
        started = time.monotonic()
        code, out = run_tool('build', req, 'chain-fixture')
        took_s = time.monotonic() - started
        self.assertEqual(code, 1, out)
        self.assertIn("why: segment 0 graphic p1 (pill: 'a made-up pill') says no why", out['error'])
        self.assertLess(took_s, 30, 'a plan fault is found from the plan, in seconds')
        took = Path(req['folders']['work']) / 'chain-fixture' / 'took.json'
        self.assertFalse(took.exists() and 'pictures' in took.read_text(), 'no picture was read before the plan check refused it')
        self.assertFalse((Path(req['folders']['work']) / 'chain-fixture' / 'stills').exists())
        self.assertEqual([c['reads'] for c in plan_checks.CHECKS], ['plan', 'plan'], 'every check says what it reads')

    def test_3a_a_preview_build_is_checked_with_its_stage_keeps_nothing_and_the_final_is_the_plan_built_again(self):
        """preview: true is what the person looks at (540 rows at most, at most 2 Mbps): checked with stage preview, never kept or moved.
        The same plan built without it is the final: stage final, kept and moved once."""
        row = {'id': 'stage-check', 'argv': [PY, '-c', 'import sys; print("stage=" + sys.argv[1])', {'fill': 'stage'}]}
        req = self.fresh('preview', checks=[row])
        run_tool('voice-lines', req)
        code, out = run_tool('build', {**req, 'preview': True}, 'chain-fixture')
        self.assertEqual(code, 0, out)
        shown = out['result']
        self.assertEqual(shown['stage'], 'preview')
        self.assertEqual([c['output_tail'] for c in shown['checks']], ['stage=preview'])
        self.assertTrue(Path(shown['preview']).is_file())
        self.assertTrue(shown['preview'].endswith('.preview.mp4'))
        self.assertLessEqual(shown['preview_measured']['height'], 540)
        self.assertLessEqual(shown['preview_measured']['mbps'], 2)
        self.assertNotIn('cut', shown)
        self.assertNotIn('kept', shown)
        self.assertFalse((Path(req['folders']['seen']) / 'chain-fixture.mp4').exists())
        code, out = run_tool('build', req, 'chain-fixture')
        self.assertEqual(code, 0, out)
        self.assertEqual([c['output_tail'] for c in out['result']['checks']], ['stage=final'])
        self.assertTrue((Path(req['folders']['seen']) / 'chain-fixture.mp4').is_file())
        self.assertIn('kept', out['result'])

    def test_3b_preview_must_be_true_or_false(self):
        req = self.fresh('preview-word')
        code, out = run_tool('build', {**req, 'preview': 'yes'}, 'chain-fixture')
        self.assertEqual(code, 1)
        self.assertIn('preview must be true or false', out['error'])

    def test_3_a_failed_check_keeps_the_cut_out_of_the_seen_folder(self):
        failing = [{'id': 'strict-check', 'argv': [PY, str(FIX / 'fake_checker.py'), '1', 'FAIL made-up fault', {'fill': 'cut'}], 'fail_line_contains': 'FAIL'}]
        req = self.fresh('gate', checks=failing)
        run_tool('voice-lines', req)
        code, out = run_tool('build', req, 'chain-fixture')
        self.assertEqual(code, 1)
        self.assertIn('strict-check did not pass', out['error'])
        self.assertIn('FAIL made-up fault', out['error'])
        self.assertFalse((Path(req['folders']['seen']) / 'chain-fixture.mp4').exists())
        self.assertTrue((Path(req['folders']['work']) / 'chain-fixture' / 'chain-fixture.mp4').is_file())

    def test_4_slides_become_pictures_and_a_pdf(self):
        req = self.fresh('slides')
        code, out = run_tool('build', req, 'deck-fixture')
        self.assertEqual(code, 0, out)
        made = out['result']
        self.assertEqual(len(made['slides']), 3)
        self.assertTrue(Path(made['pdf']).is_file())
        spec = json.loads((Path(req['folders']['work']) / 'deck-fixture' / 'gfx' / 'specs' / 'slide02-t-1.json').read_text())
        self.assertEqual((spec['frame'], spec['events'][0]['fit_with']), ([400, 500], ['First made-up page.', 'Second made-up page.']))

    def test_4b_a_cover_whose_plan_field_does_not_match_is_not_drawn(self):
        req = request(self.world)
        rules = cut.rules_of({}, (400, 500))
        g = graphics.Graphics(req['devices'], graphics.Renderer(req['overlay_renderer'], rules), graphics.faces.FaceReader(req['face_reader']), rules)
        deck = json.loads((self.world['plans'] / 'deck-fixture.json').read_text())
        rows = pieces_of(deck, req['pieces'])
        drawn = [spec['events'][0] for _, spec in g.slide_specs(deck, rows, ('4:5 400x500', 400, 500))]
        self.assertEqual([(e['text'], e['cover']) for e in drawn], [('A made-up deck', True), ('First made-up page.', False), ('Second made-up page.', False)])
        self.assertEqual([e['rot'] for e in drawn], [req['devices']['slide']['rotations'][i % len(req['devices']['slide']['rotations'])] for i in range(3)])
        drawn = [spec['events'][0] for _, spec in g.slide_specs({**deck, 'basis': 'taken, withdrawn'}, rows, ('4:5 400x500', 400, 500))]
        self.assertEqual([(e['text'], e['cover']) for e in drawn], [('First made-up page.', False), ('Second made-up page.', False)])

    def test_5_run_checks_each_plan_first_and_reports_formats_with_no_row(self):
        req = self.fresh('run')
        req['plan_checks'] = [{'id': 'plan-look', 'argv': [PY, str(FIX / 'fake_checker.py'), '2', 'unsure', {'fill': 'plan_file'}], 'advisory_exit_codes': [2]}]
        code, out = run_tool('run', req, 'deck-fixture', 'other-fixture')
        self.assertEqual(code, 1, out)
        self.assertFalse(out['result']['all_made'])
        status = {p['slug']: p['status'] for p in out['result']['plans']}
        self.assertEqual(status, {'deck-fixture': 'slides', 'other-fixture': 'format not renderable'})
        code, out = run_tool('run', {**req, 'advisory_stops': True}, 'deck-fixture')
        self.assertEqual(out['result']['plans'][0]['status'], 'plan check stopped it')
        req['plan_checks'][0]['advisory_exit_codes'] = []
        code, out = run_tool('run', req, 'deck-fixture')
        self.assertEqual(out['result']['plans'][0]['status'], 'plan check stopped it')

    def test_6_plan_graphics_move_to_the_segment_and_away_from_the_face(self):
        rules = cut.rules_of({}, (640, 360))
        req = request(self.world)
        r = graphics.Renderer(req['overlay_renderer'], rules)
        g = graphics.Graphics(req['devices'], r, graphics.faces.FaceReader(req['face_reader']), rules)
        seg = {'clip': 'take-one', 'from': 2.0, 'to': 8.0, 'graphics': [
            {'type': 'sheet', 'id': 'sheet', 'times': 'source', 'pos': [20, 30], 'w': 200, 'h': 80, 'at': 3.0, 'out': 5.0, 'enter': 'left', 'why': 'made-up'}]}
        with tempfile.TemporaryDirectory() as tmp:
            (e,), end = g.plan_graphics(seg, 1.9, str(self.world['media'] / 'take-one.mp4'), media.fitted('', rules), False, Path(tmp), '00')
        self.assertEqual((e['at'], e['out'], e['enter']), (1.1, 3.1, 'right'))
        self.assertEqual(e['pos'], [419, 30])   # mirrored over the columns the stand-in drew: 20 .. 221
        self.assertEqual(e['why'], 'made-up', 'the plan graphic carries its own reason onto the event (R12)')
        self.assertAlmostEqual(end, 3.1 + 1.0)

    def test_5b_a_join_with_too_little_breath_gets_a_silent_hold_of_the_span_before(self):
        req = self.fresh('breath')
        run_tool('voice-lines', req)
        # the fixture's recordings are one constant tone with no room tone to read quiet against: the word timer's own edges (null)
        req['rules'] = {**req.get('rules', {}), 'edges': {**req.get('rules', {}).get('edges', {}), 'sound_floor_db': None}}
        code, plain = run_tool('timeline', req, 'chain-fixture')
        self.assertEqual(code, 0, plain)
        req['rules'] = {**req.get('rules', {}), 'edges': {**req.get('rules', {}).get('edges', {}), 'breath_s': 1.5}}
        code, breathed = run_tool('timeline', req, 'chain-fixture')
        self.assertEqual(code, 0, breathed)
        a, b = plain['result']['timeline'], breathed['result']['timeline']
        self.assertEqual([x['dur'] for x in a], [x['dur'] for x in b], 'a pause sits between segments, never inside one')
        moved = [round(y['start'] - x['start'], 3) for x, y in zip(a, b)]
        self.assertEqual(moved[0], 0.0, 'nothing before the first span')
        self.assertGreater(moved[1], 0.5, 'a recorded span then a voiced line: held for breath')
        self.assertGreater(moved[2], moved[1] + 0.5, 'a voiced line whose room is short of the breath is held for breath too')
        self.assertGreater(moved[3], moved[2] + 0.5, 'the join of two recorded spans of take-two is held for breath')
        self.assertGreaterEqual(moved[4], moved[3], 'later segments move with it')
        self.assertGreater(breathed['result']['seconds'], plain['result']['seconds'] + 0.5)

    def test_5b2_a_build_holds_the_last_seen_frame_in_every_pause_after_any_kind_of_segment(self):
        # Dec 2 2026: a pause after a voiced line (which has no 'clip' of its own) ended the build with KeyError 'clip'
        req = self.fresh('breath-build')
        run_tool('voice-lines', req)
        req['rules'] = {**req.get('rules', {}), 'edges': {**req.get('rules', {}).get('edges', {}), 'breath_s': 1.5}}
        code, timeline = run_tool('timeline', req, 'chain-fixture')
        self.assertEqual(code, 0, timeline)
        kinds = [r['kind'] for r in timeline['result']['timeline']]
        self.assertIn('ask', kinds, 'the fixture has a voiced line with a pause after it')
        code, out = run_tool('build', req, 'chain-fixture')
        self.assertEqual(code, 0, out)
        self.assertAlmostEqual(out['result']['seconds_made'], timeline['result']['seconds'], delta=0.1)

    def test_5c_a_join_estimated_at_the_breath_floor_still_gets_a_frame_of_margin_rounded_up(self):
        rules = cut.rules_of({'rules': {'edges': {'breath_s': 0.3}}}, (640, 360))
        fr = cut.media.frame_s(rules)

        class Plan:
            def clip_words(self, clip):
                return {'a': [{'start': 1.0, 'end': 1.85}], 'b': [{'start': 3.15, 'end': 3.5}]}[clip]
        segs = [{'clip': 'a', 'from': 1.0, 'to': 2.0}, {'clip': 'b', 'from': 3.0, 'to': 4.0}]
        # room after a's last word 0.15 and before b's first word 0.15: exactly the floor by source times
        at_floor = cut.breath_pauses(Plan(), segs, ['clip', 'clip'], {0: (0, 0, 0, 0), 1: (0, 0, 0, 0)}, rules)
        self.assertEqual(at_floor, {1: 1}, 'a cut can land a frame short of its estimate, so the floor itself gets one frame')
        # 0.01 s under the floor: the shortfall plus one frame, rounded up
        short = cut.breath_pauses(Plan(), segs, ['clip', 'clip'], {0: (0, 0, 0, -0.01), 1: (0, 0, 0, 0)}, rules)
        self.assertEqual(short, {1: math.ceil((0.01 + fr) / fr)})
        # a frame and more above the floor: no pause
        roomy = cut.breath_pauses(Plan(), segs, ['clip', 'clip'], {0: (0, 0, 0, 0.05), 1: (0, 0, 0, 0)}, rules)
        self.assertEqual(roomy, {})

    def test_5d_the_breath_is_read_from_the_persons_row_and_floors_the_room_after_a_voiced_line(self):
        rules = cut.rules_of({'rules': {'edges': {'breath_s': {'row': 'piece_checks.breath-between-cuts.min_value'}}},
                              'rows': {'piece_checks': {'breath-between-cuts': {'min_value': '0.3'}}}}, (640, 360))
        self.assertEqual(rules['edges']['breath_s'], 0.3)
        with self.assertRaises(cut.Refused) as no_row:
            cut.rules_of({'rules': {'edges': {'breath_s': {'row': 'piece_checks.nope'}}}, 'rows': {}}, (640, 360))
        self.assertIn('piece_checks.nope', str(no_row.exception))
        fr = cut.media.frame_s(rules)
        rules['voiced_line']['room_after_s'] = 0.15

        class Plan:
            def clip_words(self, clip):
                return [{'start': 3.0, 'end': 3.5}]
        segs = [{'text': 'a line'}, {'clip': 'b', 'from': 3.0, 'to': 4.0}]
        got = cut.breath_pauses(Plan(), segs, ['voiced_line', 'clip'], {1: (0, 0, 0, 0)}, rules)
        self.assertEqual(got, {1: math.ceil(round((0.3 + fr - 0.15) / fr, 6))}, 'a line\'s 0.15 s room under a 0.3 s breath')
        rules['voiced_line']['room_after_s'] = 0.5
        self.assertEqual(cut.breath_pauses(Plan(), segs, ['voiced_line', 'clip'], {1: (0, 0, 0, 0)}, rules), {})

    def test_6a_stand_in_stills_are_searched_only_when_a_sound_only_span_needs_one(self):
        rules = cut.rules_of({}, (640, 360))
        searched = []
        real = cut.faces.best_frame

        def fake(reader, src, t, work, tag, rules, match=True):
            searched.append(tag)
            return t, 0.5, 0.5, True, None

        class Plan:
            slug, req = 'x', {'devices': {'stand_in': {'push': 0.04}}}

            def look_fields(self, clip):
                return {}
        span = {'kind': 'take', 'clip': 'a', 'from': 1.0, 'to': 2.0, 'text': 'x'}
        lay = {'segs': [span], 'piece': ['clip'], 'is_clip': [True], 'srcs': {'a': 'a.mp4', 'm': 'm.wav'}, 'sound_only': set(),
               'edge': [(0, 0, 0, 0)], 'frames': [30], 'over': {}}
        cut.faces.best_frame = fake
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cut.pictures(Plan(), lay, None, Path(tmp), rules)
                self.assertEqual([t for t in searched if t.startswith('pool')], [], 'no sound-only span: no stand-in search')
                memo = {**span, 'clip': 'm'}
                cut.pictures(Plan(), {**lay, 'segs': [span, memo], 'piece': ['clip', 'clip'], 'is_clip': [True, True], 'sound_only': {'m'},
                                      'edge': [(0, 0, 0, 0)] * 2, 'frames': [30, 30]}, None, Path(tmp), rules)
        finally:
            cut.faces.best_frame = real
        self.assertEqual(sorted(t for t in searched if t.startswith('pool')), ['pool00a', 'pool00b'])

    def test_6a2_a_held_frame_is_searched_once_ever_and_the_searches_run_at_once(self):
        import threading
        import test_kept_facts
        rules = cut.rules_of({}, (640, 360))
        searched, running, most = [], [0], [0]
        lock = threading.Lock()
        real = cut.faces.best_frame

        def fake(reader, src, t, work, tag, rules, match=True):
            with lock:
                searched.append(tag)
                running[0] += 1
                most[0] = max(most[0], running[0])
            time.sleep(0.2)
            with lock:
                running[0] -= 1
            return t + 0.1, 0.5, 0.1, True, 1.5
        with tempfile.TemporaryDirectory() as tmp:
            script = os.path.join(tmp, 'store.py')
            Path(script).write_text(test_kept_facts.STORE)
            facts = {'sql': [sys.executable, '-I', script, os.path.join(tmp, 'rows.json')], 'database': 'x', 'table': 'recording_facts'}

            class Plan:
                slug, req = 'x', {'facts': facts, 'devices': {'stand_in': {'push': 0.04}}}

                def look(self, clip):
                    return ''

                def source(self, clip):
                    return {'a': '1f:aa', 'b': '1f:bb'}[clip]
            srcs = {'a': 'http://127.0.0.1:1/1f:aa', 'b': 'http://127.0.0.1:1/1f:bb'}
            jobs = {'q00': ('a', 2.0, True), 'q02': ('b', 5.0, True), 'q04': ('a', 9.0, True), 'pool00a': ('a', 2.0, False)}
            reader = type('R', (), {'argv': ['reader']})()
            cut.faces.best_frame = fake
            try:
                first = cut.open_frames(Plan(), reader, srcs, Path(tmp), rules, jobs)
                self.assertEqual(sorted(searched), sorted(jobs), 'every search not kept runs')
                self.assertGreater(most[0], 1, 'the searches run at once')
                self.assertEqual(first['q02'], (5.1, 0.5, 0.1, True, 1.5))
                searched.clear()
                again = cut.open_frames(Plan(), reader, srcs, Path(tmp), rules, {**jobs, 'q06': ('b', 7.0, True)})
                self.assertEqual(searched, ['q06'], 'a kept frame is read, not searched; only the new one is')
                self.assertEqual({k: again[k] for k in jobs}, first)
                searched.clear()
                other = {**rules, 'hold': {**rules['hold'], 'eyes_open': rules['hold']['eyes_open'] + 0.01}}
                cut.open_frames(Plan(), reader, srcs, Path(tmp), other, {'q00': jobs['q00']})
                self.assertEqual(searched, ['q00'], 'other hold rules are another fingerprint: searched again')
            finally:
                cut.faces.best_frame = real

    def test_6b_a_segment_with_no_graphics_needs_no_plan_graphics_device(self):
        rules = cut.rules_of({}, (640, 360))
        req = request(self.world)
        devices = {k: v for k, v in req['devices'].items() if k != 'plan_graphics'}
        g = graphics.Graphics(devices, graphics.Renderer(req['overlay_renderer'], rules), graphics.faces.FaceReader(req['face_reader']), rules)
        self.assertEqual(g.plan_graphics({'clip': 'take-one', 'from': 2.0, 'to': 8.0}, 1.9, 'unread', '', False, Path('.'), '00'), ([], 0.0))

    def test_6c1_a_caption_shows_with_its_first_word_even_in_the_sound_lead_in(self):
        rules = cut.rules_of({}, (640, 360))
        req = request(self.world)
        devices = json.loads(json.dumps(req['devices']))
        devices['voiced_line']['styles']['timed'] = {'top_gap': 12, 'block': {'sizes': [20]}, 'tail_s': 0.3,
                                                     'events': [{'type': 'words', 'id': 'q', 'text': {'fill': 'text'}, 'at': 0.1,
                                                                 'times': {'fill': 'times'}, 'out': {'fill': 'out'}}]}
        g = graphics.Graphics(devices, graphics.Renderer(req['overlay_renderer'], rules), graphics.faces.FaceReader(req['face_reader']), rules)
        lead_in = [{'text': 'and', 'start': -0.2, 'end': 0.05}, {'text': 'then', 'start': 0.3, 'end': 0.6}]
        ev, _ = g.spoken_captions('timed', lead_in, 2.0)
        self.assertEqual((ev[0]['at'], ev[0]['times'][0]), (-0.2, -0.2), 'it shows with "and", heard before the picture starts')
        ev, _ = g.spoken_captions('timed', [dict(w, start=w['start'] + 0.5, end=w['end'] + 0.5) for w in lead_in], 2.0)
        self.assertEqual(ev[0]['at'], 0.1, 'a first word after the style\'s at leaves its at as it is')

    def test_6b1_a_re_voiced_span_is_tagged_only_when_the_devices_hold_a_recreated_device(self):
        rules = cut.rules_of({}, (640, 360))
        req = request(self.world)
        with_device = graphics.Graphics(req['devices'], graphics.Renderer(req['overlay_renderer'], rules), graphics.faces.FaceReader(req['face_reader']), rules)
        ev, _ = with_device.recorded_events(None, True, 4.0, True, 10)
        self.assertEqual([e.get('id') for e in ev], [req['devices']['recreated']['tag_id']], 'the row holds the device: the tag is drawn')
        self.assertGreater(with_device.recorded_size(None, True)[0], 0)
        devices = {k: v for k, v in req['devices'].items() if k != 'recreated'}
        without = graphics.Graphics(devices, graphics.Renderer(req['overlay_renderer'], rules), graphics.faces.FaceReader(req['face_reader']), rules)
        ev, end = without.recorded_events(None, True, 4.0, True, 10)
        self.assertEqual(ev, [], 'the row holds no recreated device: no tag, and no error')
        self.assertEqual(without.recorded_size(None, True), (0, 0))
        self.assertFalse(without.tagged(True))
        ev, _ = without.recorded_events('1', True, 4.0, True, 10)
        self.assertEqual(ev[0]['y'] if 'y' in ev[0] else ev[0]['pos'][1], 10, 'a label sits where the tag would have been')

    def test_6c_a_recorded_span_is_captioned_with_its_own_words_in_a_voiced_line_style_without_the_tag(self):
        rules = cut.rules_of({}, (640, 360))
        req = request(self.world)
        g = graphics.Graphics(req['devices'], graphics.Renderer(req['overlay_renderer'], rules), graphics.faces.FaceReader(req['face_reader']), rules)
        words = [{'text': 'hips', 'start': 0.2, 'end': 0.5}, {'text': 'tug the', 'start': 0.6, 'end': 1.0}, {'text': 'arm.', 'start': 1.1, 'end': 1.5}]
        ev, end = g.spoken_captions('card', words, 4.0)
        self.assertEqual([e['type'] for e in ev], ['card'], 'the style\'s "use": "tag" item is left out')
        self.assertEqual(ev[0]['text'], 'hips tug the arm.')
        self.assertAlmostEqual(end, 1.5 + req['devices']['voiced_line']['styles']['card']['tail_s'])
        self.assertEqual(g.spoken_captions('card', [], 4.0), ([], 0.0))
        with self.assertRaises(Refused):
            g.spoken_captions('no-such-style', words, 4.0)

    def test_6d_a_voiced_line_whose_piece_row_has_no_tag_draws_no_chip(self):
        from PIL import Image
        rules = cut.rules_of({}, (640, 360))
        req = request(self.world)
        g = graphics.Graphics(req['devices'], graphics.Renderer(req['overlay_renderer'], rules), graphics.faces.FaceReader(req['face_reader']), rules)
        with tempfile.TemporaryDirectory() as tmp:
            frame = Path(tmp) / 'frame.png'
            Image.new('RGB', (640, 360)).save(frame)
            heard = [{'text': 'And', 'start': 0.1, 'end': 0.3}, {'text': 'then,', 'start': 0.35, 'end': 0.7}]
            with_tag, _ = g.voiced_line('card', 'And then,', 2.0, heard, frame, 'Part 1')
            without, _ = g.voiced_line('card', 'And then,', 2.0, heard, frame, None)
        self.assertEqual(len(with_tag), 2)
        self.assertEqual([e['type'] for e in without], ['card'])

    def test_7_string_together_puts_a_card_between_cuts(self):
        req = self.fresh('reel')
        cut_file = getattr(type(self), 'built', None)
        if cut_file is None:
            run_tool('voice-lines', req)
            code, out = run_tool('build', req, 'chain-fixture')
            self.assertEqual(code, 0, out)
            cut_file = out['result']['cut']
        reel = {'films': [{'file': cut_file, 'label': 'first', 'card_text': ''}, {'file': cut_file, 'label': 'second', 'card_text': 'next one'},
                          {'file': '/no/such/file.mp4', 'label': 'gone', 'card_text': 'x'}],
                'card': {'seconds': 1, 'size': 30, 'wrap_chars': 30,
                         'line_step': 1.25, 'colour': 'black', 'text_colour': 'white', 'border_px': 2, 'noise_amplitude': 0.004},
                'work': str(Path(self.tmp.name) / 'reel' / 'cards'), 'out': str(Path(self.tmp.name) / 'reel' / 'reel.mp4'),
                'index': str(Path(self.tmp.name) / 'reel' / 'index.txt'), 'folders': req['folders'], 'scratch': req['scratch'], 'keep': req['keep']}
        code, out = run_tool('string-together', reel)
        self.assertEqual(code, 0, out)
        self.assertEqual([f['label'] for f in out['result']['films']], ['first', 'second'])
        self.assertEqual(out['result']['missing'], ['/no/such/file.mp4'])
        self.assertEqual(out['result']['kept'][-1]['role'], 'deliverable')
        self.assertGreater(out['result']['films'][1]['start'], out['result']['films'][0]['seconds'] + 0.9)


    def moving(self, name, over, **rule):
        """a request whose one plan voices the made-up question over take-one moving, then cuts a reply"""
        req = self.fresh(name)
        ask = {'kind': 'ask', 'text': 'What is the made-up question?', 'over': over, **({'over_moving': rule} if rule else {})}
        plan = {'slug': 'over-fixture', 'format': {'option': 'chain', 'medium': 'film'},
                'segments': [ask, {'kind': 'reply', 'clip': 'take-two', 'from': 0.6, 'to': 2.7, 'text': 'three four five. six seven'}]}
        folder = Path(self.tmp.name) / name / 'plans'
        folder.mkdir(parents=True, exist_ok=True)
        (folder / 'over-fixture.json').write_text(json.dumps(plan))
        req['plans'] = {'folder': str(folder)}
        code, out = run_tool('voice-lines', req)
        self.assertEqual(code, 0, out)
        return req

    def frame_grey(self, cut_file, t):
        r = subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-ss', str(t), '-i', cut_file, '-frames:v', '1', '-vf', 'scale=64:36,format=gray',
                            '-f', 'rawvideo', '-'], capture_output=True, check=True)
        return r.stdout

    def test_8_a_voiced_line_over_a_moving_clip_plays_in_sync_with_its_sound_under(self):
        req = self.moving('over', {'clip': 'take-one', 'from': 3.0, 'to': 7.0})
        code, out = run_tool('build', req, 'over-fixture')
        self.assertEqual(code, 0, out)
        made = out['result']
        timeline = json.loads(Path(made['timeline']).read_text())
        self.assertEqual((timeline[0]['kind'], timeline[0]['over'], timeline[0]['start']), ('ask', 'take-one', 0.0))
        self.assertAlmostEqual(timeline[0]['dur'], 4.0, delta=0.05)
        edit = json.loads(Path(made['edit']).read_text())
        first = edit['spine']['segments'][0]
        self.assertEqual((first['in'], first['muted'], 'still' in first), (3.0, True, False))
        self.assertRegex(first['grade'], r'/grade/00\.cube$', 'the moving span is shot-matched like a recorded one')
        sounds = edit['audio_graph']['narration']
        take = next(x for x in sounds if x['artifact'].endswith('.wav') and '/voice/' in x['artifact'])
        own = [x for x in sounds if x.get('in') == 3.0 and x['start'] == 0.0]
        self.assertEqual(take['start'], 0.0, 'the line starts with its moving picture')
        self.assertEqual(len(own), 1, sounds)
        self.assertRegex(own[0]['audio_filters'], r"^volume=volume=0\.1259:enable='between\(t,0,2\.3\d*\)'$")
        self.assertAlmostEqual(own[0]['out'] - own[0]['in'], timeline[0]['dur'], delta=0.01)
        spec = json.loads(Path(made['spec']).read_text())
        self.assertIn('q00-t-lit-asker', [e.get('id') for e in spec['events']])
        a, b = self.frame_grey(made['cut'], 0.5), self.frame_grey(made['cut'], 2.5)
        self.assertGreater(max(a) - min(a), 50, 'the picture is seen, not covered by the overlay layer')
        self.assertNotEqual(hashlib.sha256(a).hexdigest(), hashlib.sha256(b).hexdigest(), 'the picture under the line moves')
        self.assertAlmostEqual(made['seconds_made'], timeline[-1]['start'] + timeline[-1]['dur'], delta=0.1)

    def test_8b_a_credit_over_a_clip_is_gone_by_the_clips_end(self):
        devices = {'credit': {'event': {'type': 'pill', 'id': {'fill': 'id'}, 'text': {'fill': 'text'}, 'at': {'fill': 'at'},
                                        'out': {'fill': 'out'}, 'fade_s': 0.25}}}
        spans = [{'clip': 'a', 'from': 0.0, 'to': 2.9, 'credit': 'Made-up clay practice'}, {'clip': 'b', 'from': 5.0}]
        windows = list(zip(spans, (2.9, 1.1)))
        (e,) = cut.credits(devices, windows, 0)
        self.assertEqual((e['at'], e['fade_s']), (0.0, 0.25))
        self.assertLessEqual(e['out'] + e['fade_s'], 2.9 + 1e-6, 'fully gone by 2.9 s, the line\'s tail notwithstanding')
        self.assertAlmostEqual(e['out'] + e['fade_s'], 2.9, delta=0.001)
        devices['credit']['event'].pop('fade_s')
        (e,) = cut.credits(devices, windows, 0)
        self.assertEqual((e['fade_s'], e['out']), (0.2, 2.7), 'the renderer\'s own fade when the device names none')

    def test_credit_continues_over_the_breath_of_its_own_clip(self):
        from types import SimpleNamespace

        rules = cut.rules_of({'rules': {'frame': {'fps': [30, 1]}}}, (640, 360))
        fr = 1 / 30
        credit = {'clip': 'reference', 'from': 5.0, 'credit': 'Made-up clay practice'}
        original = {'clip': 'original', 'from': 9.0}
        devices = {'credit': {'event': {'type': 'pill', 'id': {'fill': 'id'}, 'text': {'fill': 'text'},
                                        'at': {'fill': 'at'}, 'out': {'fill': 'out'}}}}
        renderer = graphics.Renderer(fake_renderer_row(), rules)
        cut_at = fr

        def plan_pictures(o):
            lay = {'segs': [{'kind': 'voiced'}, {'kind': 'said', 'clip': 'original', 'from': 3.0, 'to': 4.0}],
                   'piece': ['voiced_line', 'clip'], 'is_clip': [False, True],
                   'srcs': {'reference': 'source-reference', 'original': 'source-original'}, 'sound_only': (),
                   'edge': {1: (0, 0, 0, 0)}, 'over': {0: o}, 'frames': [187, 30], 'pause': {1: 6}}
            clips, _, _, _ = cut.pictures(SimpleNamespace(look_fields=lambda _: {}), lay, None, Path(self.tmp.name), rules)
            return lay, clips

        def times(lay, clips):
            windows = cut.picture_credit_windows(lay['over'], clips, fr)
            (e,) = renderer.prefixed(cut.credits(devices, windows[0], 0, cut_at), cut_at, 'voiced')
            return e['at'], round(e['out'] + e['fade_s'], 3)

        lay, clips = plan_pictures(credit)
        # the breath is more frames of the credited clip itself (its last picture held), so the credit stays over it
        self.assertEqual([(c['id'], c['source'], c['frames']) for c in clips], [('00', 'source-reference', 193), ('01', 'source-original', 30)])
        self.assertEqual(times(lay, clips), (0.033, 6.466))

        lay, clips = plan_pictures({**credit, 'to': 6.021, 'then': [original]})
        self.assertEqual([(c['id'], c['source'], c['frames']) for c in clips[:2]], [('00', 'source-reference', 31), ('00b', 'source-original', 162)])
        self.assertEqual(times(lay, clips), (0.033, 1.066))

        lay, clips = plan_pictures({**original, 'to': 10.021, 'then': [credit]})
        self.assertEqual([(c['id'], c['source'], c['frames']) for c in clips[:2]], [('00', 'source-original', 31), ('00b', 'source-reference', 162)])
        self.assertEqual(times(lay, clips), (1.066, 6.466))

    def test_8a_a_voiced_line_plays_over_several_spans_each_with_its_own_sound_and_credit(self):
        req = self.moving('then', {'clip': 'take-one', 'from': 3.0, 'to': 4.0, 'credit': 'Made-up footage, credited',
                                   'then': [{'clip': 'take-one', 'from': 8.0, 'own_sound': 'replace'}]})
        req['devices']['credit'] = {'why': 'a made-up credit: names the third-party footage', 'event': {'type': 'pill', 'id': {'fill': 'id'}, 'text': {'fill': 'text'}, 'at': {'fill': 'at'},
                                              'out': {'fill': 'out'}}}
        code, out = run_tool('build', req, 'over-fixture')
        self.assertEqual(code, 0, out)
        made = out['result']
        timeline = json.loads(Path(made['timeline']).read_text())
        edit = json.loads(Path(made['edit']).read_text())
        first, second = edit['spine']['segments'][:2]
        self.assertEqual((first['id'], first['in'], second['id'], second['in']), ('00', 3.0, '00b', 8.0))
        self.assertAlmostEqual(first['out'] - first['in'], 1.0, delta=0.01, msg='a span before the last plays its whole from-to')
        self.assertAlmostEqual(first['out'] - first['in'] + second['out'] - second['in'], timeline[0]['dur'], delta=0.05)
        self.assertNotIn('transitions', edit['spine'], 'no transition between one line\'s own spans')
        own = [x for x in edit['audio_graph']['narration'] if x.get('in') in (3.0, 8.0)]
        self.assertEqual([(x['in'], x['out']) for x in own], [(3.0, 4.0)], 'the second span says replace: only the first one\'s sound is under')
        line = [x for x in edit['audio_graph']['narration'] if x.get('picture_over')]
        self.assertEqual(len(line), 1, 'the voiced line names the pictures it plays over')
        self.assertEqual([(x['recording']['in'], x['at']) for x in line[0]['picture_over']], [(3.0, 0.0), (8.0, 1.0)])
        self.assertTrue(all(x['recording']['identity'].startswith('1f:') for x in line[0]['picture_over']))
        spec = json.loads(Path(made['spec']).read_text())
        credit = [e for e in spec['events'] if str(e.get('id', '')).endswith('credit0')]
        self.assertEqual(len(credit), 1, spec['events'])
        self.assertAlmostEqual(credit[0]['out'] + credit[0]['fade_s'] - credit[0]['at'], 1.0, delta=0.01,
                               msg='the credit is fully gone (out plus its fade) by its clip\'s end, never into the next clip')
        self.assertEqual(credit[0]['fade_s'], 0.2, 'the renderer\'s pill fade, written on the event')
        self.assertEqual(credit[0]['text'], 'Made-up footage, credited')
        req = self.moving('then-bad', {'clip': 'take-one', 'from': 3.0, 'then': [{'clip': 'take-one', 'from': 8.0}]})
        code, out = run_tool('timeline', req, 'over-fixture')
        self.assertEqual(code, 1)
        self.assertIn('every span but the last', out['error'])

    def test_8b_a_line_longer_than_its_span_is_refused_or_extends_by_the_plans_rule(self):
        req = self.moving('short', {'clip': 'take-one', 'from': 3.0, 'to': 4.0})
        code, out = run_tool('timeline', req, 'over-fixture')
        self.assertEqual(code, 1)
        self.assertIn('when_longer refuse', out['error'])
        req = self.moving('extend', {'clip': 'take-one', 'from': 3.0, 'to': 4.0}, when_longer='extend')
        code, out = run_tool('timeline', req, 'over-fixture')
        self.assertEqual(code, 0, out)
        self.assertAlmostEqual(out['result']['timeline'][0]['dur'], 0.08 * 29 + 0.3, delta=0.05)
        req = self.moving('past-end', {'clip': 'take-one', 'from': 11.0, 'to': 11.5}, when_longer='extend')
        code, out = run_tool('timeline', req, 'over-fixture')
        self.assertEqual(code, 1)
        self.assertIn('the source holds', out['error'])
        req = self.moving('odd', {'clip': 'take-one', 'from': 3.0}, own_sound={'mode': 'louder'})
        code, out = run_tool('timeline', req, 'over-fixture')
        self.assertEqual((code, 'own_sound.mode' in out['error']), (1, True))
        req = self.moving('no-from', {'clip': 'take-one', 'to': 4.0})
        code, out = run_tool('timeline', req, 'over-fixture')
        self.assertEqual((code, 'over needs clip, from' in out['error']), (1, True))
        req = self.moving('sound-only', {'clip': 'memo', 'from': 0.0})
        code, out = run_tool('timeline', req, 'over-fixture')
        self.assertEqual((code, 'no picture to move' in out['error']), (1, True))

    def test_8c_the_clips_own_sound_is_replaced_or_ducked_by_the_rule(self):
        for mode, want in (('replace', None), ('duck', {'ratio': 8})):
            req = self.moving(mode, {'clip': 'take-one', 'from': 3.0}, own_sound={'mode': mode, 'duck': {'ratio': 8}})
            code, out = run_tool('lay-out', req, 'over-fixture')
            self.assertEqual(code, 0, out)
            sounds = json.loads(Path(out['result']['edit']).read_text())['audio_graph']['narration']
            own = [x for x in sounds if x.get('in') == 3.0]
            self.assertEqual([x.get('duck') for x in own], [want] if want else [], mode)

    def test_8d_a_caption_line_clears_every_head_the_person_reader_finds_over_the_moving_span(self):
        import faces
        self.assertEqual(faces.clear_bottom([], (100, 350), 40, 10, 0), 350)
        self.assertEqual(faces.clear_bottom([(0, 300, 640, 40)], (100, 350), 40, 10, 0), 290, 'lifted above the head and its clearance')
        self.assertEqual(faces.clear_bottom([(0, 300, 640, 40)], (100, 350), 40, 10, 0.5), 270, 'the head grown upward by head_rise')
        self.assertIsNone(faces.clear_bottom([(0, 90, 640, 270)], (100, 350), 40, 10, 0), 'no line clears a head filling the band')
        self.assertEqual(faces.clear_bottom([(0, 90, 640, 270)], (100, 350), 40, 10, 0, head_max_px=200), 350, 'a box taller than a head is not one')
        for heads, want in (('', 350), (' head 0 300 640 40', 290)):
            req = self.moving('place' + str(want), {'clip': 'take-one', 'from': 3.0, 'to': 7.0})
            req['person_reader'] = {'argv': [PY, '-c', f'import sys,os; [print(os.path.basename(f) + {heads!r}) for f in sys.argv[1:]]'], 'samples': 3}
            style = req['devices']['voiced_line']['styles']['lit']
            style['place'] = {'value': 'cap_bottom', 'band': [100, 350], 'height': 40, 'clear_px': 10}
            style['events'][1]['bottom'] = {'fill': 'cap_bottom'}
            code, out = run_tool('lay-out', req, 'over-fixture')
            self.assertEqual(code, 0, out)
            spec = json.loads(Path(out['result']['spec']).read_text())
            self.assertEqual(next(e for e in spec['events'] if e.get('id', '').endswith('-q'))['bottom'], want)

    def test_8e_shown_words_take_their_heard_ends(self):
        from timing import word_ends
        heard = [{'text': 'one', 'start': 0.1, 'end': 0.4}, {'text': 'two', 'start': 0.6, 'end': 0.9}]
        self.assertEqual(word_ends(['one', 'two'], heard, 3.0), [0.4, 0.9])
        self.assertEqual(word_ends(['one', 'zebra', 'two'], heard, 3.0)[0], 0.4)
        self.assertEqual(word_ends(['a', 'b'], [], 3.0), [word_ends(['a', 'b'], [], 3.0)[0], 2.7])

    def test_9_a_device_the_plan_needs_and_the_request_lacks_is_refused_by_name(self):
        from fill import Devices
        with self.assertRaises(Refused) as no:
            Devices({'tag': {}})['recorded']
        self.assertIn("devices has no 'recorded'", str(no.exception))
        req = self.fresh('no-recorded')
        del req['devices']['recorded']
        run_tool('voice-lines', req)
        code, out = run_tool('lay-out', req, 'chain-fixture')
        self.assertEqual(code, 1)
        self.assertIn("devices has no 'recorded'", out['error'])


MEASURE = HERE.parents[1] / 'check-a-rendered-video' / 'do-work'
BURST_TIMER = FIX / 'burst_word_timer.py'
PAIR_RATE = 48000
# the made-up words of the pairing world: in each recording a word every 0.44 s, its sound 0.32 s long, a sentence of four words
# then 0.7 s of room; the word lists end each word 0.10 s before its sound, as whisper does (Dec 2 2026)
PAIR_WORDS = ['one', 'two', 'three', 'four.', 'five', 'six', 'seven', 'eight.']
HEARD_EARLY_S = 0.10


def pair_words():
    out, t = [], 0.4
    for n, text in enumerate(PAIR_WORDS):
        out.append({'text': text, 'start': round(t, 3), 'sound_end': round(t + 0.32, 3), 'end': round(t + 0.32 - HEARD_EARLY_S, 3)})
        t += 0.44 + (0.7 if text.endswith('.') else 0)
    return out


def pair_sound(path, hz, room_db):
    """a 16-bit mono wav: a tone over each word's sound, room noise at room_db between"""
    import random
    import wave
    rng, words = random.Random(hz), pair_words()
    with wave.open(str(path), 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(PAIR_RATE)
        frames = bytearray()
        for i in range(int(5.0 * PAIR_RATE)):
            t = i / PAIR_RATE
            x = 10 ** (room_db / 20) * rng.gauss(0, 1)
            if any(x0['start'] <= t < x0['sound_end'] for x0 in words):
                x += 0.2 * math.sin(2 * math.pi * hz * t)
            frames += int(max(-1, min(1, x)) * 32767).to_bytes(2, 'little', signed=True)
        w.writeframes(bytes(frames))


def pair_world(root, room_db):
    """recordings whose words are bursts of tone with room between, their word lists ended early as whisper's are, and one plan of
    three spans (two pictured takes, one sound-only memo) with a join between each"""
    root = Path(root)
    media_dir, words_dir, plans_dir, voice = root / 'media', root / 'words', root / 'plans', root / 'voice'
    for d in (media_dir, words_dir, plans_dir, voice):
        d.mkdir(parents=True, exist_ok=True)
    identities, said = {}, [{'text': w['text'], 'start': w['start'], 'end': w['end']} for w in pair_words()]
    for name, hz, pictured in (('take-one', 300, True), ('take-two', 500, True), ('memo', 400, False)):
        wav = media_dir / f'{name}.wav'
        pair_sound(wav, hz, room_db)
        path = wav
        if pictured:
            path = media_dir / f'{name}.mp4'
            subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24000/1001:duration=5', '-i', str(wav),
                            '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '256k', '-shortest', str(path)], check=True)
        identities[name] = '1f:' + hashlib.sha256(('pair-' + name).encode()).hexdigest()
        (words_dir / f'{name}.words.json').write_text(json.dumps({'source': identities[name], 'words': said}))
    (media_dir / 'identities.json').write_text(json.dumps({identities[n]: str(media_dir / (n + ('.mp4' if n != 'memo' else '.wav'))) for n in identities}))
    w = pair_words()
    spans = [('opening', 'take-one', 0, 3), ('reply', 'take-two', 4, 7), ('reply', 'memo', 0, 3)]
    plan = {'slug': 'pair-fixture', 'id': 'P1', 'title': 'A made-up pair', 'format': {'option': 'chain', 'medium': 'film'},
            'segments': [{'kind': kind, 'clip': clip, 'from': w[a]['start'], 'to': w[b]['end'], 'text': ' '.join(x['text'] for x in w[a:b + 1])}
                         for kind, clip, a, b in spans]}
    (plans_dir / 'pair-fixture.json').write_text(json.dumps(plan))
    texts = [x['text'] for _, _, a, b in spans for x in w[a:b + 1]]
    (root / 'texts.json').write_text(json.dumps(texts))
    return {'root': root, 'plans': plans_dir, 'voice': voice, 'words': words_dir, 'media': media_dir}


class CutterAndMeasure(unittest.TestCase):
    """the cutter and the measure step tested as a pair: the measure, with the person's rows, reads the cutter's own cut, so the two
    can never drift apart again (Dec 2 2026: the cutter placed joins and caption starts from whisper's edges while the measure heard
    the cut's sound)"""
    ROWS = {'loudness': {'silence_below_db': -50, 'max_silence_s': 1.5}, 'piece': {'breath': {'min_value': '0.3'}}}
    CHECKS = [{'id': 'breath', 'measure': 'breath_s', 'at_least': {'row': 'piece.breath.min_value'}},
              {'id': 'captions', 'measure': 'caption_sync', 'at_most': 0},
              {'id': 'silence', 'measure': 'longest_silence_s', 'below_db': {'row': 'loudness.silence_below_db'}, 'at_most': {'row': 'loudness.max_silence_s'}},
              {'id': 'words', 'measure': 'words_vs_script', 'at_most': 0}]

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        sys.path.insert(0, str(MEASURE))
        import measure_a_cut
        cls.measure_a_cut = measure_a_cut

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def built_and_measured(self, name, edges, room_db=-62):
        """(the build's result, the measure's result by check id) for one build of the pair world"""
        root = Path(self.tmp.name) / name
        world = pair_world(root, room_db)
        req = request(world)
        req['folders'] = {'work': str(root / 'work'), 'seen': str(root / 'seen'), 'specs': str(root / 'specs'), 'holds_log': str(root / 'seen' / 'holds.json')}
        (root / 'work').mkdir(parents=True, exist_ok=True)
        req['rules'] = {'edges': edges, 'audio': {'piece_lufs': -16}}
        os.environ['FAKE_RENDERER_SILENT'] = '1'  # the stand-in renderer's clicks are not the cut's sound
        try:
            code, out = run_tool('build', req, 'pair-fixture')
        finally:
            os.environ.pop('FAKE_RENDERER_SILENT', None)
        self.assertEqual(code, 0, out)
        made = out['result']
        mc = self.measure_a_cut
        saved, os.environ['BURST_TEXTS'] = mc.WORDTIME, str(root / 'texts.json')
        mc.WORDTIME = BURST_TIMER
        try:
            work = root / 'measure'
            work.mkdir()
            result = mc.run({'cut': made['cut'], 'timeline': made['timeline'], 'spec': made['spec'], 'rows': self.ROWS, 'checks': self.CHECKS,
                             'word_timer': {'sound_floor_db': {'row': 'loudness.silence_below_db'}}}, work)
        finally:
            mc.WORDTIME = saved
        return made, {c['id']: c for c in result['checks']}, json.loads(Path(made['timeline']).read_text())

    def test_the_cutters_own_cut_passes_the_measure_with_the_same_rows(self):
        for room_db in (-62, -47):  # a quiet room, and a take whose room sits about 30 dB under its words
            made, got, _ = self.built_and_measured(f'pair{-room_db}', {'breath_s': 0.3, 'sound_floor_db': -50}, room_db)
            for check in ('breath', 'captions', 'silence', 'words'):
                self.assertIs(got[check]['passed'], True, f'room {room_db} dB: {check} {got[check]}')

    def test_breath_below_the_row_fails_the_measure_on_breath_alone_at_the_join(self):
        made, got, timeline = self.built_and_measured('pair-low', {'breath_s': 0.1, 'sound_floor_db': -50})
        failed = sorted(k for k, c in got.items() if c['passed'] is False)
        self.assertEqual(failed, ['breath'], {k: (c.get('value'), c.get('not_run')) for k, c in got.items()})
        joins = [s['start'] for s in timeline[1:]]
        where = got['breath']['where'][0]
        self.assertTrue(any(where['start_s'] - 0.05 <= j <= where['end_s'] + 0.05 for j in joins), (where, joins))

    def test_a_request_that_names_no_sound_floor_is_judged_by_sound_like_one_that_does(self):
        # Dec 3 2026, Austin part 2: a request with edges.breath_s and no sound_floor_db was laid out by the word timer's edges
        # and its joins measured 0 against the row's 0.3; the word timer's floor is the default, so no request is laid out one way
        # and measured the other
        for room_db in (-62, -47):
            made, got, _ = self.built_and_measured(f'pair-default{-room_db}', {'breath_s': 0.3}, room_db)
            self.assertIs(got['breath']['passed'], True, f'room {room_db} dB: {got["breath"]}')


if __name__ == '__main__':
    unittest.main()
