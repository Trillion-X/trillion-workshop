import ctypes
import hashlib
import json
import os
from pathlib import Path
import signal
from types import SimpleNamespace
import tempfile
import unittest
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / 'setup' / 'finish-ssd-recovery-setup.sh'
BODY = SCRIPT.read_text().split("<<'SSD_FINISH_PYTHON'\n", 1)[1].rsplit('\nSSD_FINISH_PYTHON', 1)[0]

class FinishRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.ns = {'__name__': 'imported_guard_test'}
        exec(compile(BODY, str(SCRIPT), 'exec'), self.ns)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.activator = self.base / 'activate-ssd-recovery.sh'
        self.activator.write_text('# fixture; never executed\n')
        self.ns.update(BASE=self.base, ACTIVATOR=self.activator, ACTIVATOR_SHA=hashlib.sha256(self.activator.read_bytes()).hexdigest(), ACTIVATION=self.base / 'activation-receipts')
        self.target = self.ns['TARGETS'][0]

    def recorded_activation(self, status='activated', with_result=True):
        folder = self.ns['ACTIVATION'] / 'one-attempt'
        folder.mkdir(parents=True)
        marker = {'placement_keys': self.ns['PLACEMENT_KEYS'], 'approval_key': self.ns['APPROVAL_KEY'], 'receipt_directory': str(folder)}
        (self.ns['ACTIVATION'] / 'mutation-started.json').write_text(json.dumps(marker))
        if with_result:
            rows = [{'source': label, 'tool': label + '/' + data[0], 'manifest_sha256': data[1], 'approved_names': data[2]} for label, data in self.ns['EXPECTED_SOURCES'].items()]
            (folder / 'activation-result.json').write_text(json.dumps({'status': status, 'computer': 'f596fa0076f6c620', 'receipt_directory': str(folder), 'sources': rows, 'finished_at': 'fixture'}))
        return folder

    def test_exact_birth_uses_microseconds_and_known_abi_offsets(self):
        info_type = self.ns['ProcBSDInfo']
        self.assertEqual(ctypes.sizeof(info_type), 136)
        self.assertEqual(info_type.start_sec.offset, 120)
        self.assertEqual(info_type.start_usec.offset, 128)
        reader = object.__new__(self.ns['NativeIdentity'])
        def read(pid, flavor, arg, pointer, size):
            self.assertEqual(flavor, 3)
            info = ctypes.cast(pointer, ctypes.POINTER(info_type)).contents
            info.pid, info.uid, info.status = pid, os.getuid(), 2
            info.start_sec, info.start_usec = 1796440927, 664987
            return size
        reader.proc = SimpleNamespace(proc_pidinfo=read)
        self.assertEqual(reader.metadata(54465), (1796440927664, os.getuid()))

    def test_birth_is_rechecked_after_full_command_read(self):
        reader = object.__new__(self.ns['NativeIdentity'])
        reader.metadata = mock.Mock(side_effect=[(self.target['started_at_ms'], os.getuid()), (self.target['started_at_ms'] + 1, os.getuid())])
        with mock.patch.object(self.ns['subprocess'], 'run', return_value=SimpleNamespace(returncode=0, stdout=(self.target['command'] + '\n').encode())):
            self.assertEqual(reader(self.target), 'identity_changed')

    def test_full_command_comparison_normalizes_only_trailing_ascii_padding(self):
        reader = object.__new__(self.ns['NativeIdentity'])
        target = self.ns['TARGETS'][1]
        reader.metadata = lambda pid: (target['started_at_ms'], os.getuid())
        for text, expected in [('npm test  \n', 'same'), ('npm test\n', 'same'), ('npm test\t\n', 'command_mismatch'), ('npm  test\n', 'command_mismatch'), ('npm test --other\n', 'command_mismatch')]:
            with mock.patch.object(self.ns['subprocess'], 'run', return_value=SimpleNamespace(returncode=0, stdout=text.encode())):
                self.assertEqual(reader(target), expected)

    def test_gone_or_changed_identity_receives_no_signal(self):
        for state in ['gone', 'identity_changed', 'command_mismatch']:
            send = mock.Mock()
            result = self.ns['stop_owned'](self.target, lambda target: state, send)
            send.assert_not_called()
            self.assertEqual(result['outcome'], state)

    def test_term_then_exit_receives_no_kill(self):
        identity = mock.Mock(side_effect=['same', 'gone'])
        send = mock.Mock()
        self.ns['stop_owned'](self.target, identity, send)
        send.assert_called_once_with(54465, signal.SIGTERM)

    def test_pid_reuse_at_kill_boundary_prevents_kill(self):
        now = [0.0]
        identity = lambda target: 'same' if now[0] < 10 else 'identity_changed'
        send = mock.Mock()
        result = self.ns['stop_owned'](self.target, identity, send, sleep=lambda seconds: now.__setitem__(0, now[0] + seconds), clock=lambda: now[0])
        send.assert_called_once_with(54465, signal.SIGTERM)
        self.assertEqual(result['outcome'], 'identity_changed')

    def test_kill_is_bounded_and_requires_same_identity(self):
        now, ended, sent = [0.0], [False], []
        def send(pid, sig):
            sent.append((pid, sig))
            if sig == signal.SIGKILL:
                ended[0] = True
        result = self.ns['stop_owned'](self.target, lambda target: 'gone' if ended[0] else 'same', send, sleep=lambda seconds: now.__setitem__(0, now[0] + seconds), clock=lambda: now[0])
        self.assertEqual(sent, [(54465, signal.SIGTERM), (54465, signal.SIGKILL)])
        self.assertEqual(now[0], 10)
        self.assertEqual(result['outcome'], 'gone')

    def test_other_pid_is_never_accepted(self):
        send = mock.Mock()
        with self.assertRaisesRegex(RuntimeError, 'two fixed'):
            self.ns['stop_owned']({**self.target, 'pid': 123}, lambda target: 'same', send)
        send.assert_not_called()

    def test_pending_or_failed_activation_stops_before_process_access(self):
        for status, present in [('activated', False), ('stopped', True)]:
            with self.subTest(status=status, present=present):
                if self.ns['ACTIVATION'].exists():
                    import shutil
                    shutil.rmtree(self.ns['ACTIVATION'])
                self.recorded_activation(status=status, with_result=present)
                reader = mock.Mock(side_effect=AssertionError('process access must not happen'))
                self.ns['NativeIdentity'] = reader
                with self.assertRaisesRegex(RuntimeError, 'Prior activation'):
                    self.ns['main']()
                reader.assert_not_called()

    def test_completed_receipt_is_verified_without_rerunning_activation(self):
        self.recorded_activation()
        self.ns['NativeIdentity'] = lambda: (lambda target: 'gone')
        with mock.patch.object(self.ns['os'], 'kill') as kill, mock.patch.object(self.ns['subprocess'], 'run') as run:
            self.ns['main']()
            kill.assert_not_called()
            run.assert_not_called()

    def test_fresh_activation_calls_only_untouched_script_then_verifies_receipt(self):
        self.ns['NativeIdentity'] = lambda: (lambda target: 'gone')
        def activate(args):
            self.assertEqual(args, ['/bin/sh', str(self.activator)])
            self.recorded_activation()
            return SimpleNamespace(returncode=0)
        with mock.patch.object(self.ns['os'], 'kill') as kill, mock.patch.object(self.ns['subprocess'], 'run', side_effect=activate) as run:
            self.ns['main']()
            kill.assert_not_called()
            self.assertEqual(run.call_count, 1)

    def test_changed_activation_script_refuses_before_process_access(self):
        self.activator.write_text('changed')
        self.ns['NativeIdentity'] = mock.Mock()
        with self.assertRaisesRegex(RuntimeError, 'script changed'):
            self.ns['main']()
        self.ns['NativeIdentity'].assert_not_called()

    def test_same_birth_with_unmatched_command_blocks_activation_without_signals(self):
        self.ns['NativeIdentity'] = lambda: (lambda target: 'command_mismatch')
        with mock.patch.object(self.ns['os'], 'kill') as kill, mock.patch.object(self.ns['subprocess'], 'run') as run:
            with self.assertRaisesRegex(RuntimeError, 'full command could not be matched'):
                self.ns['main']()
            kill.assert_not_called()
            run.assert_not_called()

if __name__ == '__main__':
    unittest.main()
