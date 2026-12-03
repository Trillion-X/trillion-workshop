// tools/publish-articles/do-work/composio-youtube-comments.mjs
//
// PURPOSE
//   Read the public comment threads of one YouTube channel through a Composio connection (tool:run-a-composio-action, whose
//   key stays in the vault) and answer them in the one shape read-new-comments.mjs gives every source:
//   { source, platform, id, url, words, likes, at, author_is_creator, adult, place }. A channel's public comments can be read
//   with any connected YouTube account, so the source names the account to run as, not the channel's owner.
//
// USE
//   A source row: { id, platform: "YouTube", composio: { account_id: "ca_...", user_id, channel_id: "UC..." , pages?: 1 } }.
//   readComposioChannelComments(source, ask) where ask(input) answers tool:run-a-composio-action's result
//   ({ data: { items, nextPageToken? } }) or throws. read-new-comments.mjs passes the CLI call.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Public comments only; the action is a read (commentThreads.list through the proxy), nothing is posted, held or changed.
//   2. Words are the commenter's own text exactly (textOriginal); the channel's own comments are marked author_is_creator, never dropped.
//   3. No key, account secret or owner login is read or printed here.
// The read is YouTube's own commentThreads.list, sent by Composio with the account's sign-in (proxy), because the account's
// Composio tool list does not carry a comment-thread tool on every project.
const ENDPOINT = 'https://www.googleapis.com/youtube/v3/commentThreads';
const MAX_PAGES = 5;

export function itemsOfThreads(source, channelId, threads) {
  return (threads ?? []).map(thread => {
    const c = thread.snippet?.topLevelComment?.snippet ?? {};
    const id = String(thread.snippet?.topLevelComment?.id ?? thread.id);
    const videoUrl = `https://www.youtube.com/watch?v=${thread.snippet?.videoId ?? c.videoId}`;
    return {
      source: source.id, platform: 'YouTube', id, url: `${videoUrl}&lc=${id}`,
      words: String(c.textOriginal ?? c.textDisplay ?? ''), likes: Number(c.likeCount ?? 0), at: c.publishedAt ? new Date(c.publishedAt).toISOString() : null,
      author_is_creator: c.authorChannelId?.value === channelId, adult: false, place: videoUrl,
    };
  });
}

export async function readComposioChannelComments(source, ask) {
  const { account_id: accountId, user_id: userId, channel_id: channelId } = source.composio ?? {};
  if (!accountId || !channelId) return { error: 'a Composio source names account_id and channel_id' };
  const pages = Math.min(Number(source.composio.pages ?? 1), MAX_PAGES);
  const threads = [];
  let pageToken;
  for (let i = 0; i < pages; i += 1) {
    let answer;
    try {
      const query = { part: 'snippet', allThreadsRelatedToChannelId: channelId, order: 'time', maxResults: '100', textFormat: 'plainText', ...(pageToken ? { pageToken } : {}) };
      answer = await ask({ account_id: accountId, ...(userId ? { user_id: userId } : {}),
        proxy: { endpoint: ENDPOINT, method: 'GET', parameters: Object.entries(query).map(([name, value]) => ({ name, value, type: 'query' })) } });
    } catch (error) { return { error: String(error.message ?? error).slice(0, 300), items: itemsOfThreads(source, channelId, threads) }; }
    // The tool answers {result: {account_id, data}} through the container and {data} when called directly.
    const body = answer?.result ?? answer ?? {};
    const data = body.data?.items ? body.data : body.data?.data ?? {};
    threads.push(...(data.items ?? []));
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return { items: itemsOfThreads(source, channelId, threads) };
}
