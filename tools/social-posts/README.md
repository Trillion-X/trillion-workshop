# tools/social-posts/

The person's posts, as their own `post` records: drafted, checked for each place they are going, approved exactly as
reviewed, and set to go at their time. The post and connection tools keep nothing: the person's AI reads the records they
need from a store and hands them in as `records` (`[{ id, type, value }]`), and a change to a post comes back as `keep`
(the whole row), for the AI to store. Only the send reads the post and the connection itself, through the run's records
door (read only), because the person's wake runs it at the post's time with no one to hand them in; it too answers the
post as it ends under `keep`. The snippet and thread-summary rows that only kept, found or removed records are retired into the recipes `workflow:keep-the-persons-snippets` and `workflow:keep-conversation-summaries` (tools/workflows/recipes, each proved on PGlite and a JSON folder); `tool:use-a-snippet` and `tool:read-a-thread-summary` stay as computation over the record handed in. The places are rows (`read-data/post-places.json`); the person's accounts are their own `connection`
records, each naming its connection id, the handle the engine reads that account's held values by. No value a place
signs a request with is ever in a record, a row or this code.

Reaching a place is one tool, not one per place: `tool:send-a-post` and `tool:check-a-connection` take `place` (a place
row's slug) and the engine merges that place's variant over the row's `invoke` (`invoke.by_input`) before anything runs,
so each run is handed only its place's connection kind, held fields and token renewal. The variants are made from the
place rows by `read-data/place-variants.mjs` and a test holds the tool rows to them; a new place is a row. The two
YouTube reads (`tool:list-my-youtube-videos`, `tool:read-youtube-comments`) stay as http rows: they ask YouTube's own
wire (an uploads playlist id, comment threads of one video, a page token) and no second place answers those questions,
and `tools/pull-from-connected-accounts` mounts a vendor-named secret with no token renewal, which a Google access token
that expires hourly needs. Adding a place that answers them is a variant of these rows, not a new tool.

Approval is owned by `tool:approve-a-post` in this package's rows. It requires the complete reviewed snapshot and the
post handed in as a record, and answers the approved post under `keep`. `approved_by` is attribution supplied by the caller; it does not claim
that a person saw or pressed a page. The old native adapter and its historical page-only test are held under
`held-source/`: they wrapped the retired EEAF/HTTP lifecycle, whose imports are absent here, and their page-only
approval rule was rejected. The historical test path remains runnable and imports the current common-owner regression.
The existing keeper receipt in `tools/keep-and-wake-ai-sessions-on-this-computer/moved-from.json` records the exact
Trillion source and held bytes at the original bulk-move commit. The live Trillion owner has since changed; this held
adapter is historical evidence, not a second implementation of the current owner.

## Tools

| Tool | What it does | Records |
|------|--------------|---------|
| `tool:list-post-destinations` | The person's accounts a post can go to, each ready or not and why, and each place they have no account for yet | `connection` records handed in |
| `tool:draft-a-post` | Works out a draft: words, file, destinations, link, time; answers the post to keep under `keep`; changing an approved or scheduled post makes it a draft again. Nothing is posted or stored | `post` and `connection` records handed in |
| `tool:check-a-post` | Whether the post is ready for each place: what each will refuse, and what could not be checked here | `post` and `connection` records handed in |
| `tool:approve-a-post` | Approves only with the complete `approval_values` snapshot from review; changed values are refused. The approved post comes back under `keep`. | `post` record handed in |
| `tool:publish-a-post-now` | Queues an approved post for the current time through the existing post wake and each destination's send row. It returns `scheduled` until those rows record their outcomes; an unknown outcome is not retried automatically. The queued post comes back under `keep`. | `post` and `connection` records handed in |
| `tool:set-a-post-to-go-at-its-time` | An approved post with a time still ahead, ready for every place, becomes `scheduled`. The scheduled post comes back under `keep`. Nothing is sent now | `post` and `connection` records handed in |
| `tool:take-back-a-post` | A scheduled post nothing was sent for becomes a draft again, so its time sends nothing. The draft comes back under `keep` | `post` record handed in |
| `tool:check-a-connection` | Asks a place which account one of the person's connections (`account_id`) signs in as, for the `place` given (the slug of a place row that declares a `check`: youtube, instagram, threads or facebook), with its held value placed only as the request leaves and renewed before it lapses (the place row's `refresh`). Answers what the place answers: id and username or name, and for YouTube the channel id, title and uploads playlist id. Posts nothing | none (http, one variant per place) |
| `tool:list-my-youtube-videos` | Lists the videos of the channel a YouTube connection signs in as, from its uploads playlist (`playlist_id` from the check), with each video's privacy status, unlisted and private included when the sign-in can read the channel. Posts nothing | none (http) |
| `tool:read-youtube-comments` | Reads the top-level comment threads of one video (`video_id`, run once per video) through a YouTube connection (`account_id`), 100 to a page: text, like count, publish time, reply count and the commenter's channel id only (no display name). Posts, rates and moderates nothing | none (http) |
| `tool:read-post-calendar` | The posts between two times, earliest first, each with whether it can still move, and the drafts and approved posts with no time yet | `post` records handed in |
| `tool:see-how-each-post-did` | How each place a post was published to did: that place's own counts (handed in), the visitors its link brought and what they bought (handed in, in tool:break-down-visits-and-sales' shape), joined by exact identity only | `post` records handed in |
| `tool:send-a-post` | Sends an approved post whose time has come to one destination (`place`, the slug of a place row: youtube, tiktok, instagram, facebook, instagram-facebook, threads, linkedin, substack, x, beehiiv or ghost, and `account_id`, an account of that place's connection kind; a place that is not the account's is refused before anything is read or sent) and keeps where it went. The engine hands the run only that account's held values; each reaches only the place's hosts as the request leaves. A destination the post carries as not known is never sent again by itself, and each send hands the place an idempotency key made from the post, the account and the attempt, and the post as it ends comes back under `keep`. A post with a file needs `media_url`, an address the caller made of that file where the person keeps it; the place gets (media_from in its place row) that address (address), the bytes streamed from it (stream), or the bytes as one piece (whole); no address, or an address that answers the file is gone, is refused before anything leaves. The post and its connection are handed in as `records`; it is told the post's `armed_at` by its timed run (`workflow:send-each-post-at-its-time`) and sends nothing once the post no longer carries it. It posts publicly: run it only with the person's yes for that post | none: the rows it reads are handed in, and what it keeps comes back under `keep` |
| (retired) `tool:send-each-post-at-its-time` | Retired into `workflow:send-each-post-at-its-time` (tools/workflows recipes and kits): its minute wake reads the due posts with run-sql in the person's own database and hands each due destination to `tool:send-a-post`, then writes each post back as its answer came. | none: the wake reads through run-sql, not a records door |
| `tool:use-a-snippet` | A snippet's words with the blanks given filled; each blank given no value is left as written and named back in `left_blank`. Fills and counts nothing; never rewrites the words | `snippet` record handed in |
| `tool:read-a-thread-summary` | The summary kept of one conversation, and how many of `message_times` (the conversation's newest message times, handed in) come after what it covers: `newer_messages`, `stale` | `thread-summary` record handed in |

## Files

| File | Purpose |
|------|---------|
| `read-data/records-in.mjs` | `recordsIn(input)`: the records handed in as a read-only door for the readers here, and the rows a call would keep (`keep`); nothing is stored. |
| `read-data/post-shape.mjs` | The one shape of a post: the approval fields, whether it can still change, and the post as every reader sees it. |
| `read-data/posts.mjs` | `listPostDestinations`, `draftAPost`, `checkAPost`, `approveAPost`, `setAPostToGoAtItsTime`, `takeBackAPost`, run by `tools/workflows/do-work/run-a-function.mjs`. |
| `read-data/posts.json` | The record kinds, link tags, limits, ready-check limits and words, the first-contact rule, how a file reaches a place (`media`), the markups a place may take words in (`markup`) and the states a timed send still sends in and the words a send says once its post is no longer set (`at_its_time`). |
| `read-data/post-places.json` | One row per place: the connection vendor that reaches it, how its publisher is filled (held and readable fields), its hosts, its default settings, what it takes (`format`), how the engine renews its access token (`refresh`) and how a connection is asked who it is (`check`). |
| `read-data/place-variants.mjs` | `sendVariants` and `checkVariants`: the by_input variants of `tool:send-a-post` and `tool:check-a-connection` (connection kind, renewal, mounted held fields; or the check request and its one injection) made from the place rows. `node tools/social-posts/read-data/place-variants.mjs --write` rewrites them in `what-this-tool-does-and-how-to-run-it.json`. A new place is a row; no tool id or code names it. |
| `read-data/send-a-post.mjs` | `sendAPost` (its `records` input: the post and the connection; its `keep` output), `publisherFor` and `heldFetch`: one post to one destination through its place's publisher, the held values read from descriptors 4, 5, ... in the order the place's options name them, placed only as a request to the place's own hosts leaves. |
| `read-data/publisher-facebook-page.mjs`, `read-data/publisher-substack.mjs` | Publishers shaped like @opencoredev/social-sdk's for the two places it does not reach (the adapters `facebook-page` and `substack`). |
| `read-data/publisher-requests.mjs` | `requests`: the publisher for a place whose requests are written in its place row (beehiiv and Ghost): each step's address, headers and body as templates of the post's words (as written or in a markup of posts.json), its settings and earlier replies, with what each reply must hold and a read back that must name the post that was made. Nothing in it names a place. |
| `read-data/post-ready.mjs` | `readyFor` and `readyOverall`: one place's ready check and the post's, from the place's `format`. |
| `read-data/post-calendar.mjs` | `readPostCalendar`. |
| `read-data/post-calendar.json` | The longest span one read covers (400 days) and how many unscheduled posts are shown (50). |
| `read-data/post-results.mjs` | `seeHowEachPostDid`, run by the records door's export command: each delivery a post record says was posted (with the place's own post id) becomes one published row; observations, visits and conversions become the join's rows. |
| `read-data/post-performance-attribution.ts` | `readPostPerformanceAttributionRows`, ported from bitfield-packages `packages/content-analytics`: the latest place count linked by the place row or the place's own post id, visits whose `utm_content` is exactly the post id, the place's post id or `post_id::account_id` and names one place only, and conversions of those visitors in the same project. Nothing missing becomes a zero. |
| `read-data/snippets.mjs`, `read-data/snippets.json` | `makeSnippets`: `use`, filling a snippet's blanks over the record handed in (`eeaf`, read only); its record type, blank pattern and words as data. Saving, finding and removing a snippet are the store's job, `workflow:keep-the-persons-snippets` (tools/workflows/recipes). Moved from trillion `src/snippets.mjs` (its save, list and remove went to the store). |
| `read-data/thread-summaries.mjs`, `read-data/thread-summaries.json` | `makeThreadSummaries`: `read`, one conversation's summary and how many of the thread's newer messages come after it, over the record handed in. Keeping and removing a summary are the store's job, `workflow:keep-conversation-summaries` (tools/workflows/recipes). |
| `read-data/drafts-over-door.mjs` | `useASnippet` and `readAThreadSummary`: the two computations over the records handed in as `records`; nothing is read from a store or written. |
| `test/native-post-approval.mjs` | The common-owner approval regression: a named post is accepted with the exact reviewed snapshot and row grant; a changed snapshot is refused; a read-only grant leaves the post a draft. |
| `held-source/` | Byte-preserved evidence for the unsupported native adapter and historical page-only test. The keeper's existing `moved-from.json` records their source and held identities. |
| `what-this-tool-does-and-how-to-run-it.json` | The rows. |
| `test/place-variants.test.mjs`, `test/by-input.mjs` | `what-this-tool-does-and-how-to-run-it.json` holds exactly the variants the place rows make; a place with no check has no check variant; a new place row makes its variants with no code naming it. `by-input.mjs` resolves a variant as the engine does (RFC 7396 merge patch) so the other tests hold what a run is handed. |
| `test/send-a-post.test.mjs` | The sender against a read-only fake records door and a stand-in place: sent once, the held value only in the place's own request and in no record, nothing before its time, not-known kept until resend, a file with no address or a gone one refused before anything leaves, the host guard, each place's variant of the send row mounting the held fields its place signs with in the order the sender reads them, a place named for another place's account refused with nothing written, a place that signs two requests in one run sending the held key on both (each descriptor read once), and a post going at its time: one timed send per destination at its time, none for a post not set, removed or already sent, nothing sent by a timed send the post was taken back, changed or set again since, and the wake's rights equal to its sends'. |
| `test/posts.test.mjs` | The posting rows with the records handed in and no door: destinations, draft, check, approve as reviewed, set for its time with nothing sent, take back, the refusals; and each connection check asks with the value its place signs with, on one of that place's hosts. |
| `test/post-calendar.test.mjs` | The calendar row with the post records handed in: the span, the order, what can move, the refusals. |
| `test/post-results.test.mjs` | The results row with the post records handed in: per-place counts, visits and sales, the shared-token refusal, post_ids, refusals. |
| `test/snippets.test.mjs`, `test/thread-summaries.test.mjs` | `use` and `read` over the record handed in: blanks filled and named, nothing written; fresh and stale summaries with the newer count; a summary or conversation not handed in refused. |
| `test/drafts-over-door.test.mjs` | The two rows run as the container runs them (`tool:use-a-snippet`, `tool:read-a-thread-summary`), each keeping nothing; the five retired rows are gone from `what-this-tool-does-and-how-to-run-it.json`, and no snippet or summary row names a records door method. |
| `test/keep-recipes-proof.test.mjs` | The prove step of `workflow:keep-the-persons-snippets` and `workflow:keep-conversation-summaries` run through the store's own objects on PGlite and on a JSON folder: every expected answer holds and the two stores answer alike. |
| `test/post-performance-attribution.test.ts` | The join's own tests, carried from content-analytics. |
| `web/src/workspace/posts-screen-mount.tsx` | The Posts screen's module entry (`tool:check-a-post`): `mount` is `mountPostsScreen`. |
| `web/src/workspace/calendar-screen-mount.tsx` | The posting calendar's module entry (`tool:read-post-calendar`): `mount` is `mountCalendarScreen`. |
| `web/src/workspace/calendar-screen.tsx` | Posting calendar, the planning view of Posts (entry `calendar`, the screen of the Workshop tool `tool:read-post-calendar`): the person's posts on a month board or week and day hour lanes (shared `ScheduleCalendar`, its header choosing month, week or day, drawn as one record views' `render` view whose id `calendar` takes the place of the Calendar every list is offered, since this screen reads only the span on screen and asks for approval again after a move; with search, a status filter and a List), each at the time it goes out, drafts with no time in the tray. Dragging a post that can still change to a day, an hour or the tray gives it that time or takes it away (`/work/api/posts/draft`); a moved approved or scheduled post is a draft again and a notification offers Approve again (approve, and set again while its time is ahead). Opening a post shows a time field, Move, Take its time away and Approve. Reads only the span on screen (`/work/api/posts/calendar`). Words, views, statuses and tones are `calendar.json`. |
| `web/src/workspace/calendar.json` | DATA for the posting calendar: its bar views (`calendar` and the List) and the month, week and day its calendar header offers (`ScheduleCalendar` views), each post status's words and tone, the hour window, snap and post length, and every sentence it says. |
| `web/src/workspace/posts-screen.tsx` | Posts (entry `posts`, the screen of the Workshop tool `tool:check-a-post`, `records/workshop-publishing-tool-records.json`): every post the person or their AI drafted in the shared record views, in sections by status; each row shows the post's video, picture or sound as its picture (`file-picture.ts`) with a Cards view; opening one shows it beside the list with its words, its file playing in the shared `FilePreview`, link and time, and each place it is going with that place's own words and settings, where its copy is, and that place's ready check in plain words (`src/post-ready.mjs`). Approve and Publish on the post and on each row's menu; a post not ready for every place can be handed to the person's AI (queued job `fix-post`); with no post, the AI is asked to draft one (`draft-post`). Under an opened post is Say about this (`say-about-this.tsx`) about the post (`record` its post_id): a note on its video is kept at the moment playing and reaches every AI as a revision of that draft. The list and an opened post are the person's `post` records read through the records door (`records-door.ts`) and shaped by `src/post-shape.mjs`, as the posts store shapes them; the ready check shows only where an owner answers it. Pressed through `/work/api/posts` (`src/work-posts.mjs`), the routes the AI's post tools call. |
| `web/src/workspace/post-looks.json` | DATA for the Posts screen: each post status's section name and tone in list order, each place's state tone, the presses a post offers (`id` = the verb, `when` = the statuses) and the jobs handed to the AI. |
| `web/src/workspace/new-post.tsx` | Writing a post and choosing where it goes, shared by Posts and the posting calendar. |
| `web/src/workspace/pieces-screen.tsx` | Posts as read from each pursuit's own database (`pieces.json`), with "Waiting on your yes" above it: the rows of every `decisions.sources` table waiting in their waiting status, each with Approve and Skip. Reads and decisions go through `tool:run-sql-in-my-database`, each to the connection a source's `database_suffix` names that holds its table. |
| `web/src/workspace/pieces.json` | DATA for Posts (pieces) and for Waiting on your yes: the pursuits' table and columns, the stage order, and `decisions.sources` (table, id and title columns, status column, `decided_at`, waiting status, Approve and Skip statuses and words, the shown fields). A new row kind that waits on a yes is one source here. |
| `web/src/workspace/decisions.ts` | The pure half of Waiting on your yes: `waitingRowsStatement` and `decideStatement` make the SQL and its parameters from a source's DATA (plain names only, values as parameters, a decision only while the row still waits), and `shownWords` reads a list field. |
| `test/waiting-decisions.test.ts` | The decision statements and DATA, checked as text: plain identifiers only, the waiting-status guard on every decision, Approve and Skip as the same statement with their own status, list fields read as items. |
| `web/src/workspace/pending-changes.ts`, `web/src/workspace/pending-layers.json` | Changes the store has not yet acknowledged, laid over what a screen reads until it has, so a moved post is not snapped back; the layers are the DATA file. |

## Key Types / Functions

| Name | Shape | Role |
|------|-------|------|
| Post record | `{ post_id, status, caption, media?, caption_by_platform, settings_by_platform, destinations: [connection id], link?, scheduled_for?, time_zone?, source?, format_id?, reaches?, deliveries?, created_at, updated_at, approved_at?, armed_at? }` | One post; status is draft, approved, scheduled, posted, failed or partial. |
| Connection record | id `connection:<connection id, URL-encoded>`, value `{ connection_id, vendor, service?, account_label?, plain: { field: text }, held: [field], can_send? }` | One of the person's accounts: its readable fields, and the names (never the values) of the fields its vault holds. |
| Place row | `{ id, platform, label, adapter, connection_vendor, options, account, hosts, media_from, default_settings, format, refresh?, check? }` | Where a post can go and what it takes. |
| Observation | `{ post_id, account_id, metrics: { name: number }, observed_at? }` or `{ platform_post_id, account_id?, metrics }` | One place's own counts for one post, read with that place's tools. |
| Result row | `{ post_id, account_id, title, platform_post_id, url, metrics, observed_at, brought?: { visits?, conversions?, value? }, evidence }` | What one published place did; `brought` holds only what was counted. |
| Snippet record | id `snippet:<saved at>:<10 hex>`, type `snippet`, value `{ snippet_id, title, text, tags, set_at, uses, used_at? }` | Words the person sends again and again; `{name}` in `text` is a blank. |
| Thread summary record | id `thread-summary:<app or ->:<conversation_id>`, type `thread-summary`, value `{ summary_id, app, conversation_id, summary, through_message_id, through_at, set_at }` | An AI's summary of one conversation and the message it covers through. |

## Dependencies

**Depends on:** `tools/workflows` (`do-work/run-a-function.mjs`); `@opencoredev/social-sdk` 0.5.0 (MIT, locked in the Workshop's package-lock.json), packed by the send rows.

## Moved from Trillion

- `src/snippets.mjs`, `src/snippets.json` -> `read-data/snippets.mjs`, `read-data/snippets.json` (byte for byte at the move, then trimmed to the blank filling); `test/snippets.test.mjs` -> `test/snippets.test.mjs`.
- `src/thread-summaries.mjs`, `src/thread-summaries.json` -> `read-data/thread-summaries.mjs`, `read-data/thread-summaries.json` (byte for byte at the move, then trimmed to the read); `test/thread-summaries.test.mjs` -> `test/thread-summaries.test.mjs`.
- Their words still name trillion's AI tools (`list_snippets`, `read_messages`, `save_thread_summary`); here those are the store's recipes `workflow:keep-the-persons-snippets` and `workflow:keep-conversation-summaries`, the messages owner's read, and `tool:read-a-thread-summary` for the reading.
- Trillion's `src/social-posts.mjs` (with `src/social-post-tools.mjs`, `src/work-posts.mjs` and the thread ends wired in `src/person-store.mjs`) still imports its own copies of both until it moves.

## Approved Instagram Trial Reels and covers

The normal draft and approval path carries these options in `settings_by_platform.instagram`:

```json
{
  "trial_params": { "graduation_strategy": "SS_PERFORMANCE" },
  "cover_url": "https://files.example.test/reviewed-reel-cover.jpg"
}
```

`MANUAL` leaves graduation to the native Instagram app. `SS_PERFORMANCE` authorizes Instagram to share a trial with followers if it performs well. Omit `trial_params` for an ordinary Reel. Both the strategy and cover URL are part of the exact approval snapshot; changing either returns the post to draft. They do not depend on the separate legacy `post.format` route and do not add a follow-up story.

The place row's `added_settings` declares the request path and body conditions. The tool sender, account sender and relay path use the same request-setting helper. The first matching media request must be a `REELS` container, or the request is refused before it leaves. Later requests with a different media type are left unchanged. A missing required injection is reported as an unknown outcome, never as a completed trial.

Draft checks and send checks validate the complete trial object, the HTTPS cover address and video media kind. The cover bytes still need their own review: Meta requires a JPEG of at most 8 MB and uses the central 9:16 crop for Reels and central 1:1 crop for a feed share. The sender does not claim an image-byte or crop check from a URL alone. The existing media, approval, connection and outcome-ambiguity gates remain in force.

Source: [Meta IG User Media reference](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media), read December 4, 2026.
