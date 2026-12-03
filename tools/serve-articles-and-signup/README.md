# tools/serve-articles-and-signup/

Articles and a double opt-in newsletter signup for one pursuit's site, drawn at request time from that pursuit's own Postgres rows (`articles`, `subscribers`). One module serves any Node site: the site's server hands its article and signup routes to `createSite(...).handle(request)` and everything else to its own program. The module holds no database login and no mail key; the caller passes `db` and `mail`.

## Files

| File | Purpose |
|------|---------|
| `do-work/article-pages.mjs` | The one articles interface every site with articles draws with (a site with its own server, such as a Cloudflare Worker, and every pursuit's site through `pursuit-site.mjs`): `articleIndexParts` (the site's heading and lead, shelf filters, picture cards, the sign-up offer) and `articlePageParts` (title, lead, byline, body with dead article links as words, contents rail, share row, then the short version, sources, questions, sign-up offer, related articles and course card in the site's `order`, with a site's own blocks by name), as the `article` and `blocks` document-page draws. Related articles are a row's own `related` slug list, else the nearest four by `meaning` (an embedding), drawn as picture cards (`articleCard`, the same card the index draws) from each article's own row. Pure: no database, network, clock or markup; every word is the site's `words`. Also `articleCard`, `signupBlock`, `articleShelves`, `relatedArticles`, `withoutDeadLinks`, `readingMinutes`, `bylineOf`, `dateLabel`. |
| `do-work/pursuit-site.mjs` | `createSite({ db, mail, origin, brand, secret, signupText, words, header, footer, icons, order, coursePath, locale, signupTags, sourceTags, layout, stylesheets, themeAttributes, tokens, author, now, draw })`: `handle(request)` answers `GET`/`HEAD` on `/articles` (`?shelf=` narrows it), `/articles/<slug>`, `/articles/rss.xml`, and `POST /subscribe`, `GET /subscribe/confirm`, `GET|POST /unsubscribe`; it returns null for any other path. Drafts answer only with `previewToken(slug)`. |
| `do-work/subscriber-audience.mjs` | The shared subscriber tag normalization and one-click link signer; `newsletterAudience` filters a page by confirmed state and tag selectors. |
| `do-work/prepare-audience.mjs`, `what-this-tool-does-and-how-to-run-it.json` | `tool:prepare-a-newsletter-audience`: the link key is mounted on descriptor 3 by its vault name; no database is opened and nothing is sent. |
| `test/` | Article rendering and routes; signup tags and consent; suppression races; confirmation; plain and one-click unsubscribe, replays and bad tokens; audience filtering and isolated site keys. |

## How a page is drawn

A site that passes `layout` gets its bare markup inside its layout (see below). Otherwise every page is drawn by the document-page part (`tools/ui/show/document-page`): the index and an article are the parts `article-pages.mjs` maps from the site's rows, and a page that is not an article carries its heading as its `article` title.

- A row is read as an article this way: `sections` (stored as `{ heading, paragraphs: [{ text } | { items } | { quote }] }`) are its body when present, else `body_markdown`; `category` is the byline's first fact and the index shelf it sits on; `image` (else `picture`) is its card's picture; `related` (slugs, or `{ slug }` objects) are the articles read next, each drawn from that article's own row (a stored copy of its title or words is never shown), none when it names none; a source's `preview` (a cite's preview data) rides on its item under its anchor `source-<n>` for an inline cite marker; `short_version` (lines or `{ text }`), `sources` (`{ n, title, label, excerpt, href }`) and `questions` (`{ question, answer }`) are their blocks; `course_slug` names a row of `courses` (`slug`, `title`), drawn as a card linking `coursePath/<slug>` (default `/courses`) under the row's `course_cta`.
- `words`: every word a reader sees, the site's own. The pages besides the index and articles need `index_title`, `not_found`, `signup_refused`, `signup_too_many`, `signup_send_failed`, `check_inbox`, `check_inbox_text`, `back_label`, `already_subscribed`, `link_expired`, `link_expired_text`, `subscribed`, `subscribed_text`, `unsubscribe_invalid`, `unsubscribed`; a site that leaves one out is refused when it is made. The index and articles read `index_lead`, `index_description`, `all_label`, `shelves_label`, `byline_prefix`, `reading_time` (`'{minutes} min read'`), `related_heading`, `questions_heading`, `short_version_heading`, `sources_heading`, `course_heading`, `contents_label`; one left out leaves its piece out.
- `signupText`: the sign-up form's words (`heading`, `markdown`, `email_label`, `email_placeholder`, `submit_label`, `note`, `trap_field`, `trap_label`) and the confirmation mail's (`confirm: { subject, body, button }`). An optional `offer` (`{ heading, markdown, gets: [words], button }`) makes the same block a lead magnet (free lessons, a checklist): its heading, what the reader gets as a list and its button replace the newsletter's; the form, its note and the double opt-in stay the same. `note` is the consent wording kept with each signup. A signup whose `trap_field` is filled is answered as any signup is, and nothing is kept or sent.
- `icons`: the site's icon links (`[{ rel, type, href }]`), written in the page head.
- `header` (`{ brand, nav, icons }`, the same nav DATA the site's React SiteNav reads; default: the brand's name linking home) and `footer` (`{ links, columns, lines }`): the site's own frame.
- `order`: the blocks after an article, by name (default `short-version`, `sources`, `questions`, `signup`, `related`, `course`).
- The article follows the page's content width, the same as the header and the hero. document-page writes the body and leaves its head facts empty, and `withSearchHead` (`tools/publish-content-for-discovery/do-work/site-search-head.mjs`) replaces them with the one search head: title, description, canonical, robots, Open Graph, Twitter card and JSON-LD. The index carries its own address as canonical; the other pages that are not articles (signup and confirmation pages, not found) are `noindex, nofollow` with their own address as canonical.

- `stylesheets`: the site's stylesheet addresses (`/...` or https), linked in the page head.
- `themeAttributes`: `data-*` attributes on the `<html>` element, such as `{ 'data-theme': 'paper' }`.
- `tokens`: the site's names for the role tokens document-page reads. `{ 'button-bg': 'button-primary-bg' }` writes `--button-bg` as an alias of the site's `--button-primary-bg`. Names only are written; a colour value never is. A name that is not lower-case words with dashes is refused when the site is made.
- `layout`: still accepted. A site that passes `layout({ title, description, body })` keeps its own page parts: its layout wraps the bare markup of every page the module draws (signup, confirmation, unsubscribe, not found, and the index and articles when there is no `draw`), so its consent bar and parts stay on them. New callers prefer `stylesheets`, `themeAttributes` and `tokens`; those apply to the document-page pages only, so a layout site keeps its styles in its layout. A site that passes `layout` today keeps it unchanged. To move a layout site to document-page's look, it passes `stylesheets`, `themeAttributes` and `tokens`, for example `tokens: { 'button-bg': 'button-primary-bg' }` where its stylesheet names the button background `--button-primary-bg`.
- `draw`: a site's own draw hooks (`index(rows)`, `article(row, { preview })`), which answer the whole page themselves. The module's own drawing is not used then.

## Subscriber tags and sends

The site's own DATA supplies `signupTags` (tags on every signup) and `sourceTags` (path to tag arrays, such as `{ '/guide': ['guide'] }`). Only these declared tags are trusted; tags in a submitted form are ignored. Existing tags are kept, normalized and deduplicated. A confirmed signup may gain tags without another confirmation email; an unsubscribed address must confirm a deliberate re-opt-in. Suppressed, bounced, complained and unknown states cannot be reactivated by the signup route. The subscribers table must have a unique email key; a concurrent insert sends no second confirmation, and every state-changing update compares the state it read.

`tool:prepare-a-newsletter-audience` takes a bounded page of subscriber rows, the site's origin, its held link key's name, and optional `required_tags` / `excluded_tags`. It returns only confirmed matches, each with the same unsubscribe link the site accepts. No database is read and no mail is sent. A newsletter workflow claims each issue/recipient in the pursuit's send table before calling the existing email sender, and uses the link in its footer and one-click headers. A claim is never silently retried after an unknown dispatch outcome. Signup, confirmation and unsubscribe retain their first valid transition; a concurrent suppression cannot be lowered.

## Vendoring

A site that vendors this module copies the same relative paths the Workshop has, so the imports resolve: `do-work/pursuit-site.mjs` and `do-work/subscriber-audience.mjs` with `../../publish-content-for-discovery/do-work/site-search-head.mjs`, `../../ui/show/document-page/`, and the document-page closure: `ui/show/server-rendered-page/escape-html.mjs`, `ui/show/share-row/` (`share-row-html.mjs`, `share-row.json`), `ui/show/site-nav/site-nav-look.mjs`, `ui/show/layer-diagram/` (`layer-diagram.mjs`, `graph-contract.mjs`, `graph-contract.json`), `ui/show/safe-error-card/sanitize-error-text.ts`, and `live-namespace/do-work/blake3.mjs`. The site also installs `@noble/hashes` (a dependency of blake3 and the graph contract). The `.ts` file needs a Node that strips types, or a bundler.

## As a site's act

A site's action rows run `tool:keep-a-newsletter-signup` as the site's share, never as its owner: they give `database` and `use`
(the site's declared use), so the computer opens the database with its writer login under that use, and the run's one transaction
claims it first. That login holds only the column rights `read-data/writer-rights.json` names, which the database's owner gives it
with the role recipe `may-write-named-columns-under-a-use`. The link key (`secret`, its vault name) is opened for a share only when
the site's grant lists that very name (its mount is marked `share_by_listing`). Links already sent keep working: the confirm and
unsubscribe digests are the same keyed digests the module's routes make.

## Known gaps

- Real database and mail round-trips are not proven by this folder's tests; they are proven on the site (see the lane record).
- A row with no description is described by its body's first sentence (headings left out), cut at about 155 characters on a word boundary; its title only when the body is empty.
- Article bodies render as markdown (headings, emphasis, lists, links) through document-page. A layout site's article bodies keep the bare markup they had (paragraphs, headings, same-site or https links).
- Confirmation and unsubscribe tokens use HMAC-SHA256 (node:crypto) rather than BLAKE3, because this module must run without installed packages. Not a content identity.
- A Cloudflare Worker site draws its index and articles with `article-pages.mjs` and keeps only what is its own (reading its rows, picture addresses, head and structured data, feed, sitemap, answer-engine text); its signup and mail routes still run on the Worker.
- An article's own picture is drawn on its index card and in its share tags, not above its body: document-page's article has no picture of its own yet.
