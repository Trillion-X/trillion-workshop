#!/usr/bin/env python3
"""Budget, privacy and routing checks without any paid model calls."""
import copy
import datetime as dt
import importlib.util
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

TOOL = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('consult_model', TOOL / 'src/consult-model.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
HOOKS = m.ROOT / '.claude/hooks'


class ConsultationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.policy = m.control_data.read_named_data(m.POLICY)
        self.policy['state_dir'] = str(self.root / 'state')
        credential = self.root / 'proxy.yaml'
        credential.write_text('api-keys:\n  - "example-only-client-token"\n')
        self.policy['credential_config'] = str(credential)
        self.policy['models']['argon']['price_valid_until'] = '2099-01-01'
        self.sent = []
        self.reply = {'modelVersion': 'gemini-4-argon',
                      'usageMetadata': {'promptTokenCount': 100, 'totalTokenCount': 130,
                                        'candidatesTokenCount': 10, 'thoughtsTokenCount': 20},
                      'candidates': [{'finishReason': 'STOP',
                                      'content': {'parts': [{'text': 'check source first'}]}}]}

    def send(self, policy, token, route, body):
        self.sent.append((route, body))
        self.assertEqual(token, 'example-only-client-token')
        if route.endswith(':countTokens'):
            self.assertIn('systemInstruction', body['generateContentRequest'])
            return {'totalTokens': 100}
        return copy.deepcopy(self.reply)

    def rows(self):
        db = sqlite3.connect(self.root / 'state/usage.sqlite')
        try:
            return db.execute('SELECT * FROM calls').fetchall()
        finally:
            db.close()

    def test_thinking_is_charged_and_no_prompt_answer_or_credential_is_stored(self):
        result = m.consult(self.policy, 'argon', 'private focused question', self.send)
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(result['usage']['output_tokens_including_thinking'], 30)
        self.assertEqual(self.rows()[0][3], 1000)  # 100*4 + 30*20 microdollars.
        db_bytes = (self.root / 'state/usage.sqlite').read_bytes()
        for content in [b'private focused question', b'check source first', b'example-only-client-token']:
            self.assertNotIn(content, db_bytes)
        self.assertEqual((self.root / 'state/usage.sqlite').stat().st_mode & 0o777, 0o600)

    def test_uncertain_failed_generation_keeps_full_reservation(self):
        def failure(policy, token, route, body):
            if route.endswith(':countTokens'):
                return {'totalTokens': 100}
            raise m.Declined('proxy_unavailable_or_invalid_reply')
        with self.assertRaises(m.Declined):
            m.consult(self.policy, 'argon', 'bounded question', failure)
        self.assertEqual(self.rows()[0][4], 'reserved')
        self.assertEqual(self.rows()[0][3], 41360)

    def test_second_connection_cannot_spend_the_same_remaining_budget(self):
        policy = {**self.policy, 'daily_usd': .06, 'total_usd': .06}
        first = m.open_ledger(self.root / 'state')
        second = m.open_ledger(self.root / 'state')
        self.addCleanup(first.close)
        self.addCleanup(second.close)
        m.reserve(first, policy, 'argon', 40000, '2026-10-18')
        with self.assertRaisesRegex(m.Declined, 'budget_reached'):
            m.reserve(second, policy, 'argon', 40000, '2026-10-18')
        self.assertEqual(len(self.rows()), 1)

    def test_daily_reset_does_not_reset_total_budget_or_uncertain_cost(self):
        policy = {**self.policy, 'daily_usd': .06, 'total_usd': .06}
        db = m.open_ledger(self.root / 'state')
        self.addCleanup(db.close)
        m.reserve(db, policy, 'argon', 40000, '2026-10-18')
        with self.assertRaises(m.Declined):
            m.reserve(db, policy, 'argon', 40000, '2026-10-19')

    def test_no_billable_call_when_input_or_per_call_cap_is_exceeded(self):
        self.policy['models']['argon']['max_input_tokens'] = 50
        with self.assertRaisesRegex(m.Declined, 'input_token_limit'):
            m.consult(self.policy, 'argon', 'question', self.send)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.rows(), [])
        self.policy['models']['argon']['max_input_tokens'] = 12000
        self.policy['models']['argon']['per_call_usd'] = .001
        with self.assertRaisesRegex(m.Declined, 'per_call_budget'):
            m.consult(self.policy, 'argon', 'question', self.send)
        self.assertEqual(self.rows(), [])

    def test_missing_usage_does_not_release_reserved_spend(self):
        del self.reply['usageMetadata']
        with self.assertRaisesRegex(m.Declined, 'reservation_retained'):
            m.consult(self.policy, 'argon', 'question', self.send)
        self.assertEqual(self.rows()[0][4], 'reserved')

    def test_truncation_is_never_reported_as_complete(self):
        self.reply['candidates'][0]['finishReason'] = 'MAX_TOKENS'
        result = m.consult(self.policy, 'argon', 'question', self.send)
        self.assertEqual(result['status'], 'truncated')
        self.assertFalse(result['verified_by_lead'])

    def test_unexpected_model_cannot_masquerade_as_argon(self):
        self.reply['modelVersion'] = 'some-other-model'
        with self.assertRaisesRegex(m.Declined, 'unexpected_model_identity'):
            m.consult(self.policy, 'argon', 'question', self.send)

    def test_usage_overrun_blocks_future_calls(self):
        self.reply['usageMetadata']['totalTokenCount'] = 10000
        with self.assertRaisesRegex(m.Declined, 'exceeded_reservation'):
            m.consult(self.policy, 'argon', 'question', self.send)
        with self.assertRaisesRegex(m.Declined, 'needs_review'):
            m.consult(self.policy, 'argon', 'question', self.send)
        self.assertEqual(len(self.sent), 2)

    def test_expired_pricing_and_oversized_prompt_send_nothing(self):
        with self.assertRaisesRegex(m.Declined, 'oversized_prompt'):
            m.consult(self.policy, 'argon', 'x' * 48001, self.send)
        self.policy['models']['argon']['price_valid_until'] = '2020-01-01'
        with self.assertRaisesRegex(m.Declined, 'pricing_needs_refresh'):
            m.consult(self.policy, 'argon', 'question', self.send)
        self.assertEqual(self.sent, [])

    def test_both_harnesses_receive_context_through_existing_dispatcher(self):
        spec = importlib.util.spec_from_file_location('hook_dispatch', HOOKS / 'hook-dispatch.py')
        hd = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(hd)
        chain = hd.load_chain()
        for harness in ['claude', 'codex']:
            chosen = hd.chosen(chain, harness, 'UserPromptSubmit', {}, {})
            row = next(r for r in chosen if r['id'] == 'model-consultation-context')
            streams, argv = (sys.stdin, sys.stdout, sys.stderr), sys.argv
            try:
                code, out, err = hd.dispatch(harness, 'UserPromptSubmit', b'{}',
                                            {**chain, 'guards': [row]}, {})
            finally:
                sys.stdin, sys.stdout, sys.stderr = streams
                sys.argv = argv
            self.assertEqual(code, 0, err)
            context = json.loads(out)['hookSpecificOutput']['additionalContext']
            self.assertIn('consult-model.py', context)
            self.assertIn('already authorized', context)


if __name__ == '__main__':
    unittest.main()
