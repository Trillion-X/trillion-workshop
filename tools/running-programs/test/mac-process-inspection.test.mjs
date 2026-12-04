// The real protected interpreter checks the public kernel layout and malformed-observation refusals.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('group ancestry observations are scoped, preserve identities and refuse incomplete or racing chains', () => {
  const reader = fileURLToPath(new URL('../read-data/mac-process-inspection.py', import.meta.url));
  const script = String.raw`
import importlib.util, sys, unittest
from types import SimpleNamespace
from unittest import mock
spec = importlib.util.spec_from_file_location('process_observer', sys.argv[1])
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)
def info(pid, parent, group, birth=123):
    return SimpleNamespace(pbi_pid=pid, pbi_ppid=parent, pbi_pgid=group,
                           pbi_start_tvsec=1796346123, pbi_start_tvusec=birth)
class Ancestry(unittest.TestCase):
    def setUp(self):
        self.rows = {21:info(21,20,20), 20:info(20,10,20), 10:info(10,1,10)}
    def test_reads_only_chain_and_named_owner_twice(self):
        with mock.patch.object(reader, 'process_info', side_effect=lambda pid:self.rows[pid]) as observed, \
                mock.patch.object(reader, 'kernel_process_bytes', side_effect=AssertionError('no machine scan')):
            rows=reader.group_ancestors(21, [10])
        self.assertEqual([row['pid'] for row in rows], [21,20,10])
        self.assertEqual([call.args[0] for call in observed.call_args_list], [21,20,10,21,20,10])
        self.assertEqual(rows[0]['birth'], [1796346123,123])
        self.assertEqual(rows[0]['started'], reader.process_started(self.rows[21]).strip())
    def test_repeated_named_owner_is_not_read_as_another_chain(self):
        with mock.patch.object(reader, 'process_info', side_effect=lambda pid:self.rows[pid]) as observed:
            rows=reader.group_ancestors(21, [20,21,20])
        self.assertEqual([row['pid'] for row in rows], [21,20])
        self.assertEqual(observed.call_count,4)
    def test_missing_group_cyclic_or_changed_group_refuses(self):
        for rows in [{21:info(21,0,20)}, {21:info(21,22,20),22:info(22,21,20)},
                     {21:info(21,22,20),22:info(22,20,99)}]:
            with self.subTest(rows=rows), mock.patch.object(reader,'process_info',side_effect=lambda pid:rows[pid]):
                with self.assertRaises(RuntimeError): reader.group_ancestors(21)
    def test_reused_pid_changed_parent_and_changed_group_refuse(self):
        for changed in [info(21,20,20,birth=124),info(21,19,20),info(21,20,99)]:
            calls={}
            def observed(pid):
                calls[pid]=calls.get(pid,0)+1
                return changed if pid==21 and calls[pid]>1 else self.rows[pid]
            with self.subTest(changed=changed), mock.patch.object(reader,'process_info',side_effect=observed):
                with self.assertRaises(RuntimeError): reader.group_ancestors(21,[10])
    def test_unreadable_owner_or_incorrect_pid_refuses(self):
        with mock.patch.object(reader,'process_info',side_effect=lambda pid:self.rows[pid]):
            with self.assertRaises(KeyError): reader.group_ancestors(21,[999])
        with mock.patch.object(reader,'process_info',return_value=info(99,20,20)):
            with self.assertRaises(RuntimeError): reader.group_ancestors(21)
    def test_existing_ancestry_bound_never_returns_a_partial_chain(self):
        with mock.patch.object(reader,'process_info',side_effect=lambda pid:info(pid,pid-1,1)):
            with self.assertRaises(RuntimeError): reader.group_ancestors(300)
unittest.main(argv=['group-ancestry-observations'], verbosity=2)
`;
  const result = execFileSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', script, reader], { encoding: 'utf8' });
  assert.equal(result, '');
});

test('birth-qualified group observations preserve captured members and refuse unsupported or malformed layouts', () => {
  const reader = fileURLToPath(new URL('../read-data/mac-process-inspection.py', import.meta.url));
  const script = String.raw`
import importlib.util, os, struct, sys, unittest
from unittest import mock
spec = importlib.util.spec_from_file_location('process_observer', sys.argv[1])
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)
class Groups(unittest.TestCase):
    def setUp(self):
        self.stride = reader.kernel_stride()
        self.raw = reader.kernel_process_bytes(reader.KERN_PROC_PID, os.getpid())
    def test_real_kernel_group_and_birth(self):
        groups = reader.kernel_process_groups(reader.kernel_process_bytes(reader.KERN_PROC_ALL), self.stride)
        self.assertEqual(os.getpgid(os.getpid()), groups[(os.getpid(), tuple(reader.process_birth(os.getpid())))])
    def test_captured_member_needs_no_live_lookup(self):
        raw = bytearray(self.raw)
        struct.pack_into('i', raw, 40, 123456789)
        struct.pack_into('i', raw, 564, 98765)
        original = os.getpgid
        def group(pid):
            if pid != os.getpid():
                raise ProcessLookupError('captured process is gone')
            return original(pid)
        with mock.patch.object(reader.os, 'getpgid', side_effect=group) as lookup:
            groups = reader.kernel_process_groups(raw, self.stride)
        self.assertEqual(groups[(123456789, tuple(reader.process_birth(os.getpid())))], 98765)
        self.assertTrue(all(call.args == (os.getpid(),) for call in lookup.call_args_list))
    def test_partial_duplicate_empty_and_negative_group_refuse(self):
        bad = bytearray(self.raw)
        struct.pack_into('i', bad, 564, -1)
        for raw in [b'', self.raw[:-1], self.raw + self.raw, bad]:
            with self.subTest(length=len(raw)), self.assertRaises(RuntimeError):
                reader.kernel_process_groups(raw, self.stride)
    def test_unsupported_stride_refuses(self):
        with self.assertRaises(RuntimeError):
            reader.kernel_process_groups(self.raw, self.stride - 1)
    def test_live_group_mismatch_refuses(self):
        with mock.patch.object(reader.os, 'getpgid', return_value=os.getpgid(os.getpid()) + 1):
            with self.assertRaises(RuntimeError):
                reader.kernel_process_groups(self.raw, self.stride)
    def test_complete_table_can_grow_within_the_existing_bound(self):
        captured, capacities = self.raw * 2, []
        class Sysctl:
            def __call__(self, mib, count, output, size, ignored, ignored_size):
                if output is None:
                    size._obj.value = len(captured) // 2
                else:
                    capacities.append(size._obj.value)
                    reader.ctypes.memmove(output, captured, len(captured))
                    size._obj.value = len(captured)
                return 0
        from types import SimpleNamespace
        with mock.patch.object(reader.ctypes, 'CDLL', return_value=SimpleNamespace(sysctl=Sysctl())):
            self.assertEqual(captured, reader.kernel_process_bytes(reader.KERN_PROC_ALL))
        self.assertEqual([reader.MAX_KERNEL_SNAPSHOT], capacities)
    def test_complete_table_over_the_existing_bound_still_refuses(self):
        class Sysctl:
            def __call__(self, mib, count, output, size, ignored, ignored_size):
                size._obj.value = len(self_raw) if output is None else reader.MAX_KERNEL_SNAPSHOT + 1
                return 0
        self_raw = self.raw
        from types import SimpleNamespace
        with mock.patch.object(reader.ctypes, 'CDLL', return_value=SimpleNamespace(sysctl=Sysctl())):
            with self.assertRaises(RuntimeError):
                reader.kernel_process_bytes(reader.KERN_PROC_ALL)
unittest.main(argv=['kernel-group-observations'], verbosity=2)
`;
  const result = execFileSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', script, reader], { encoding: 'utf8' });
  assert.equal(result, '');
});
