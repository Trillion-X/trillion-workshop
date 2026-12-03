import assert from 'node:assert/strict';
import { test } from 'node:test';
import { audienceMatches, audienceOf } from '../do-work/tour-audience.mjs';

const member = { email: ' First.Member@Example.test ', groups: [' Fundamentals '] };
const other = { email: 'second.member@example.test', groups: ['fundamentals'] };

test('an everyone tour keeps the current legacy shape and requires a signed-in identity', () => {
  for (const audience of [{ kind: 'everyone' }, { everyone: true }]) {
    assert.equal(audienceMatches(audience, member), true);
    assert.equal(audienceMatches(audience, other), true);
    assert.equal(audienceMatches(audience, null), false);
    assert.equal(audienceMatches(audience, { email: 'not an email' }), false);
    assert.deepEqual(audienceOf(audience), { kind: 'everyone' });
  }
});

test('the sign-in identity sees its own tour and cannot see another member’s tour', () => {
  const audience = { kind: 'person', email: ' FIRST.MEMBER@example.test ' };
  assert.deepEqual(audienceOf(audience), { kind: 'person', email: 'first.member@example.test' });
  assert.equal(audienceMatches(audience, member), true);
  assert.equal(audienceMatches(audience, other), false);
  assert.equal(audienceMatches({ kind: 'person', email: 'first.member+extra@example.test' }, member), false);
});

test('a group tour requires both a valid identity and the exact named group', () => {
  const audience = { kind: 'group', group: ' Fundamentals ' };
  assert.deepEqual(audienceOf(audience), { kind: 'group', group: 'Fundamentals' });
  assert.equal(audienceMatches(audience, member), true);
  assert.equal(audienceMatches(audience, other), false);
  assert.equal(audienceMatches(audience, { email: member.email }), false);
  assert.equal(audienceMatches(audience, { groups: ['Fundamentals'] }), false);
});

test('unknown, malformed and conflicting scopes cannot grant access', () => {
  const malformed = [
    null, [], '{}', { everyone: 1 }, { everyone: true, group: 'Fundamentals' },
    { kind: 'everyone', email: other.email }, { kind: 'person', email: member.email, everyone: true },
    { kind: 'group', group: ' ', everyone: true }, { kind: 'group', group: '' },
    { kind: 'person', email: 'someone@@example.test' }, { kind: 'person', email: 'someone else@example.test' },
    { kind: 'unrecognized', email: member.email },
  ];
  for (const scope of malformed) {
    assert.equal(audienceMatches(scope, { ...member, groups: [...member.groups, ''] }), false);
    assert.throws(() => audienceOf(scope), /tour audience/);
  }
});
