// tools/research-a-creator-or-topic/do-work/watch-rows.mjs
//
// Purpose
//   The watched_lists rows for the X and Instagram accounts of a creator pulled in, so each new post is read as it arrives
//   (tool:notice-when-something-shows-up, source-rows.mjs). An account is routed by its platform: YouTube is watched by
//   workflow:keep-new-videos-from-a-public-feed; X and Instagram have no feed_url, so they get a row in the shape the
//   active rows already use. Every address, endpoint and shape is DATA in pull-in-a-creator-settings.json `watch`.
//
// Non-negotiable invariants
//   1. Only an account with at least one outlier gets a row (the person, Dec 13 2026: the outliers, and how they decay).
//   2. A row's id is fixed by platform and handle, so keeping it again changes nothing.
//   3. The credential is a placeholder the waiter fills ({credential}); no key is written here.

const handleOf = handle => String(handle).replace(/^@/, '').replace(/^.*\/(?=[^/]+$)/, '');

/** One {table, row} line for each X or Instagram account of `creator` that has an outlier in `judged.outliers`
 *  (each {platform, id}); `items` are the listed posts {platform, account, id}. */
export function watchRows(creator, items, judged, watch) {
  return creator.accounts.filter(account => watch.request[account.platform]).flatMap(account => {
    const mine = items.filter(it => it.platform === account.platform && it.account === account.handle);
    const outliers = judged.outliers.filter(o => o.platform === account.platform && mine.some(it => it.id === o.id));
    if (!outliers.length) return [];
    const handle = handleOf(account.handle);
    const key = `${watch.id_prefix[account.platform]}-${handle.toLowerCase()}`.replace(/[^a-z0-9_-]/g, '-');
    const { endpoint, handle_param: param } = watch.request[account.platform];
    return [{ table: 'watched_lists', row: {
      id: key,
      list_group: watch.list_group,
      is_active: true,
      // An object, not text: the keeper writes it into the table's jsonb column as it is.
      settings: {
        shape: structuredClone(watch.shape[account.platform]), where: key,
        request: { url: `https://treg.to/call/${endpoint}?${param}=${encodeURIComponent(handle)}`, headers: { 'X-Treg-Token': '{credential}' } },
        most_pages: watch.most_pages, list_is_whole: false, look_again_seconds: watch.look_again_seconds,
      },
    } }];
  });
}
