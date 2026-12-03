import test from 'node:test';
import assert from 'node:assert/strict';
import { readComposioChannelComments } from '../do-work/composio-youtube-comments.mjs';

const source = { id: 'youtube-channel-a', platform: 'YouTube', composio: { account_id: 'an-account', user_id: 'u1', channel_id: 'UCchan', pages: 2 } };
const thread = (id, text, by = 'UCother') => ({ id, snippet: { videoId: 'vid1', topLevelComment: { id, snippet: { textOriginal: text, likeCount: 3, publishedAt: '2026-12-01T10:00:00Z', authorChannelId: { value: by } } } } });

test('reads a channel through the read action and answers the shared item shape', async () => {
  const calls = [];
  const ask = async input => { calls.push(input); return { data: { items: [thread('c1', 'How do I stop rushing my serve?')] } }; };
  const out = await readComposioChannelComments(source, ask);
  assert.equal(calls[0].proxy.endpoint, 'https://www.googleapis.com/youtube/v3/commentThreads');
  assert.equal(calls[0].proxy.method, 'GET');
  assert.deepEqual(calls[0].proxy.parameters.find(p => p.name === 'allThreadsRelatedToChannelId'), { name: 'allThreadsRelatedToChannelId', value: 'UCchan', type: 'query' });
  assert.deepEqual(out.items[0], { source: 'youtube-channel-a', platform: 'YouTube', id: 'c1', url: 'https://www.youtube.com/watch?v=vid1&lc=c1', words: 'How do I stop rushing my serve?', likes: 3, at: '2026-12-01T10:00:00.000Z', author_is_creator: false, adult: false, place: 'https://www.youtube.com/watch?v=vid1' });
});

test('follows the page token up to pages and marks the channel own comments', async () => {
  let n = 0;
  const ask = async () => (n++ === 0 ? { data: { items: [thread('c1', 'q one')], nextPageToken: 'T' } } : { data: { items: [thread('c2', 'thanks', 'UCchan')] } });
  const out = await readComposioChannelComments(source, ask);
  assert.equal(n, 2);
  assert.deepEqual(out.items.map(i => [i.id, i.author_is_creator]), [['c1', false], ['c2', true]]);
});

test('reads the container\'s wrapped answer {result: {data}}', async () => {
  const out = await readComposioChannelComments(source, async () => ({ exit_code: 0, result: { account_id: 'an-account', data: { items: [thread('c9', 'wrapped')] } } }));
  assert.equal(out.items[0].id, 'c9');
});

test('an empty channel reads zero items without error', async () => {
  const out = await readComposioChannelComments(source, async () => ({ data: { items: [] } }));
  assert.deepEqual(out, { items: [] });
});

test('a failed read is reported, a source without an account or channel is refused', async () => {
  const out = await readComposioChannelComments(source, async () => { throw new Error('Composio could not run it'); });
  assert.match(out.error, /could not run/);
  assert.match((await readComposioChannelComments({ id: 'x', composio: {} }, async () => ({}))).error, /account_id and channel_id/);
});
