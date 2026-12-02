// tools/social-posts/test/publisher-substack.test.mjs
// The Substack publisher emails subscribers only when the post says send: true, and refuses a post that does not say
// send at all, before anything is sent (Dec 1 2026: `send !== false` emailed every post that left it out).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { substack } from '../read-data/publisher-substack.mjs';

const PUBLICATION = 'https://example-made-up.substack.com';
const account = { backend: 'default', platform: 'substack', accountId: PUBLICATION };

function standIn() {
  const asked = [];
  const fetch = async (url, init) => {
    asked.push({ url, body: init.body ? JSON.parse(init.body) : null });
    const reply = url.endsWith('/user/profile/self') ? { id: 7 } : url.endsWith('/api/v1/drafts') ? { id: 11 } : { id: 11, slug: 'a-post' };
    return { ok: true, status: 200, text: async () => JSON.stringify(reply) };
  };
  return { asked, publisher: substack({ auth: { session: 'made-up-session' }, publication: PUBLICATION, fetch }) };
}
const target = options => ({ targetIndex: 0, account, content: { text: 'Some words.' }, options: { title: 'A title', ...options } });

test('a post that does not say send is refused before anything is sent', () => {
  for (const options of [{}, { send: null }, { send: 'yes' }, { send: 1 }]) {
    const { asked, publisher } = standIn();
    const issues = publisher.posts.prepareTarget(target(options));
    assert.deepEqual(issues.map(issue => [issue.code, issue.message]), [['options.send', 'say send: true or send: false']], JSON.stringify(options));
    assert.equal(asked.length, 0);
  }
});

test('send true emails subscribers and send false only publishes', async () => {
  for (const send of [true, false]) {
    const { asked, publisher } = standIn();
    assert.deepEqual(publisher.posts.prepareTarget(target({ send })), []);
    const done = await publisher.posts.publishTarget(target({ send }));
    assert.equal(done.state, 'published');
    const publish = asked.find(call => call.url.endsWith('/publish'));
    assert.deepEqual(publish.body, { send, share_automatically: false });
  }
});
