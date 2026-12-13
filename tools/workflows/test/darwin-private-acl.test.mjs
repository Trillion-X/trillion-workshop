import test from 'node:test';
import assert from 'node:assert/strict';
import { DARWIN_PRIVATE_ACL_SWIFT, requireNoDarwinAcl } from '../do-work/correct-a-stored-step-on-this-computer.mjs';

test('fixed source/interpreter and existing fd mapping; no path or private bytes', () => {
  let calls = 0;
  const value = requireNoDarwinAcl(17, (program, args, options) => {
    calls++;
    assert.equal(program, '/usr/bin/swift');
    assert.deepEqual(args, ['-']);
    assert.equal(options.input, DARWIN_PRIVATE_ACL_SWIFT);
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe', 17]);
    assert.equal(options.timeout, 15000);
    assert.equal(options.killSignal, 'SIGKILL');
    assert.equal(options.maxBuffer, 4096);
    assert.equal(options.encoding, 'utf8');
    return 'private-acl-absent\n';
  });
  assert.equal(calls, 1);
  assert.equal(value, undefined);
});

test('invalid descriptor values refuse before interpreter invocation', () => {
  for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3', null, undefined, 9007199254740992]) {
    assert.throws(() => requireNoDarwinAcl(value, () => assert.fail('must not invoke')), /open_descriptor_required/);
  }
});

test('the caller cannot pass an executable, path or source as descriptor', () => {
  for (const value of [{ fd: 3, program: '/tmp/other' }, { source: 'arbitrary source' }, '/tmp/payload.json']) {
    assert.throws(() => requireNoDarwinAcl(value, () => assert.fail('must not invoke')), /open_descriptor_required/);
  }
});

test('present-ACL process exit refuses with a fixed diagnostic', () => {
  assert.throws(() => requireNoDarwinAcl(3, () => { throw Object.assign(new Error('not relayed'), { status: 65 }); }),
    error => error.message === 'private_correction_acl_present' && error.cause === undefined);
});

test('unreadable, missing Swift, timeout and signal all refuse without relaying output', () => {
  const errors = [Object.assign(new Error('private fixture text not relayed'), { status: 70 }),
    Object.assign(new Error('missing'), { code: 'ENOENT' }),
    Object.assign(new Error('timed out'), { code: 'ETIMEDOUT', signal: 'SIGKILL', status: null }),
    Object.assign(new Error('terminated'), { signal: 'SIGTERM', status: null })];
  for (const failure of errors)
    assert.throws(() => requireNoDarwinAcl(3, () => { throw failure; }),
      error => error.message === 'private_correction_acl_inspection_failed' && error.cause === undefined);
});

test('only the exact successful protocol response is admitted', () => {
  for (const response of ['', 'private-acl-absent', 'private-acl-absent\nextra\n', ' private-acl-absent\n',
    'private-acl-present\n', '{"acl":"absent"}', Buffer.from('private-acl-absent\n'), null])
    assert.throws(() => requireNoDarwinAcl(3, () => response), /acl_inspection_failed/);
});

test('native source requires populated metadata before ACL presence', () => {
  const first = DARWIN_PRIVATE_ACL_SWIFT.indexOf('fstatx_np(');
  const query = DARWIN_PRIVATE_ACL_SWIFT.indexOf('filesec_query_property(');
  for (const property of ['FILESEC_OWNER', 'FILESEC_GROUP', 'FILESEC_MODE']) {
    const offset = DARWIN_PRIVATE_ACL_SWIFT.indexOf(property);
    assert.ok(offset > first && offset < query);
  }
  assert.match(DARWIN_PRIVATE_ACL_SWIFT, /owner == snapshot\.st_uid/);
  assert.match(DARWIN_PRIVATE_ACL_SWIFT, /group == snapshot\.st_gid/);
  assert.match(DARWIN_PRIVATE_ACL_SWIFT, /mode == snapshot\.st_mode/);
  assert.match(DARWIN_PRIVATE_ACL_SWIFT, /defer \{ filesec_free\(security\) \}/);
  assert.match(DARWIN_PRIVATE_ACL_SWIFT, /return present == 0 \? 0 : 65/);
  assert.doesNotMatch(DARWIN_PRIVATE_ACL_SWIFT, /acl_get_entry|ENOENT|acl_set|chmod|read\(/);
});
