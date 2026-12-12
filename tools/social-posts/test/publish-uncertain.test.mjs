import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publishByFormat } from '../read-data/publish-by-format.mjs';

const options = { auth: { accessToken: 'stand-in-token-not-real', accountId: 'test-account' } };
const media = [{ url: 'https://files.example.test/approved.mp4', kind: 'video' }];
const reply = body => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });

function graphWithLostPublish({ missingId = false, story = false } = {}) {
  const calls = [];
  let containers = 0;
  const send = async (url, init = {}) => {
    const target = new URL(url);
    calls.push({ path: target.pathname, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (target.pathname.endsWith('/media')) return reply({ id: `container-${++containers}` });
    if (target.pathname.endsWith('/media_publish')) {
      if (story && containers === 1) return reply({ id: 'published-main' });
      if (missingId) return reply({});
      throw new Error('The connection was lost after the publish request reached the provider.');
    }
    return reply({ status_code: 'FINISHED' });
  };
  return { calls, send };
}

for (const graduationStrategy of ['MANUAL', 'SS_PERFORMANCE']) {
  const settings = { trial_params: { graduation_strategy: graduationStrategy } };

  test(`a lost main publish response requires readback and retains its container (${graduationStrategy})`, async () => {
    const graph = graphWithLostPublish();
    const outcome = await publishByFormat({ format: 'reel', settings, options, media, send: graph.send, sleep: async () => {} });
    assert.equal(outcome.state, 'unknown');
    assert.equal(outcome.delivery.container_id, 'container-1');
    assert.match(outcome.diagnostic, /read.*back|readback/i);
    assert.equal(graph.calls.filter(call => call.path.endsWith('/media_publish')).length, 1);
  });

  test(`a main publish response without an id retains the container for readback (${graduationStrategy})`, async () => {
    const graph = graphWithLostPublish({ missingId: true });
    const outcome = await publishByFormat({ format: 'reel', settings, options, media, send: graph.send, sleep: async () => {} });
    assert.equal(outcome.state, 'unknown');
    assert.equal(outcome.delivery.container_id, 'container-1');
  });

  test(`a lost cover story publish response preserves the main result and the uncertain story container (${graduationStrategy})`, async () => {
    const graph = graphWithLostPublish({ story: true });
    const outcome = await publishByFormat({ format: 'reel', settings, options, media, cover: 'https://files.example.test/cover.jpg', send: graph.send, sleep: async () => {} });
    assert.equal(outcome.state, 'published');
    assert.equal(outcome.post.postId, 'published-main');
    assert.equal(outcome.delivery.cover_story.state, 'unknown');
    assert.equal(outcome.delivery.cover_story.container_id, 'container-2');
    assert.equal(graph.calls.filter(call => call.path.endsWith('/media_publish')).length, 2);
  });
}
