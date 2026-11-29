import assert from 'node:assert/strict';
import test from 'node:test';
import { projectPageAddress } from '../web/src/workspace/project-page-address.mjs';

const origin = 'https://app.example.test';

test('the current pane selects the project and preserves the registered route’s other inputs', () => {
  const address = projectPageAddress(origin, '/runs?project_id=old&filter=live#last', 'new&other=wrong');
  assert.equal(address, `${origin}/runs?project_id=new%26other%3Dwrong&filter=live#last`);
});

test('a page cannot carry a project selector off the workspace origin', () => {
  for (const path of ['https://other.example.test/runs', '//other.example.test/runs', '/\\other.example.test/runs', '/\n/other.example.test/runs', 'javascript:alert(1)']) {
    assert.equal(projectPageAddress(origin, path, 'project-a'), null, path);
  }
});

test('a missing pane scope or a document with no HTTP origin cannot mount a project page', () => {
  assert.equal(projectPageAddress(origin, '/runs?project_id=from-the-card', undefined), null);
  assert.equal(projectPageAddress('null', '/runs', 'project-a'), null);
  assert.equal(projectPageAddress('https://', '/runs', 'project-a'), null);
});
