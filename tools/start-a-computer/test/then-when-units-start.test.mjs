// tools/start-a-computer/test/then-when-units-start.test.mjs
//
// A row file's `then` runs when the file changed, and also when the apply starts a unit its `then_when_units` names: a policy
// over what those units make. Dec 4 2026: the server's connection-limits file ran only when its own text changed, so four
// logins made by new login units stayed without a connection limit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { thensForStartedUnits } from '../do-work/start-a-computer.mjs';

const LIMITS = ['sh', '-c', 'psql < /etc/example/connection-limits.sql'];
const RELOAD = ['systemctl', 'reload', 'example-site'];
const runs = {
  units: [
    { unit: 'example-postgres.service', files: [
      { path: '/etc/example/connection-limits.sql', text: '-- limits', then: [LIMITS], then_when_units: ['*-login.service'] },
      { path: '/etc/example/site.conf', text: 'x', then: [RELOAD] },
    ] },
    { unit: 'example-a-login.service' },
  ],
};

test('a started unit a pattern names runs the file\'s then; an unmatched unit, or a file with no patterns, does not', () => {
  assert.deepEqual(thensForStartedUnits(runs, ['example-a-login.service']), [LIMITS]);
  assert.deepEqual(thensForStartedUnits(runs, ['example-site.service', 'example-postgres.service']), []);
  assert.deepEqual(thensForStartedUnits(runs, []), []);
});

test('a pattern is the whole unit name, with * for any run of characters and every other character literal', () => {
  const exact = { units: [{ unit: 'u', files: [{ path: '/f', then: [LIMITS], then_when_units: ['a.login.service'] }] }] };
  assert.deepEqual(thensForStartedUnits(exact, ['a.login.service']), [LIMITS]);
  assert.deepEqual(thensForStartedUnits(exact, ['aXlogin.service']), []);
  assert.deepEqual(thensForStartedUnits(exact, ['b-a.login.service']), []);
});
