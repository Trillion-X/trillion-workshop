# tools/check-every-screen-at-every-width/

One headless check both Trillion deploys run before going live: every screen, in every width and every way a person may have their device set, is opened and every piece of text a person can see is read. `scripts/deploy-worker.mjs` runs it on the app's own Worker; trillion-site's `scripts/check-screens.mjs` (deployed through `source-build-lock.json`, which carries this part) runs the same engine on its built pages.

## Files

| File | Purpose |
|------|---------|
| `check-screens.mjs` | The engine: `runMatrix`, `summarise`, `openOrigin`, `openExtension` and a command line (`node check-screens.mjs --origin URL --screens FILE`). Opens each screen row at each width in each mode in its own browser context (a pool of `pool` at a time), waits for the fonts and the network, scrolls the page window by window, reads the text, and judges it. |
| `in-page.mjs` | What runs inside the page (`readPageFacts`, `readWindow`) and inside a plain decoder page (`samplePixels`): reads, never judges. |
| `views.json` | DATA: the widths (phone 390x844 with no sideways scroll, tablet 820x1180, desktop 1440x900), the modes (light, dark, forced colours, Dark Reader, a real extension), the thresholds, the pool and the timings. |
| `allowlist.json` | Failures proven to be false positives, each with its reason (empty is the goal), and looks the person decided (a row with `decided`): those failures are reported in the run and its report and never refuse a deploy. |
| `vendor/darkreader.js`, `vendor/LICENSE` | Dark Reader 4.9.133 (MIT), taken unchanged from `npm pack darkreader`; injected with an init script and enabled with the options the mode row names. |
| `part.json` | The files code outside this part may import. |
| `one-nav.mjs` | `readFrame()` (runs in the page: the site nav's height, logo box, Menu toggle box, position, transition and markup, and the site footer's ground, width, column grid, heading and link type and markup) and `judgeOneFrame(pages)` (holds every page's frame to the first page's at the same width: `nav-missing`, `nav-height`, `nav-logo`, `nav-toggle`, `nav-markup`, `nav-moves` when the nav is not sticky or fixed or carries a transition, `nav-ground` when the nav's painted ground stops short of either edge of the window (a rounded island the look asks for with `--site-nav-island-radius` passes), `footer-missing`, `footer-look`, `footer-markup`); `checkOneSiteFrame({ origin, paths, widths })` (widths 1440, 1920 and 390 unless named) is `tool:check-one-site-frame` ({ passed, findings: [{ path, width, check, against, says }] }), and `node one-nav.mjs --origin URL PATH...` exits 1 on a finding. The live review gate's frame-sameness check. |
| `check-given-pages.mjs` | `checkGivenPages({ screens, widths, modes, allowlist, pool })`: `runMatrix` over pages given as HTML, each answered inside the browser at its route on a made-up origin, every other request aborted (what `what-this-tool-does-and-how-to-run-it.json` runs) |
| `what-this-tool-does-and-how-to-run-it.json` | The rows `tool:check-given-pages-at-every-width` and `tool:check-live-screens`, with a sample whose made-up notice page has one faint line that fails contrast |
| `check-live-screens.mjs` | `checkLiveScreens({ pages, views, until, window })`: each live page opened at its own address the way a phone or computer opens it, one cold load per view in its own browser context (the phone slowed as `live-screens.json` says). It measures when the screen first paints, shows anything (`blank_ms`), is usable (`usable_ms`: the ready selector visible and the main thread idle), its longest task, console errors and failed requests, keeps a picture of each screen in the person's Files, and reports taps as worked or not. A page's `measures` (`{ boxes: [{ name, css }], colours: css }`) reads, after the picture, the view's width and the page's scroll width, each named box's first visible elements (left and width of the border box and of the content box) and every distinct computed colour the visible elements under `colours` draw with (text colour where an element has its own text, a background that is not fully transparent, each drawn border side), each with its sRGB value read back through a canvas. A page's `reach` (taps and waits: sidebar links) runs after load and sign-in, and the screen's usable time is then measured from its last reach tap. Two rows run it: `tool:check-live-screens` holds no key and takes no sign-in, so it reaches any public address; `tool:check-live-screens-signed-in` mounts the vault's `proof-sessions` on descriptor 4 and a page's `sign_in: { kind: 'held-session' }` takes its own origin's cookies from it (`held-session.mjs`), so no cookie is ever an input or a step answer. It judges nothing. |
| `judge-live-measures.mjs` | `judgeLiveMeasures(screens, look, bar)` (the row `tool:judge-live-screens-against-a-look` runs `judgeLiveScreens({ screens, look, bar })`; and `node judge-live-measures.mjs SCREENS LOOK BAR`): holds the live check's `measures` to a bar and a look given as DATA and names each failure: `same-column` (two named boxes, such as an article's header and body, differ in content left or content width by more than `tolerance_px`), `sideways-scroll` (in a view the bar names, the page is wider than its window), `colour` (a drawn colour is no colour the look's rows write and no mix of two of them; colours are compared premultiplied, the space `color-mix()` interpolates in, with transparent counted as a colour, so a token at any alpha passes), and `not-measured` (a view, box or measure missing is a failure, never a pass). `workflow:review-a-live-article` runs it on an article's live page with the pursuit's `site_look` rows. |
| `held-session.mjs` | `readHeldSessions()` / `sessionFor(sessions, url)`: the proof account's cookies, JSON keyed by origin, read from descriptor 4 only; a refusal names the origin, never a cookie. `heldSessionExpiries({ accounts })` (`tool:read-when-the-proof-session-ends`) answers each origin's `expires_at` and `days_left` and no cookie, and `renew` when any origin of a given account has no session or one ending within its `renew_when_days_left`, for the workflow that has the session minted again before it ends. |
| `proof-session-mint.mjs` | Mints the proof sessions again, in the three runs of `workflow:keep-the-proof-sessions-signed-in` (the key-host rule keeps the mailbox key and the sites apart): `askForSignInCodes` (`tool:ask-the-proof-accounts-for-sign-in-codes`, no key) asks each site to send its proof account a code; `keepSignInCodes` (`tool:keep-the-proof-accounts-sign-in-codes`, `agentmail-api-key` on descriptor 4) reads the codes from the proof inboxes and puts them as the vault value `proof-sign-in-code`; `signInWithKeptCodes` (`tool:sign-the-proof-accounts-in-with-their-kept-codes`, the code on 4 and `proof-sessions` on 5) exchanges each code, keeps a session only when the site's get-session names the proof account, puts the merged `proof-sessions` and marks the code spent. A run's put names only an existing value with the accounts' hosts (trillion-rust `src/secrets/secret-routes.json`). No code or cookie value is ever in an input or answer. The tool keeps no list of accounts: each run is given `accounts` (`{ origin, email, same_sign_in_at?, renew_when_days_left? }` each, checked by `proofAccounts` in `held-session.mjs`). A person with no database names them in the input; an owner who keeps them as rows hands them in (the managed deployment's `workflow:keep-the-proof-sessions-signed-in` reads its `proof_account` rows through its `where_each_kind_lives` map). A code is asked once per account: a `same_sign_in_at` origin gets the account's session for its own host, kept only when that origin's own get-session names the account (`originsOf`). |
| `email-code.mjs` | `emailCodeSession({ origin, email })`: the site's emailed sign-in code, read from the test inbox (AgentMail's MCP `list_threads` on trillion@agentmail.to, with the key the row mounts on descriptor 4 as `agentmail-api-key`), polled for 30 s every 5 s, then exchanged for the session cookies. The code and the cookies are never printed, logged or put in an answer; a refusal names its status only. Since the live check was split (Nov 21 2026) no check asks a code per run (that spent the person's code allowance); `proof-session-mint.mjs` uses its code reader and sign-in exchange to mint the proof session again when it nears its end. |
| `live-screens.json` | DATA: the phone's throttle (CPU rate, latency, download and upload kilobits), the usable idle time, the timings, and the inline picture size limit. |
| `window-picture.mjs`, `list-windows.py` | `windowPicture({ owner, name, keep })`: the Trillion app's main window on this Mac, captured by its window id (`screencapture -x -o -l`). Passive: nothing is clicked, typed or raised. The window list comes from the window server through `list-windows.py`, which reads only. |
| `kits/check-live-screens.json` | The kit for `tool:check-live-screens`: what to say, and what comes back. |

## Probes

Each reads every visible text node (not hidden, not `aria-hidden`, not zero-size, not transparent, not clipped away); a failure is `{ screen, width, mode, probe, selector, text, detail }`.

| Probe | Fails when |
|-------|-----------|
| `contrast` | The text is under WCAG AA (4.5, or 3 for text of 24px or more, or 18.66px or more at bold) against the colour really behind it: the ancestor backgrounds composited with their alpha and opacity, or, where the text sits over a background image, gradient, backdrop filter or blend, is SVG, or has a halo, the picture itself (the ground is the commonest colour just outside the text box and the ink the brightest pixel inside it). |
| `font` | Glyphs are drawn by a platform font (DevTools `CSS.getPlatformFontsForNode`) that the screen row does not declare in `fonts` (nor emoji, in `always_allowed_fonts`). Text whose whole `font-family` is system names (`ui-monospace`, `system-ui`, generics: `system_font_names`) asks for the platform's own font and never counts as a fallback. |
| `overflow` | Text is cut by an ancestor or its own box with `overflow: hidden/clip` and no ellipsis or line-clamp, or a text box is partly outside the window sideways. A nearer ancestor that ends the line with an ellipsis also counts for the ancestors outside it. |
| `horizontal-scroll` | At a width flagged `no_horizontal_scroll` the page is wider than the window. |
| `decided-colour` | Text on or in a colour the person decided for their look (`views.json` `decided_colours`) still misses that colour's own bar (the thread red's white semibold words are judged at 3:1). Reported in the run and its report, never a refusal: the check never makes anyone change a decided look value. |
| `control_name` | A DATA-selected rendered control has an empty Chromium-computed accessible name, or its accessibility-tree evidence is unavailable, ambiguous, or changed around measurement. The shared page-craft measure reads the top-level document in the release matrix and joins Chromium nodes to current DOM controls by a class-free structural identity path. It compares node identity, role, name, visibility and availability before and after measurement; geometry-only movement and proven-hidden control additions or removals do not invalidate the name evidence. |
| `open` | A screen did not open (a screen that does not open is a failure, never a skip). |

## How a run is kept fast

- One load of a screen at a width serves every mode that is only media emulation (`apply: "live"`): light, dark, forced colours and, after them, Dark Reader switched on in the already-open page. Only a mode that needs its own load (an init script, the real extension) loads again.
- A page is read when it has drawn (two animation frames) and its requests have been quiet for `quiet_ms`, not after fixed waits. Text well below the window is read when the scroll reaches it; text half inside a scroller (an edge that fades or cuts it) is first scrolled to the middle of it.
- Font queries are asked once per distinct font setting per page load (`fontKey`) over one held DevTools session.
- The shared check reports seconds per phase (`report.timing`, printed by `summarise`) so a slow phase shows where it is.
- A host that serves the pages from a Worker can answer the long-lived files (immutable chunks, `/workspace/named/*`) from disk or a cache: a routed Playwright context has no HTTP cache, so each page would otherwise fetch hundreds of them through the Worker (`cacheStatic` in `scripts/worker-in-browser.mjs`).

## Screens files

A deploy's `scripts/screen-matrix-screens.json` holds `{ defaults: { fonts, ready }, screens: [{ id, route, fonts?, ready?, steps?, widths?, modes? }] }`. `ready` is `{ selector, state?, gone? }`: what must be on the page (visible unless `state` says attached), and what must be gone from it, before it is read. `settings` overrides `views.json` fields (`pool`, `open_within_ms`) for pages that need them.

## Real extension

`--extension DIR` (command line) or `extension` (`runMatrix`) adds the `darkreader-extension` mode: persistent headless contexts that carry the unpacked extension. Without it that mode is skipped.

## Dependencies

**Depends on:** `tools/headless-browser/launch.mjs` (the quiet launches), `playwright`.
**Depended on by:** `scripts/deploy-worker.mjs`, `test/screen-matrix.test.mjs`, and trillion-site's `scripts/check-screens.mjs`.

## The app's deploy set and the full set

The app's screens are in `scripts/screen-matrix-screens.json`. A row with `"deploy": true` is one of the main screens; each deploy
reads only those (every width and every mode), about a minute and a half of an idle machine. The full set (every screen with an address)
is one command:

    node scripts/check-app-screens.mjs --all [--out dist/deploy] [--report FILE] [--shots DIR]

`scripts/deploy-worker.mjs` also reads the full set when the diff from the live commit touches a path in the file's `all_when_changed`
(`tools/ui/`, `tools/screen-look/`, `src/workspace/looks.json`: the shared components, the look resolver and the look data move every
screen). With no live commit to compare with (a local run, a first deploy) only the marked screens are read. Run `--all` by hand
before landing a change to a screen outside the marked set.

`views.json.craft_rules` selects structural measurements from the shared page-critic owner. The same `eyebrow` and `inline_icon_scale` rules read rendered headings and prose before a release; findings use the normal matrix refusal path. Unknown configured rules refuse instead of silently passing.
