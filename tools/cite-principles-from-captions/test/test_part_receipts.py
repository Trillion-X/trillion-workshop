"""Durable mixed-success/crash/recovery controls. All model and native replies are fixtures."""
import copy
import json
from pathlib import Path
import shutil
import subprocess
import unittest
from unittest.mock import patch

import test_model_safety as fixtures

command, receipt, snapshot = fixtures.command, fixtures.receipt, fixtures.snapshot


class DurableTest(unittest.TestCase):
    setUp = fixtures.WholeVideoTest.setUp
    args = fixtures.WholeVideoTest.args
    good = fixtures.WholeVideoTest.good
    completed = fixtures.WholeVideoTest.completed

    def two_parts(self):
        video = json.loads((self.folder / 'corpus.jsonl').read_text())
        video['words'] = 16
        video['segs'].append([5, 'nine ten eleven twelve thirteen fourteen fifteen sixteen'])
        video['duration'] = 10
        (self.folder / 'corpus.jsonl').write_text(json.dumps(video) + '\n')
        args = self.args(); args.attempts = 1
        return args

    def states(self, out=None):
        return [command.pr.read(p) for p in sorted((Path(out or self.args().out) / '.part-state').glob('*.json'))
                if p.name != 'plan.json']

    def test_mixed_success_resume_calls_only_failed_part_and_keeps_original_key(self):
        args = self.two_parts()
        bad = receipt('{"rows": []}'); bad['result']['choices'][0]['finish_reason'] = 'length'
        sent = []
        def dispatch(argv, **kwargs):
            key = argv[argv.index('--request-key') + 1]
            pending = [a for state in self.states() for a in state['attempts'] if a['request_key'] == key]
            self.assertEqual(len(pending), 1)
            self.assertEqual(pending[0]['status'], 'pending', 'request persisted before dispatch')
            sent.append(key)
            return self.completed(self.good('original') if len(sent) == 1 else bad)
        with patch.object(command.subprocess, 'run', side_effect=dispatch):
            first = command.command_extract(args)
        self.assertEqual((first['rows'], first['failed_parts']), (0, 1))
        self.assertEqual(len(sent), 2)
        with patch.object(command.subprocess, 'run', return_value=self.completed(receipt())) as cli:
            resumed = command.command_extract(args)
        self.assertEqual(cli.call_count, 1)
        self.assertNotIn(cli.call_args.args[0][-1], sent)
        self.assertEqual((resumed['rows'], resumed['failed_parts']), (1, 0))
        done = command.read_done(str(Path(args.out) / 'done.jsonl'))['v']
        self.assertEqual([p['served_by'] for p in done['model_replies']], ['original', 'route-a'])
        self.assertEqual(sum(a['status'] == 'accepted' for s in self.states() for a in s['attempts']), 2)

    def test_accepted_empty_survives_interrupt_before_quote_consumer(self):
        args = self.args()
        with patch.object(command.subprocess, 'run', return_value=self.completed(receipt())), \
                patch.object(command.x, 'rows_of_reply', side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            command.command_extract(args)
        self.assertEqual(self.states()[0]['attempts'][-1]['status'], 'received')
        with patch.object(command.subprocess, 'run') as cli:
            result = command.command_extract(args)
        cli.assert_not_called()
        self.assertEqual((result['videos'], result['rows'], result['failed_parts']), (1, 0, 0))
        self.assertEqual(len(command.read_done(str(Path(args.out) / 'done.jsonl'))['v']['model_replies']), 1)

    def test_local_consumer_errors_preserve_original_reply_without_redispatch(self):
        for operation in ('rows_of_reply', 'row_content'):
            for attempts in (1, 3):
                args = self.args(); args.attempts = attempts
                args.out = str(self.folder / f'consumer-{operation}-{attempts}')
                target = command.x if operation == 'rows_of_reply' else command.mr
                with patch.object(command.subprocess, 'run', return_value=self.completed(self.good('original'))) as cli, \
                        patch.object(target, operation, side_effect=ValueError('fixture local consumer failure')):
                    first = command.command_extract(args)
                self.assertEqual(cli.call_count, 1)
                self.assertEqual(first['failed_parts'], 1)
                state = self.states(args.out)[0]
                self.assertEqual(len(state['attempts']), 1)
                self.assertEqual(state['attempts'][0]['status'], 'received')
                original_key = state['attempts'][0]['request_key']
                with patch.object(command.subprocess, 'run') as cli:
                    resumed = command.command_extract(args)
                cli.assert_not_called()
                state = self.states(args.out)[0]
                self.assertEqual(len(state['attempts']), 1)
                self.assertEqual(state['attempts'][0]['request_key'], original_key)
                self.assertEqual(state['attempts'][0]['status'], 'accepted')
                self.assertEqual(resumed['rows'], 1)
                self.assertEqual(command.read_done(str(Path(args.out) / 'done.jsonl'))['v']['model_replies'][0]['served_by'], 'original')

    def test_unknown_native_envelopes_hold_original_key_instead_of_replacement(self):
        unknown = receipt(); unknown['exit_code'] = 1; unknown['error'] = {'code': 'outcome_unknown'}
        missing_finish = receipt(); del missing_finish['result']['choices'][0]['finish_reason']
        foreign_finish = receipt(); foreign_finish['result']['choices'][0]['finish_reason'] = 'unrecognized'
        for index, raw in enumerate(('{bad', json.dumps(unknown), json.dumps(missing_finish), json.dumps(foreign_finish))):
            args = self.args(); args.attempts = 3; args.out = str(self.folder / f'envelope-{index}')
            completed = self.completed(receipt()); completed.stdout = raw
            with patch.object(command.subprocess, 'run', side_effect=[completed, self.completed(self.good('replacement'))]) as cli:
                first = command.command_extract(args)
            self.assertEqual(cli.call_count, 1)
            self.assertEqual(first['failed_parts'], 1)
            self.assertEqual([a['status'] for a in self.states(args.out)[0]['attempts']], ['unknown'])
            before = snapshot(args.out)
            with patch.object(command.subprocess, 'run') as cli, self.assertRaises(command.pr.UnresolvedPart):
                command.command_extract(args)
            cli.assert_not_called(); self.assertEqual(snapshot(args.out), before)

    def test_unchanged_schema_rejection_can_retry_a_completed_native_reply(self):
        asks_path = self.folder / 'asks.json'
        asks = json.loads(asks_path.read_text()); asks['reply_schema'] = {
            'type': 'object', 'required': ['rows'], 'properties': {'rows': {'type': 'array'}}}
        asks_path.write_text(json.dumps(asks))
        with patch.object(command.subprocess, 'run', side_effect=[self.completed(receipt('{"rows": "bad"}')), self.completed(self.good())]) as cli:
            result = command.command_extract(self.args())
        self.assertEqual(cli.call_count, 2); self.assertEqual(result['rows'], 1)
        self.assertEqual([a['status'] for a in self.states()[0]['attempts']], ['rejected', 'accepted'])

    def test_receipt_owner_refuses_received_or_unknown_replacement_even_if_caller_errs(self):
        with patch.object(command.subprocess, 'run', return_value=self.completed(self.good())), \
                patch.object(command.x, 'rows_of_reply', side_effect=ValueError('fixture local failure')):
            command.command_extract(self.args())
        state = self.states()[0]
        plan = command.pr.read(Path(self.args().out) / '.part-state/plan.json')
        parts = command.pr.Parts(self.args().out, plan['phase'], [p['chunk'] for p in plan['parts']])
        before = snapshot(self.args().out)
        with self.assertRaises(command.pr.UnresolvedPart): parts.begin(state['slot'], state['request'])
        with self.assertRaises(command.pr.UnresolvedPart): parts.reject(state['slot'], ValueError('caller error'))
        self.assertEqual(snapshot(self.args().out), before)

    def test_publication_reuses_physical_jsonl_lines_with_unicode_separators(self):
        video = json.loads((self.folder / 'corpus.jsonl').read_text())
        (self.folder / 'corpus.jsonl').write_text(json.dumps(video) + '\n' + json.dumps({**video, 'id': 'w'}) + '\n')
        args = self.args(); args.limit = 1
        first = self.good('route\u2028original')
        content = json.loads(first['result']['choices'][0]['message']['content'])
        content['rows'][0]['statement'] = 'one\u0085two\u2028three\u2029four'
        first['result']['choices'][0]['message']['content'] = json.dumps(content, ensure_ascii=False)
        with patch.object(command.subprocess, 'run', return_value=self.completed(first)):
            command.command_extract(args)
        args.limit = None
        with patch.object(command.subprocess, 'run', return_value=self.completed(self.good('second'))) as cli:
            second = command.command_extract(args)
        self.assertEqual(cli.call_count, 1); self.assertEqual(second['rows'], 1)
        rows = list(command.pr.json_lines(Path(args.out) / 'Test.jsonl'))
        self.assertEqual(len(rows), 2); self.assertEqual(rows[0]['statement'], 'one\u0085two\u2028three\u2029four')
        checkpoints = list(command.pr.json_lines(Path(args.out) / 'done.jsonl'))
        self.assertEqual([c['video'] for c in checkpoints], ['v', 'w'])
        self.assertEqual(checkpoints[0]['model_replies'][0]['served_by'], 'route\u2028original')

    def test_crash_after_row_append_reconciles_checkpoint_without_duplicate_or_call(self):
        args = self.args()
        original = Path.open
        def interrupt(path, *values, **kwargs):
            if path.name == 'done.jsonl' and values and values[0] == 'a':
                raise OSError('fixture crash before checkpoint append')
            return original(path, *values, **kwargs)
        with patch.object(command.subprocess, 'run', return_value=self.completed(self.good())), \
                patch.object(Path, 'open', interrupt), self.assertRaisesRegex(OSError, 'fixture crash'):
            command.command_extract(args)
        before = (Path(args.out) / 'Test.jsonl').read_bytes()
        self.assertEqual(len(before.splitlines()), 1)
        with patch.object(command.subprocess, 'run') as cli:
            result = command.command_extract(args)
        cli.assert_not_called()
        self.assertEqual(result['videos'], 0)
        self.assertEqual((Path(args.out) / 'Test.jsonl').read_bytes(), before)
        self.assertEqual(command.read_done(str(Path(args.out) / 'done.jsonl'))['v']['rows'], 1)

    def test_pending_and_unknown_dispatches_refuse_replacement_on_resume(self):
        for index, error in enumerate((KeyboardInterrupt(), subprocess.TimeoutExpired('fixture', 1))):
            args = self.args(); args.out = str(self.folder / f'unknown-{index}'); args.attempts = 3
            with patch.object(command.subprocess, 'run', side_effect=error) as cli:
                if index == 0:
                    with self.assertRaises(KeyboardInterrupt): command.command_extract(args)
                else:
                    self.assertEqual(command.command_extract(args)['failed_parts'], 1)
            self.assertEqual(cli.call_count, 1)
            before = snapshot(args.out)
            with patch.object(command.subprocess, 'run') as cli, self.assertRaises(command.pr.UnresolvedPart):
                command.command_extract(args)
            cli.assert_not_called(); self.assertEqual(snapshot(args.out), before)

    def test_full_selection_packed_plan_is_stable_across_limit_and_completed_video(self):
        video = json.loads((self.folder / 'corpus.jsonl').read_text())
        (self.folder / 'corpus.jsonl').write_text(json.dumps(video) + '\n' + json.dumps({**video, 'id': 'w'}) + '\n')
        args = self.args(); args.chunk_words = 16; args.limit = 1
        with patch.object(command.subprocess, 'run', return_value=self.completed(receipt())) as cli:
            command.command_extract(args)
        self.assertEqual(cli.call_count, 1)
        self.assertIn('[part 2]', json.loads(cli.call_args.kwargs['input'])['messages'][1]['content'])
        args.limit = None
        with patch.object(command.subprocess, 'run') as cli:
            result = command.command_extract(args)
        cli.assert_not_called()
        self.assertEqual(result['videos'], 1)
        self.assertEqual(set(command.read_done(str(Path(args.out) / 'done.jsonl'))), {'v', 'w'})

    def recovery_fixture(self):
        args = self.two_parts()
        bad = receipt(); bad['result']['choices'][0]['finish_reason'] = 'length'
        with patch.object(command.subprocess, 'run', side_effect=[self.completed(self.good()), self.completed(bad)]):
            command.command_extract(args)
        state = next(s for s in self.states() if s['attempts'][-1]['status'] == 'accepted')
        accepted = state['attempts'][-1]
        key, text = accepted['request_key'], accepted['answer']['response_text']
        bundle = {'version': 1, 'phase': state['request']['phase'],
            'qualification': {'source': 'synthetic original native delivered-answer fixture', 'original_stdin_available': False},
            'parts': [{'slot': state['slot'], 'request': state['request'], 'request_key': key,
                'native_record_id': 'tool:' + command.pr.text_identity(key).removeprefix('blake3:'),
                'delivered_answer_blake3': command.pr.text_identity(text), 'delivered_answer_text': text,
                'provenance': accepted['answer']['provenance']}]}
        shutil.rmtree(Path(args.out) / '.part-state')  # Simulated historical whole-video checkpoint.
        args.recover_parts = str(self.folder / 'recovery.json'); args.recover_only = True
        return args, bundle

    def test_recovery_only_adopts_exact_legacy_success_without_call_and_is_idempotent(self):
        args, bundle = self.recovery_fixture()
        Path(args.recover_parts).write_text(json.dumps(bundle))
        checkpoint = (Path(args.out) / 'done.jsonl').read_bytes()
        with patch.object(command.subprocess, 'run') as cli:
            first = command.command_extract(args)
            before = snapshot(args.out)
            second = command.command_extract(args)
        cli.assert_not_called()
        self.assertEqual(first['recovered_parts'], 1); self.assertEqual(first['dispatches'], 0)
        self.assertEqual(second, first); self.assertEqual(snapshot(args.out), before)
        self.assertEqual((Path(args.out) / 'done.jsonl').read_bytes(), checkpoint)
        args.recover_only = False; args.recover_parts = None
        with patch.object(command.subprocess, 'run', return_value=self.completed(receipt())) as cli:
            result = command.command_extract(args)
        self.assertEqual(cli.call_count, 1); self.assertEqual(result['failed_parts'], 0)

    def test_recovery_rejects_all_bad_bindings_before_any_part_write(self):
        args, original = self.recovery_fixture()
        bads = []
        for field, value in [('phase', 'wrong'), ('qualification', {})]:
            bad = copy.deepcopy(original); bad[field] = value; bads.append(bad)
        for field, value in [('slot', 'wrong'), ('request_key', 'wrong'), ('native_record_id', 'tool:wrong'),
                             ('delivered_answer_blake3', 'wrong'), ('provenance', {})]:
            bad = copy.deepcopy(original); bad['parts'][0][field] = value; bads.append(bad)
        bad = copy.deepcopy(original); bad['parts'][0]['request']['user'] += ' changed'; bads.append(bad)
        bad = copy.deepcopy(original); bad['parts'].append(copy.deepcopy(bad['parts'][0])); bads.append(bad)
        bad = copy.deepcopy(original); bad['parts'] = []; bads.append(bad)
        bad = copy.deepcopy(original)
        bad['parts'][0]['delivered_answer_text'] = json.dumps(receipt('{"rows": {}}'))
        bad['parts'][0]['delivered_answer_blake3'] = command.pr.text_identity(bad['parts'][0]['delivered_answer_text'])
        bads.append(bad)
        before = snapshot(args.out)
        for index, bad in enumerate(bads):
            Path(args.recover_parts).write_text(json.dumps(bad))
            with self.subTest(index=index), patch.object(command.subprocess, 'run') as cli, self.assertRaises(ValueError):
                command.command_extract(args)
            cli.assert_not_called(); self.assertEqual(snapshot(args.out), before)

    def test_legacy_success_without_parts_refuses_before_calls(self):
        args, _ = self.recovery_fixture(); args.recover_only = False; args.recover_parts = None
        before = snapshot(args.out)
        with patch.object(command.subprocess, 'run') as cli, self.assertRaisesRegex(ValueError, 'without bound part receipts'):
            command.command_extract(args)
        cli.assert_not_called(); self.assertEqual(snapshot(args.out), before)

    def test_corrupted_hardlinked_or_symlinked_part_state_refuses_without_call(self):
        with patch.object(command.subprocess, 'run', return_value=self.completed(receipt())):
            command.command_extract(self.args())
        folder = Path(self.args().out) / '.part-state'
        state_path = next(p for p in folder.glob('*.json') if p.name != 'plan.json')
        original = state_path.read_bytes()
        for kind in ('hash', 'symlink', 'hardlink'):
            state_path.unlink()
            if kind == 'hash': state_path.write_bytes(original.replace(b'"content":', b'"altered":', 1))
            else:
                outside = self.folder / f'{kind}.json'; outside.write_bytes(original)
                if kind == 'symlink': state_path.symlink_to(outside)
                else: state_path.hardlink_to(outside)
            with self.subTest(kind=kind), patch.object(command.subprocess, 'run') as cli, self.assertRaises(ValueError):
                command.command_extract(self.args())
            cli.assert_not_called()
        state_path.unlink(); state_path.write_bytes(original)


if __name__ == '__main__':
    unittest.main()
