# Play an edit from its recipe

Shows a person a new iteration of an edit without exporting a full video. Two programs, one reading of the edit:

- `play-an-edit.mjs` takes a piece and a ref, reads that version of the piece's timeline (`head.mjs`) and its sources from Files as byte ranges (`files-road.mjs`), and serves a page that plays it in a browser; when the ref moves, the page follows it. The page plays a version piece by piece through one MediaSource (ManagedMediaSource on Safari): each spine segment's 540p picture (`/piece.mp4?head=&key=`) and the version's sound (`/sound.mp4?head=`) arrive as fragments on one clock, so a seek moves both. The piece under the play position is asked for first and rendered alone; the old version keeps playing until that piece and the sound are here, then the picture changes at the same position. The grade is the real one. Captions and labels are drawn over the picture by the page. A page that is reloaded shows the head the server holds.
- `preview-segments.mjs` makes those pieces, and after them the joined 540p file (for a phone, a message or a check). Each piece is a stream copy of its segment as a fragmented mp4 that shows and decodes its first picture at zero (`negative_cts_offsets`). Each spine segment is rendered once and kept under the BLAKE3 key of its own recipe; a version renders only the segments whose recipe changed, then joins all of them with ffmpeg concat and stream copy. With `--dry-run true` it renders and writes nothing and answers what keeping the edit as the next version of its head would do (below).

Full size is made once, when the person accepts the cut, by the edit step's own render. Nothing here writes a full-size video.

## Run

From the root of the Workshop checkout:

```sh
D=tools/play-an-edit-from-its-recipe/do-work
node $D/play-an-edit.mjs --piece PIECE --database DB --cache DIR [--ref main|VERSION_ID] [--port N] [--files-caller LABEL[,LABEL...]] [--feedback-database DB (--pass-keys URL [--pass-issuer I --pass-audience A] [--pass-admit EMAILS] | --person-header NAME)] [--client-access FILE] [--faces FILE] [--runs-database DB]
node $D/play-an-edit.mjs --piece PIECE --database DB --cache DIR --ref VERSION_ID --serve false --files-run RUN_FOLDER
node $D/preview-segments.mjs --edit EDIT.json --cache DIR [--out FILE.mp4] [--root DIR] [--parent PARENT_EDIT.json] [--version-out FILE.json]
node $D/preview-segments.mjs --dry-run true --edit EDIT.json --parent HEAD_EDIT.json [--cache DIR] [--root DIR]
node --test tools/play-an-edit-from-its-recipe/test/recipe.test.mjs
```

Both print one JSON line: `{"result": {...}}` or `{"error": "what to change"}`. The player then keeps running until it is stopped; its `url` is the answer.

`--root` is the folder the edit's relative paths and grade tables are read from (a render runs there); it defaults to the edit's parent folder. Keep one `--cache` per film and give the same one every time.

## The player: a piece and a ref

`--piece` is the part after `project_folder:`, `--database` the held database that keeps the piece's versions, `--ref` a ref name (`main` by default) or a version id to compare. A file path is not accepted. The version is read the way `edit#prior-cut` reads the piece's timeline head: the version the ref is at, its saved edit (`src/rebuild/timeline/edit.json`) by Files identity, and the parent's saved edit, which is what the change is shown against (`dryRunDiff`; only segments with no kept file render again). The grade tables the edit names are written into the cache from the version.

- **Sources.** A name the version holds in Files is read through live-namespace's `files-stream.mjs` as byte ranges and never copied. One stream serves every head of a read label: it is opened with the version's two edits and told the version's other files once they are known, and the small files (edits, grade tables, the caption request) are read through it, first from the player's own cache and this computer's identity cache (`local-identity-cache.mjs`), never through the engine's command road. A source the version does not hold (an absolute path on this computer) is used from that path and shown as "local only, not in Files" on the page and in `plan.local_only`.
- **Files read label.** Each piece reads under its own label, `play-an-edit-from-its-recipe:PIECE`, released once by a lead with a byte allowance (`caller-read-budget.mjs release`). An unreleased label is refused by name before any byte is read.
- **Following the head.** The server hears a ref move itself: it keeps one `LISTEN row_changes` connection to the database (`row-listener.mjs`, which runs `listen-for-row-changes.py` through the SQL tool's held connector), the owner's trigger `record_row_change()` announces each recorded row's position, and the server reads, in one statement (`head.mjs` `readMovedHeads`), the refs of every piece that moved in that window and the head each open line moved to, with the names its file map holds and the entries that differ from the version the line shows; it follows each one an open page watches with no other read of the database (a file entry comes from that difference or from what the shown version held, and a string the map does not hold is no file); it prepares that head and tells every open page over `GET /events` (server-sent events), the head's plan in the event itself; the page asks for the new head's piece under its play position and its sound, keeps playing the old head until they arrive, then swaps and keeps its play position and play or pause (below, How fast a new version shows) (the operations that landed are in `/plan.json`, not on the page). The listening session waits idle by design, so it lifts the server's idle-session limit for itself alone (`SET idle_session_timeout = 0`; the 10-minute limit closed every listener every 10 minutes until Dec 15 2026) and ends when the player that started it is gone, so no session is left behind. When the connection is lost it listens again and reads every open ref's head once, so a move during the gap is not missed. Every real start listens: a computer's settings (`--faces` included) are `startPlayer` options, and its second argument holds only a test's readers (any value there turns the listener off; the review service, started with `--faces`, heard no ref move until Dec 15 2026). A screen a person is watching is not a workflow step. Nothing polls. A head that did not change moves nothing. `POST /head` (this computer only; body `{}` for the ref's head now, or `{"head": "1f:..."}`) follows a ref at once by hand. One server holds one line for each piece and ref: a page opened at `/?ref=try/NAME` watches that ref, and a move of `try/NAME` (or `POST /head` with `{"ref": "try/NAME"}`) moves only that line, so an experiment on its own ref is seen beside main without touching it.

- **A version as a cut, with nothing served.** `--serve false` (`previewOfVersion`) makes the same preview the page would play for `--ref` (a version id, or a ref read at its head), answers `{"result": {preview, identity, bytes, piece, ref, version, generation, seconds, local_only, prepared, timing_ms}}` (`preview` is the file in the cache, `identity` its BLAKE3) and ends. This is the file a check measures when an edit step hands its cut in as a version `{piece, ref, version}` instead of an exported file (Brian, 9:32 PM CST Dec 9 2026: "like premiere pro, for every edit I ... am not seeing a million different exported shit"). It lives in the cache only, is never handed in or kept in Files, and is made again from the recipe when the cache has let it go. With `--checks-out DIR` (a checks run's own folder) the answer's `preview` and `identity` are the composite a check measures: that flat with every layer the page lays over it burned in (each video overlay from its start, each image held inside the safe zone), made once into DIR under its recipe's identity and never written over; the flat is named as `flat`. A flat preview in the cache is never written over either: it is made under a `.part` name and moved into place whole, and one that does not read as a video is refused by name. The version's caption request (any overlay request the renderer draws: captions, an end card, a lower third) draws the overlay whose name is `<its out folder>/overlay.mov`, whatever other overlays the edit holds, and a request whose length differs from its layer's by at most one frame per second is fitted to the layer (each event's `out` or `until` held inside it).

- **Choosing what to play.** The history icon opens the existing line and saved-version choices only when asked. `GET /versions.json?piece=PIECE&ref=REF` answers the resolved piece, every line (ref), and that line's versions newest first, including each version's kept final when it has one. These come from the piece's own `ref_heads`, `versions` and deliverable rows. The server keeps the lines until a ref of the piece moves, then tells open preview pages (server-sent event `choices`). Version choices are kept by head for 15 seconds because a final can arrive after its immutable version. Opening choices reads no media and renders nothing. An unsuccessful read has a retry control, and an old or closed-dialog response cannot replace newer choices. A ref opens as `/?piece=PIECE&ref=try/NAME`, a version as `/?piece=PIECE&ref=1f:...`; with no piece named the page plays the started piece. Explicitly choosing a version that has a final plays that final without making a preview.
- **Initial metadata failure.** If the piece list or an explicitly selected version cannot be read, the full view keeps that request and shows a retry icon. It retries only when pressed; it does not fall through to a preview render while the final relationship is unknown.

## Home: every piece at once, and no words but names

The bare address (`/`) is the home view. It shows every piece of `--database` whose `main` holds a saved edit, read by one statement (`PIECES_SQL`) and kept until a ref of any piece moves (the same `row_changes` listener; the page is told over `GET /home-events`, event `pieces`). The pieces are grouped by stage in this order, newest first within each: done (an `release/accepted/*` or `approved/*` ref is at main's head, or the piece has a final: the newest `render` thing with role `deliverable` whose identity main's head names in its note, or whose `recipe_of` lists the head), in progress, being checked (a `review/*` ref is at main's head). Each tile plays the preview already made for its main head (`/tile.mp4?piece=PIECE&head=1f:...`), muted and looping, only while it is on the screen. A tile never renders and never reads Files: the preview is the one the player noted in the piece's cache when it last loaded that head (`preview-of/<head>`), or one whose made-from record names the head as its version (the edit run's `--serve false` preview); a head with neither is answered 404 and its tile stays dark until one is made. A piece with a final plays that final instead, in its tile and its full view (`/final.mp4?piece=PIECE`): the server relays each byte range the page asks for from the live-namespace Files stream, under the piece's own label, and renders nothing; the full view of a final draws no layers (its captions are in its picture) and does not follow the head. One click opens the piece full with its sound, and the arrow at the top (or Escape) goes back.

The only words on either main view are each piece's name: its `things.title`, or its id in words when the title is only the id (Jibran, Dec 11 2026: "do not do eyebreows lables secondary text anything ... i get extrme anxiety and overhwelm from all th ttat shit"). A stage is told by its place and one quiet mark (done: a green ring; being checked: a breathing dot; in progress: none). Export and history are icons; the optional history dialog names the choices it contains. Export is on a done piece only, and the server answers 409 to an export of any other piece. Every state of an icon is named for a screen reader and shown to no one.

One server serves every piece. Each piece reads Files under its own label (`--files-caller` takes one label per piece, separated by commas; a piece with none given reads under `play-an-edit-from-its-recipe:PIECE`) and keeps its own cache beside the started piece's (`<place>/<piece>/preview-cache`, the same budget). Only the full view loads a head (and renders only the segments the cache does not hold); heads load one at a time. A piece whose head cannot load (its label not released, its read budget spent) answers its reason at `/plan.json?piece=PIECE`; it is tried again when a ref of that piece moves, or five minutes later (a released allowance is not announced by any row).

A workflow run's step makes its preview with `--serve false --files-run RUN_FOLDER` (the run's wf folder), and the run's review player (the one the edit step's keeper reads through `<piece>/preview-cache/player.json`) is started with the same `--files-run RUN_FOLDER`, so its started piece reads the same way; every other piece it shows reads under its own label. The version is read under the run's own label, `preview-<run id>`, released once to that run through live-namespace's `releaseForARun` (the run's recipe as lane, its `starter.json` as lead) and used again by every later preview of the run (`files-road.mjs` `runReadLabel`). The stream names the run, so no other run and no caller without the run reads under it. A release bound to a run has no byte limit (live-namespace `releaseCaller`): the player reads only the byte ranges of the spans and sounds the version's edit names. Why (Dec 15 2026): the previews of two forehand shorts were refused `read_cap_reached` at 11,973,013 and 11,994,537 of a 12,000,000-byte piece label, while one 14.2 s span of their 96.85 Mbps 4K recording is about 172 MB.

A step of a workflow run that starts the player with no `--files-run` is its run all the same: wf hands the step its run as `WF_RUN`, and the player finds the run's folder under `<WF_HOME>/runs` (`files-road.mjs` `runFolderOfThisStep`), so a run's step never reads under a piece's capped label. A `--files-caller` given inside a run is refused as it is beside `--files-run`. Why (Dec 15 2026, 4:09 PM CST): `checks#version-preview` of run 1797338226-78975553431000 named no `--files-run`, read under `play-an-edit-from-its-recipe:dec04-forehand-inside-out-release` (12,000,000 bytes, 11,994,549 spent since Dec 10) and failed with `read_cap_reached` on the music bed's sound.

## No tile is ever black, and no words sit under a tile

- **Names:** a tile's name is its link's accessible name only (grade_rule:screens-show-no-labels-or-secondary-text). A done tile keeps its export icon.
- **Stills:** a tile whose head has no preview yet shows a still instead (`GET /still.jpg?piece=&head=`, `stillOfVersion`).
  - The still is the first frame of the edit's first clip, with its crop and grade, read by byte range from Files under the piece's label.
  - It is made once per version and kept in the piece's cache as `still-<version>.jpg`, with its made-from record.
- **When the clip cannot be read** (the piece's read allowance is spent or not released), the still is the first frame of the newest preview the cache holds of an earlier version. With neither, the tile stays dark, and the response gives the reason.
- **Finals:** a done tile's final is addressed by its identity (`final.mp4?piece=&final=1f:...`) and answered as immutable. Every range of that address keeps the named final even if the piece's current head changes. A historical final must belong to a version of the requested piece through the same note or `recipe_of` relationship used by the home list. An unknown, another piece's, or non-deliverable identity returns 404 before Files is read; a malformed identity returns 400. Omitting `final` intentionally reads the current final without immutable caching. A looping tile is then read from Files once, not once per loop.

## Comments: what a person types is kept as a seed

Started with `--feedback-database DB --person-header NAME`, the full view shows one more icon, a speech bubble. It pauses the video and opens a sheet with a box for the words and a send icon. Send posts `POST /feedback` `{client_id, piece, ref, version, seconds, words}`. The server keeps it as one row of DB's `seeds` table (`FEEDBACK_SQL`): the same table and columns the shared composer keeps a message in (messages-screen `send-to-seeds.json`) and a chat message is kept in. Whatever acts on seeds takes it from there; this tool routes nothing.

- `id` is `review:<client_id>`. The page captures the viewed version, ref and playback moment when the comment begins. A newer head cannot rebind the draft. Once submitted, a comment keeps one client id and an immutable payload through an uncertain response; retry sends those same bytes, with the words read-only until the original request is confirmed. A second submit while delivery is active starts nothing. The page accepts only an acknowledgment of that exact comment id.
- Choosing another version while a draft or unconfirmed comment exists reopens that same composer and preserves its target. Navigation proceeds once an ordinary draft is cleared or the existing comment is confirmed.
- The server acknowledges an existing id only when the words, target and signed-in person match. The later received time and proxy host do not change that meaning. A different payload under an existing id returns 409 and changes no seed; an incomplete storage acknowledgment returns 502 and remains uncertain. This is the same seeds owner and existing atomic insert, with no new feedback store.
- `came_from` is `{source: "review-player", channel: "web", sender, at, thing, piece, ref, version, seconds, host}`. `version` is the version on the screen and `seconds` the moment the icon was pressed.
- `sender` is the value of the header NAME, which the front door sets after sign-in. It is never read from the body. A request without it is answered 401 and keeps nothing. The server listens on this computer only (127.0.0.1), so that header can come from nowhere but the front door in front of it.
- Without both options, `/feedback` answers 404, `/feedback.json` answers `{on: false}` and the icon stays hidden.
- The icon tells by its look alone whether the comment was kept: a check, or a mark. No words are shown (grade_rule:screens-show-no-labels-or-secondary-text).

Checked Dec 11 2026: `test/head.test.mjs` (a comment without the header keeps nothing, bad bodies are refused, a kept comment names the header's person). A real row was written to the owner's seeds table through `writeDatabase`, read back, sent again to show the same row came back, and deleted.

## In the workspace: the page comes from the player it plays from

The workspace's Review screen (`show/stages-view.tsx`, `tool:screen-video-review`) mounts this page in its pane. It reads the page from the player it talks to, `GET /page.mjs` (`do-work/player-document.mjs` `pageModule`: the body, the stylesheet and the module script of the same `player.html` the server answers at `/`), and never carries a copy in the workspace's own build. So the page and its server are always one version, whatever commit the workspace's pages were built from.

Known bad (Dec 16 2026, 12:29 AM CST): the workspace's pages were built from the Workshop of Dec 15 1:52 AM CST, whose page asked for the whole `preview.mp4`; the player had moved on to piece-by-piece playback, rendered the whole never-made version first, and the link stayed at "Loading video…" for two minutes (render 110 s, answered at 12:31:54 AM CST).

## Where a piece is in its making: the task page's own Now and History

Under the video, the full view shows the stages of the piece's making with the task page's own components (`tools/see-what-is-being-worked-on/task-page`). Jibran asked for this on Dec 11 2026: "take that verbatim and adapt it". Nothing of the task page is copied:
- `show/stages-view.tsx` hands its `mount` to the page;
- `do-work/build-stages-view.mjs` bundles it into `pages/stages.js` and `pages/stages.css`, with the Workshop's esbuild and Tailwind, as the task page builds its own page;
- `GET /stages.json?piece=&version=` (`stagesOf`) answers in the task page's data shape.

The tree:

- **The piece** is the root.
- **Runs:** under the piece, each run that worked on it. These are the runs the owners' rows name with the piece:
  - every version note's `*_run`;
  - the render things made from its versions (`made_by_run`);
  - its check verdicts;
  - the runs database's `idea_resolutions`, `piece_gate_decisions` and `packaging_candidates` rows of the piece.
- **Steps:** under each run, its own step rows (`record:calendar-task:step-wf-<run>:...` in the runs database's `calendar_tasks`, with their `task_changes`). The existing task-page reader carries the original IDs, current status, claimant, assignees, wait, evidence, shows and facts. Native parent links are retained within the permitted tasks; a task without a retained parent stays in its known run. A published task replaces its synthetic workflow stage, so a workflow waiting for that answer cannot hide an actual task already in progress. Unmaterialized stages retain the existing definition/answer view.
- **Checks:** each required check of the version on the screen, with its verdict's status and time.
- **Comments:** each comment on the piece (the feedback database's seeds that name it), at the time it was made.

Statuses are the runs database's `task_statuses` rows. A run's or a check's state is said by one of their names (`STATUS_OF`). The runs are read first (`runsOfPieceSql`); after the existing piece/client filter, one scoped SELECT uses the shared `taskPageSql`/`taskPageFrom` reader for those runs' tasks and their actual recorded changes. Task, history, show and fact rows are constrained in SQL before they are returned; a similar run ID is not a match. No task transition is invented from a run's update time. An answer is kept for 15 s, and the page asks every 15 s.

A run joins the tree only when a row names it with the piece. `wf_runs` keeps a run's request words, not its input. So an edit run that has not yet made a render or a verdict of the piece is not shown, until the runs record the piece they work on.

A comment on the version on the screen, at a given second, also sits on the scrub bar at that second (`/progress.json`, `progressOf`).
Each progress read keeps the viewed head and duration it was requested for. Only the latest request for the still-viewed head may update the scrub markers, so a delayed response from an earlier head cannot erase the newer version's feedback.
An exact saved-comment acknowledgment refreshes that same owner-backed progress view. Uncertain or mismatched acknowledgments do not trigger a refresh, and a failed progress read cannot turn an already confirmed save into an uncertain comment. The current viewed head selects the markers, so a comment confirmed after a head change remains on its original version.

The same scrub strip shows the selected version's measured failed intervals. `CHECKS_SQL` selects the newest verdict for that exact piece and version, keeping failure first when verdict times tie. `progressOf` projects only its typed `evidence.spans` entries with finite, nonnegative, increasing numeric seconds and `passed: false`; passed/not-run verdicts, prose, point-only locations and raw evidence or producer paths do not become intervals. The verdict keeper owns measurement provenance. An interval saved on a different cut is not inferred to belong to the displayed version.

Each interval has a button in the existing strip, with its check and exact seconds named for a screen reader. The visible bar retains its exact measured width; its transparent hit target has a minimum width of 24px. It seeks to the recorded start only while that version is still displayed and no media handoff is pending. Intervals outside the displayed duration are omitted rather than stretched. New-view reads clear old-view marks immediately; mismatched response identities and late completions cannot replace the new view. An unchanged reply keeps the controls in place. A changed reply restores a still-valid focused interval; if it disappears or its version changes, focus moves to the video position control. Actual phone and overlapping-target interaction still require device verification.

Marker refresh uses the shared task page's existing `ask` adapter and visible-tab polling lifecycle, without another timer. A same-version verdict appears after the existing progress cache refreshes. The marker source coalesces overlapping reads and cannot block valid task-page data; unmount stops its later effects. Explicit initial and confirmed-comment reads still work when the shared task mount is unavailable. `test/measured-check-intervals.test.mjs` exercises actual SQL/HTTP and mounted handlers; `test/measured-check-intervals-refresh.test.mjs` runs the actual shipped stages bundle with its declared DOM test dependency. These local tests do not assert installed or authenticated production playback.

## Prompt: what to say on camera next

`/prompt` is the same page in its prompt view, for a teleprompter the person mirrors from a phone: the next thing to say, as big as the screen holds, and three icons (mirror the words for the teleprompter glass, the prompt before, the next prompt) with one large check under the words. The words come from `prompts.json` (`PROMPTS_SQL` on `--database`'s own things): a `script`'s spoken lines (or its words when it keeps them whole) and a `content_idea`'s hook and core idea, drafts and working rows only, the piece the player follows first, then every other script, then ideas; the list is read again every minute. The check posts `prompts/recorded` `{id}`: a signed-in person only (401 otherwise), once per prompt (409 after), and it writes `facts.recorded` `{at, by, via: "prompt-screen"}` on that row, which the content workflow reads to pick the recording up; the prompt then leaves the list. A client's sign-in gets 404 on all three. A front door may serve the view at a name of its own by passing its `/` to `/prompt`.

## One look, from Screen Look

Every colour on both views is a Screen Look token. `GET /look.css` (`lookOfOwner`) answers the look's variables (`tools/screen-look/read-data`):
- the piece owner's worn look, when the owner's database keeps one: a `things` row of kind `screen_look` whose facts are what `wornLook` reads (`{worn, looks}`);
- else the look every Trillion page wears (`PAGE_LOOK`).

A client's look is DATA on the client's own row, and no client is named in code.

## Behind a front door on another computer

`--pass-keys URL [--pass-issuer I --pass-audience A]` is for a player that a front door on another computer passes requests to, and so can be reached by more than that front door. Every request then needs `Authorization: Bearer <pass>`, the session pass the front door's sign-in hands it after sign-in. The player checks the pass itself (`passChecker`): an EdDSA signature by a key in the sign-in's public key list at URL (read once, and again at most once a minute when a pass names a key not yet read), its issuer and audience when given, and that it has not expired or been used before its optional `nbf`. A request without a valid pass is answered 401 and reads nothing. The person a comment names is the pass's email, else its subject; `--person-header` is then not given. When anyone may make an account at that sign-in, `--pass-admit EMAILS` (comma-separated) admits only those people: the pass must name one of the addresses as its email and say the address is proven (`emailVerified`, or `email_verified`), so an account made with someone else's address and never proven is refused. A refused person is signed in, so every address (the screen access read `access.json` included) answers them 403 `{"error": "This piece is not shared with you."}` (`NOT_SHARED`), never 401, which means only that no valid pass came; the same holds for `--pass-grants`, where a pass an issuer verifies for a subject it does not grant is 403. A `--pass-grants` subject is either a pass subject, which opens every piece, or `{"subject": SUB, "pieces_whose_subject": ID}`, which opens only the pieces whose `project_folder` row names ID as `facts.subject` (`grantsChecker`): its home list shows only those, every address that names another piece answers 403 `NOT_SHARED`, and the owner's own addresses (`/prompt`, `/prompts.json`, `/script-lines.json`, `/script-line`, `/export`, `/head`) are refused (`scopedMayReach`). Dec 16 2026: the proof account was given its own test pieces on review-player.service and never a student's. The workspace keeps that refusal (screens `offered-rows.ts` `refused`) and an address naming the review screen shows those words instead of an empty page (workspace-screens `routed-open.mjs` `refusalAtAddress`). Dec 16 2026: the proof account on the owner's review link got 401 and a blank page. Inside the page a refusal is final too: a read the player answers 403 (`failedRead` keeps its status and words) puts those words in the status line, with no retry, no stages and no further read (`readForView`); every other failure keeps the retry. Dec 16 2026: the proof account on a student's piece saw "Video unavailable. Tap retry above."

`--client-access FILE` additionally binds this deployment to one client's existing database and Better Auth team. The JSON file contains `{ "client": "client-a", "database": "client_a", "team": "team-a" }`, using the owner's actual ids. Its database must exactly equal `--database`; blank or incomplete bindings stop startup before client data is loaded. This mode requires `--pass-keys`, `--pass-issuer` and `--pass-audience`, and does not accept `--person-header`. `team_claim` can name the existing sign-in claim when configured differently; its default is `team_ids`.

Every route, including media ranges, comments, progress and event streams, checks the signed membership before accessing data. A valid sign-in without the configured team receives 403. A new signup gains no membership; membership remains in Better Auth's `teamMember` rows, and private deployments must not configure a synthetic `teams.everyone` grant. Event streams end when the pass expires. Team removal takes effect for newly signed passes; a previously issued pass remains valid only until its existing expiry.

In this mode, a comment's version must exist under its piece in the configured client database. The server adds the configured client and database to the existing seed's `came_from`, ignoring any client, database or person supplied in the body. Comment reads require both values, so identical piece names in separate clients cannot mix feedback. Progress includes only runs explicitly named by the client database, rather than matching another client's shared run text. Unscoped historical comments are not assigned to a client by inference. Before enabling strict access, reconcile their provenance through the existing records and verify the intended member and existing feedback on the replacement deployment. Keep working access until that replacement is verified. Deployments without this option retain their existing access and feedback behavior.

- A request that a front door on this computer passes on also comes from the loopback, so one that carries `X-Forwarded-For` is not this computer's own: `POST /head` and `POST /export` refuse it.
- The page names every address relative to itself, so it works at `/` and under a path a front door strips (`/review/`).

## The cache has a home and a budget

`--cache DIR` is a cache, never a store: everything in it (segments, sounds, joined previews, caption proxies, small files read from Files by identity) is made again from the recipe. The folder and its byte budget are declared as DATA by the work place that holds it (`scratch-roots.json`, `work_place.caches` of the video-editing root: `.git/scratch/<piece>/preview-cache`, 200 MB) and handed to the player as `--budget-mb`; the tool reads no DATA file itself. With a budget, `cache-budget.mjs` removes the least recently played files (a file's modified time, set to now each time a head is loaded or played) once nothing is loading, never a file a page is playing, and never a file with another name (a grade table a head links to). If the protected files alone are over the budget (nothing more can be made room for), a new head, which would write more into the cache, is refused and the reason is read back (`holds N MB that open pages are playing, over its M MB budget, so a new head is refused`); the pages already open keep playing. The player removes its `heads/` folders at every start; a head's folder holds only its edit, its parent edit and links to its grade tables, and its next load makes it again.

## Faces a computer does not hold

A caption recipe names its face files as the computer that made it holds them (on the Mac, a system face under `/Library/Fonts`). A computer that does not hold such a face, or whose licence does not cover it (a Mac system face on a Linux server), is given `--faces FILE`, a JSON map from each face a recipe names to the open-licence face file drawn in its place on that computer (`withFaces`); the caption preview is kept under that map too, so a changed map draws it again. The face drawn instead is chosen by measurement: on Dec 12 2026, Inter 4.1 Bold and SemiBold (SIL OFL 1.1, Ubuntu's `fonts-inter`) drew the caption boxes of effortless-forehands-dec04-filmed-part-3 within 1 px of the Mac's own bold and semibold caption faces at 540p, on every one of 231 frames compared (each box's left, top, right and bottom edge; the renderer run on the same caption request with each face).

## Parity: the preview shows what the renderer shows

`node $D/parity-check.mjs --piece PIECE --database DB --cache DIR [--ref REF] [--swap A:B] [--threshold 0.97]` renders the whole spine once at the preview encode (picture only, removed when the check ends) and compares each segment's span with the played preview by SSIM. It prints `{"result": {passed, failed, lowest, spans: [{id, start, seconds, ssim, passed}]}}` and exits 3 when a span is under the threshold. `--swap A:B` plays segment B's source in segment A's place on the render side, so the check must fail on A and on no other span. A span that cannot be compared fails; it is never skipped. Measured Dec 9 2026 on the head of `main` of effortless-forehands-series-part-1: all 10 spans pass (lowest 0.981); with `--swap 05:03` only span 05 fails (0.908).

## Dry run: what a new version would do, before it is kept

`--dry-run true` reads the head edit (`--parent`) and the candidate (`--edit`) and answers `{"result": {protocol: "edit-dry-run/1", empty, seconds, segments, operations, preview}}`. It renders nothing and writes nothing; read it, then keep the version.

- `operations` are `diffEdits`'s, each with the time range it covers on the timeline of the edit that holds it (`in_parent`, `in_child`, seconds): `add-segment` and `remove-segment` with their source ranges, `move-segment`, `change-segment` with the fields that differ (`fields: [{field, from, to}]`, objects named by dotted path) and `change-layer` with the layer items added, removed or changed (`items`). A segment is moved only when its place among the segments both edits hold changed, not when it shifted because one before it was added or removed.
- `preview.rerender` lists the segments whose recipe key has no file in `--cache` (the head's segments count as made), with their new time range; `preview.reused` counts the rest. Without `--cache` the head's segments are taken as made and `preview.cache` says so.
- An edit that differs from its head in nothing answers `empty: true`, no operations and nothing to render.

## Files

| File | Purpose |
|------|---------|
| `do-work/recipe.mjs` | The one reading of an edit: segment keys, the diff between a parent and a child edit (`diffEdits`), the dry-run diff with time ranges and re-render list (`dryRunDiff`), the preview encode, the plan the page shows. Pure; it writes nothing. Cut times come from `media-composition/do-work/edit-cuts.mjs`. |
| `do-work/preview-segments.mjs` | The segment cache and the join, and the dry run over files (`dryRunOfFiles`). Renders missing segments (picture alone) with `media-composition/do-work/video-compose.mjs`, joins them by stream copy, makes the edit's own sound with the same renderer (a spine that may sound passes through the full compositor once at the preview size and only its sound is kept; an explicitly muted spine makes its audio graph over a tiny black picture), and keeps each by key. |
| `do-work/head.mjs` | The piece's head: the version a ref is at, its saved edit and its parent's, read through run-sql-in-my-database's `sql_here.py --request` with parameters. `writeDatabase` is the one write, a comment kept as a seed. |
| `do-work/row-listener.mjs`, `do-work/listen-for-row-changes.py` | The kept `LISTEN row_changes` connection that tells the player a ref moved: the Node side restarts it when it is lost and says each time a LISTEN is in force; the Python side (psycopg2) waits on the socket and prints each notification as one JSON line. |
| `do-work/files-road.mjs` | The two Files roads: a small file whole as raw spans of `read_file_span`, and live-namespace's stream server for the sources. `soundAddress` names where the sound is read: a recording's sound-only address (`<address>/audio`, live-namespace `audio-only.mjs`) when the stream has one. `streamState` says which callers' read budgets are spent and how many recordings failed. |
| `do-work/play-an-edit.mjs` | The server: the page, the plan, the preview and the layer files, by id, with HTTP byte ranges. Makes a small VP9 alpha proxy of a ProRes caption layer once. |
| `do-work/player.html` | The one page, two views: home (every piece's tile, grouped by stage) and full (one piece with sound, the caption layer and still labels at its time, back, and Export on a done piece). |
| `test/recipe.test.mjs` | Keys, diffs, the plan, byte ranges, and a real run: three tiny clips, a second preview that reuses all three, a changed segment that renders alone. |
| `test/sound-reads.test.mjs` | The sound's reads: a recording is read at its sound-only address, an mp3 at its own, and a spent budget is refused. A sound made while a read was refused is named. A placement that is digital silence where it plays is refused. A silent stem kept before this check is made again. |
| `kits/` | One kit for each row. |

## Key types and functions

| Name | Shape | Role |
|------|-------|------|
| `segmentKeys(edl, resolveFile)` | `[{index, id, key}]` | `key` is the BLAKE3 identity of the segment, the encode, and the byte identity of every file the segment names (grade tables included): a Files identity where Files serves the file, else the BLAKE3 of the local file's bytes. A local digest is made once per file version (device, inode, size and times) and kept beside the cache folder (`<cache>.local-input-digests.json`, `keepLocalDigestsIn`), so a later pass does not read the bytes again; a changed file loses its digest. |
| `diffEdits(parent, child, resolveFile)` | `[{op, segment\|layer, ...}]` | `add-segment`, `remove-segment`, `move-segment`, `change-segment`, `change-layer`. |
| `dryRunDiff(parent, child, resolveFile, previewEncode, cached)` | answer | The operations with time ranges and changed fields, and the preview segments that render again (`cached` is the set of keys already made). |
| `previewEdit(edl, previewEncode)` | edl | The edit with the preview encode (540 rows, libx264) in place of the final's. `previewEncode` is `render-an-edit`'s, so the budget has one owner. |
| `previewSegments({editFile, cache, out, root, parentFile, versionOut})` | answer | Renders what is missing, joins, lays the sound, refuses a preview over 2 Mbps. |
| `withSoundAddresses(graph, resolveFile)` | graph | The audio graph with each streamed file named by its sound-only address where the stream has one, so the sound of a camera recording is read without its picture. |
| `refusedWhileMade(before, after)` | reason or null | Why a sound made between two `streamState` answers can not be kept: a caller's read budget was spent, or a recording failed, meanwhile. |
| `stemIsHeard(file, row, seconds)` | boolean | Whether a stem holds sound where its placement plays (`playedSpan`). The answer is measured once and kept as `<stem>.heard.json`; a placement at volume 0 is silent on purpose. |
| `loadPlayer` / `startPlayer` | state / server | Prepare the preview and plan for an edit; serve them. |

## What the page does not show

- The caption layer is the rendered layer the edit names; when a caption changes, the layer is drawn again by its own renderer and the proxy is made again.
- Narration plays at the level the edit's renderer gives it; the mastered loudness of the final is the final's own.

## The preview reaches the edit's loudness

A preview made from separate sound stems is mastered by `masterToLoudness`. It applies one gain toward the edit's `master_loudnorm` and a limiter at its `master_true_peak_dbfs`, then encodes the sound once. The limiter takes loudness off a mix whose peaks stand far above its speech. On a tennis lesson short (Dec 15 2026), one gain to -16 came out at -17.1 LUFS, and the cut's loudness check failed. So the encoded sound is measured again, and the gain is raised by what is still missing. Each step is scaled by how much loudness the last change of gain bought. This repeats for up to 4 encodes, until the sound is within 0.2 LU of the target. Sounds kept under the previous master are keyed `sound/2` and are made again under `sound/3`.

## The sound is read as sound, and never kept from a read that did not arrive

On Dec 11 2026 the preview of Ethos Part 3 broke in two ways:
- It made the 61.3 s voice stem from camera recording C0221 through the recording's own address. That read 1,498,315,347 bytes of 4K picture for 7.5 MB of sound.
- The label's budget ran out part way through the read. The renderer took the refusal for the end of the file, and the stem was kept as 19,686 bytes of digital silence. The next preview played the music and two effects with no voice, and its loudness check passed.

Now these rules hold:
- Each streamed file in the audio graph is read at its sound-only address (`<identity>/audio`) when the stream has one.
- A stem or a whole sound is kept only when the stream refused no read while it was made (`refusedWhileMade`).
- A stem is kept only when it holds sound where its placement plays (`stemIsHeard`).
- Otherwise the preview is refused, naming the placement, and nothing is kept.
- The preview is 540p. The final is rendered once, when the person accepts.

## How fast a new version shows

These times were measured on Dec 15 2026 on `project_folder:test-player-follows-head-live-20261215`, with the player on the Mac and the page open in Chrome. Each time runs from the ref row's `row_changes.at`.

- **Before (whole joined file):** the page showed the new version after 19.19 s, 16.78 s of which was rendering all three changed segments and joining them.
- **After, when every segment of the new version was already in the cache:** the page was told at 2.60 s, and the new picture showed at 2.80 s at the kept position. Of that, hearing the move took about 0.9 s and reading the version about 1.7 s.
- **After, when all three segments were new:** the page was told at 2.2 to 2.5 s. The new picture waited for the segment under the play position to render.
  - At load average 42 on 18 cores, that render took 12.5 s and the picture showed at 14.73 s.
  - At load average 15, it took 8.88 s. By then the play position had moved into the next segment, which took 11.55 s more, so the picture showed at 22.94 s.

The floor is one segment's render. A 24.4 s segment of a 10-bit 4:2:2 4K source at 540p takes 3 to 5 s on an idle Mac; decoding takes 2.5 to 2.9 s of that at 64 decoder threads (`encode.decode_threads`). Under load the render takes 8.5 to 12.5 s. A changed sound adds the sound's own making, about 14 s from four stems.

**Previews read a copy, not the original.** Each picture a preview reads is asked of the Files stream as reader `preview` (`?for=preview`, live-namespace `proxies.json` kind `1080p-grade`: 1080 lines, 10 bits, a key frame a second). The stream answers with the copy when it has one (`x-files-served: proxy-1080p-grade <copy identity>`) and queues one at the first ask when it has not, so each recording's copy is made once, never per view. A segment that reads a copy is keyed by the copy's identity, and its crops, given in the original's pixels, are scaled to the copy on even pixels (`onCopies` in `recipe.mjs`). The sound and the full-size render on accept read the original. Measured Dec 16 2026 at 12:08 AM CST (version 8, all three segments new, the copy already made, load average 7 to 10): the page showed the new picture 8.80 s after the head moved (hearing and reading the version 1.83 s, the segment under the play position 6.3 s, showing it 0.25 s), against 14.73 s and 22.94 s from the original. Of one segment's work, decoding the copy is 0.55 s and the grade's eight colour tables (`lut3d`) are about 2 s, the largest part of what is left.

**A clip's grade is baked into a graded copy, once per recording and grade.** A clip whose grade is a filter text with tables that each have an identity (`clipGradeOf`) asks the stream for `?for=preview&grade=<grade identity>` (the grade identity is live-namespace `make-proxies.mjs` `gradeIdentity`: the filter text and each table's identity). When the stream keeps that graded copy (`x-files-served: proxy-graded-...`), the clip reads it under the name `name@grade` and renders no grade of its own (`onGraded`). When it does not, the clip renders its grade from the plain copy, and the player asks for the graded copy once (`make-proxies.mjs --identity ID --grade FILE`), off the request path. A new grade makes a new graded copy once, never per view. Measured Dec 16 2026 on version 8 of the test piece: the whole preview from graded copies against the same preview with the live grade chain, SSIM 0.977 (no frame under 0.960), mean Y, U and V within 0.04, 0.22 and 0.21 of each other (the next version's own grade differs from it by 1.0, 1.5 and 0.3). One C0221 graded copy took about 5 minutes to make.

**The piece under the play position is shown from a first slice.** A clip that nothing moves along (`sliceOf`: no speed, no moving reframe, no fade, no colour measured at its in-point) is asked for from the frame where the play position will be when the answer arrives (`&at=FRAME`). The server renders the 3 s from there (`SLICE_SECONDS`) and answers `X-Piece-Slice`, `X-Piece-Frame` and `X-Piece-Frames`. The page shows that slice, then lays the whole piece over it. A version whose sound is still being made is played with silence of its length (`&quiet=1`, `quietSound`, `X-Sound-Quiet`), and the sound is laid over the silence when it arrives. Measured Dec 16 2026, 1:33 to 1:35 AM CST, load average 9 to 27:

| What was timed | Before | After |
|---|---|---|
| Opening the link of a version nothing was made for (link to first frame) | 24.1 s, most of it the sound from four stems | 1.95 s |
| Opening the link of a version already made | 0.51 s | not timed again |
| A head move, every segment new, first graded-copy reads from Files (row_changes.at to first new frame) | 8.80 s (version 8) | 8.52 s (version 11) |
| A head move whose segments are made already | 2.80 s | 3.70 s, of which reading the head row 0.74 s, opening the stream 0.35 s and probing the made segments 0.98 s |

On version 11, 2.6 s went to asking the stream for each recording's copies, with a first Files read of each graded copy, and 2.0 s to the slice's first read of its graded copy from Files. The slice itself renders in about 0.5 s from a copy already read.

**A move reuses what the player already has.** Measured Dec 16 2026, 6:25 to 7:12 AM CST, on the same test piece, with the player on this Mac and the database on Elestio (each statement a round trip of about 0.35 s from here):

- One statement hears a move and reads its head (`readMovedHeads`). Reading the head row, its file entries and the move were three round trips; now they are one, and a head move reads no file entry unless the edit names a file the shown version was never asked for.
- The edits are read from the player's cache, this computer's identity cache or the player's one stream, never the engine's command road. A move read its version in 6 to 14 ms where it took 0.7 to 3 s.
- A made segment is known by its file being there (it is moved into place whole), not probed again: 0.98 s on version 12.
- A picture height is a fact of its file's identity, asked once and kept in the cache (`facts/height-<identity>`).
- The rest of a version waits for the picture the page asked for: a sound answered first started 24.4 s segments beside the 3 s slice, which then took 5.4 s.
- A slice is kept as the fragment the page appends, in the render's one copy, and the page asks for it where the position will be when it arrives, never past its piece's end (an ask past the end looped about a thousand times a second and never changed the picture).

| What was timed (row_changes.at to the first new frame, Chrome `requestVideoFrameCallback`) | Before (main at PR 1167) | After |
|---|---|---|
| A head move whose segments are all new, on a running player | 25.70 s (version 13, 6:25 AM CST, load 9, the grade new to that player) | 3.22 s (version 34, 7:11 AM CST, load 18.5): heard and read 1.15 s, the slice 2.04 s, shown 0.03 s |
| The same, the first move after the player started | 25.70 s | 7.68 s (version 15, 6:36 AM CST, load 15): the stream's first Files reads of a grade and its copy |
| A head move whose segments are made already | 2.84 s (version 14, 6:26 AM CST, load 17) | 1.34 s (version 35, 7:11 AM CST, load 14.7) |

What is left in the first case is the slice's render, about 1 s of picture and about 1 s of video-compose's own steps for one piece (its start, the one-piece join, the final copy and each ffmpeg's made-from record), and, from this Mac, the 0.35 s statement and the 0.5 s the notice takes to arrive.

## How it was checked

The dry run, on the forehand short (Dec 9 2026): out-28 against out-30 named the three cut fixes and nothing else: `v23-opening-a:after` (3 to 4.4 s became 3 to 5.07 s) and `v23-opening-b` (its start moved from 0 to 0.67 s) trimmed; `02:before`, `02:cut-away` and `02:after` (6.8 to 11.83 s) replaced by one `02`; `04b:after` (16.9 to 17.67 s) replaced by `04c`. Four of ten segments render again and six are reused; against itself the answer is empty.

The preview:

On the v25 and v26 edits of the Ethos forehand short (Dec 9 2026): v26 previewed with 5 of 12 segments rendered; the page played all 35.2 seconds with no backward jump and no frame gap over 35 ms; the sound matched the real v25 cut's within 10 ms at each onset and within 0.1 dB at seven windows.

