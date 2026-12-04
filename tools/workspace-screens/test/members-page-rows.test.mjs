// tools/workspace-screens/test/members-page-rows.test.mjs
//
// Members-page rows name screens and take only the host values they declare.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screenInputOf, screenKeyOf, startRowsOf, surfaceKeyOf, tourDefinitionsOf } from '../web/members-page/rows.mjs';

test('a screen module is keyed by its package and its file name, the key a row names', () => {
  assert.equal(screenKeyOf('lessons-and-learning-paths', 'web/course-lesson-screen-mount.tsx'), 'lessons-and-learning-paths/course-lesson-screen-mount');
  assert.equal(screenKeyOf('take-payments', '/x/web/src/workspace/billing-screen-mount.tsx'), 'take-payments/billing-screen-mount');
});

test('a sidebar row names its screen by its package_entry', () => {
  const row = { payload: { package_entry: { package_name: 'take-payments', entry_name: 'billing-screen-mount' } } };
  assert.equal(surfaceKeyOf(row), 'take-payments/billing-screen-mount');
});

test('a row takes only the host values its host_input names, and nothing else reaches the screen', () => {
  const host = { subject_email: 'a@example.test', subscription_id: 'sub_1', secret: 'x' };
  assert.deepEqual(screenInputOf({ host_input: ['subject_email'], video_field: 'video_url' }, host), { subject_email: 'a@example.test', video_field: 'video_url' });
  assert.deepEqual(screenInputOf({ host_input: ['missing'] }, host), {});
  assert.deepEqual(screenInputOf(undefined, host), {});
});

test('a page whose host answers no tour records gets no tour, so no tour host is mounted', () => {
  for (const none of [undefined, null, {}, [], { definitions: [] }, 'own-tours', [{ kind: 'something-else', id: 'x' }], [{ kind: 'walkthrough-definition' }]]) {
    assert.deepEqual(tourDefinitionsOf(none), []);
  }
});

test('the person\'s own tours are taken as records or as { payload } entries', () => {
  const tour = { kind: 'walkthrough-definition', id: 'own-tour:a', entry_step: 'one', steps: [], triggers: [] };
  assert.deepEqual(tourDefinitionsOf([tour]), [tour]);
  assert.deepEqual(tourDefinitionsOf([{ payload: tour }]), [tour]);
  assert.deepEqual(tourDefinitionsOf({ definitions: [tour] }), [tour]);
});

test('a link opens the page on the row its ?open= names, ahead of the host start rows, and the start stays the fallback', () => {
  assert.deepEqual(startRowsOf('?open=lesson%3Ac%3Al1', ['home']), ['lesson:c:l1', 'home']);
  assert.deepEqual(startRowsOf('', ['home']), ['home']);
  assert.deepEqual(startRowsOf('?open=home', ['home']), ['home']);
  assert.deepEqual(startRowsOf('?other=1'), []);
});
