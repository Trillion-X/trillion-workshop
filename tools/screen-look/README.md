# Screen Look

`do-work/check-one-look.mjs` judges source files and proposed text against
`one-look-rules.json`. Its rules always come from this owner; `--root` selects
the repository whose source is read:

```
node tools/screen-look/do-work/check-one-look.mjs --root REPOSITORY --count
node tools/screen-look/do-work/check-one-look.mjs --root REPOSITORY --text tools/ui/show/Probe.tsx
node tools/screen-look/do-work/check-one-look.mjs --root REPOSITORY --scan-root src --scan-root worker --count
```

`--scan-root FOLDER` (once per folder) names the repository's folders that hold
what it draws, in place of the rules' `roots`. Where a site keeps its pages is a
fact of that site's own row (`site_page_sets.one_look_roots`), read by
`tools/start-a-computer` before it serves a site's release; the rules, their file
patterns and their kept rows stay this checker's. A repository whose pages live
outside the rules' roots (such as `public/` or `data/`) is not scanned at all
without it: such a run reports 0 findings having read 0 files.

The text mode reads stdin and reports repository-relative findings on stderr,
with exit1 for a rule finding and exit2 for unavailable or invalid input. The
root-bound API exports `findingsInText(file, text, roots?)`, `lookFiles(root, roots?)`,
`oneLookFindings(files, root, roots?)` and `scanRoots(roots)`, plus `runOneLookCli(argv, defaultRoot)` for a thin
consumer facade. All37 historical rule semantics and all legacy roots remain;
the current `tools/` and `web/` layouts are also judged. Exact kept values still
refuse new literals, and stale kept rows/values still produce findings. No
renderer, look selection or interface behavior is added by this checker.

The eleven original client-site rule exceptions follow their exact unchanged
files into the app-project owner's retained examples. They remain per-file and
per-rule; other rules and new sites are still judged. The two obsolete
page-critic exceptions are removed because that source no longer contains the
corresponding patterns. No archive-wide exemption is added.

The immutable unadapted source is captured at
`ports/source-baselines/one-look-checker-before-adaptation.mjs` in commit
`24e5571d410d9874d1f00f935ec2e6d675b00862`. The source-first contract and focused
calibration are `ports/one-look-checker.json` and
`test/check-one-look.test.mjs` inside this owner.

`show/anatomy/iso-style.mjs` owns Anatomy materials as well as `ISO_CSS`.
`anatomyMaterialStyle(name, quiet, { lit })` supplies the shared face, top and shade
tokens for SVG geometry. Set `lit: true` when using `solidSvg`'s lit surfaces so
those surfaces keep the chosen material instead of inheriting the base white
highlight. Material choice belongs to the scene; its paint values stay here.
The default and quiet calls retain their existing output.

`show/surfaces.css` grounds the shared RecordViews toolbar from its first paint, including translucent looks, so
CSS pinning never waits for an observer before covering scrolling words. Reference: 21st.dev Toolbar 19516 (surface
anatomy only, no copied code); proof: `test/record-views-toolbar-paint.test.mjs`.

`show/public-share.css` styles generic shared-link collections, including the bounded prose cover used when a card already carries text. When a focused item contains a reading column, the share's header, related cards and footer still span the page. File bytes remain the share owner's concern; this appearance layer never fetches them.

`show/candidate-field.css` supplies the content-first selection field: in-place reading, contextual selection and action controls, single/grid presentation, and bounded mobile conversation space. Domain records and requests stay in the consumer; the shared `ui/show/coss/candidate-field.tsx` consumes the existing MIT Coss primitives and the caller's protected media player.

`show/dockable-panel-style.ts` owns integrated versus detached panel appearance and is explicitly declared as public source. Shared sidebar consumes it without a Documents-specific stylesheet.

`show/editorial-link-card/EditorialLinkCard.module.css` gives the shared public link-card structure its surface, type hierarchy, focus/hover response, responsive sizing, and reduced-motion behavior. Landing-page article links and related-reading links consume the same appearance; their copy and destinations remain page DATA.

`show/beui-activity.css` supplies shared activity-row wrapping and reduced-motion-aware pulse appearance for the licensed BEUI StepRow consumer.

`show/media-review.css` adapts the shared playback/transcript owners for Expansion.

`show/layout-picker.css` draws the Layouts picker's thumbnails and the pane map (tools/screen-arrangement ArrangementNavigator): each pane tile with its dot (the accent dot marks the pane in view), the resize line on a pane boundary, the dashed square where a pane would be added or a dragged pane would land, and the dragged pane following the pointer, every colour a look token.
Transcript text and timestamps retain readable contrast in both themes; inactive
rows stay opaque, while accent borders and backgrounds identify the active segment.
Its editor inspector styling follows the licensed Diffusion Studio 0.200.0
panel-section and control-row anatomy: compact 11px controls, 28px fields,
fine separators, and a clear blue selected-tab/focus state. `show/diffusion/`
supplies the matching range-control appearance for the exact shared Diffusion
slider; behavior remains in `packages/ui/show/diffusion`.

`show/coss-workspace.css` provides wrapping values, scrollable long cells and row
action spacing for the licensed shared record table. Table behavior remains in ui.
It also gives the shared publishing chooser distinct platform, linked-account,
and supported-format surfaces, with compact count marks and a narrow-pane layout.
It is also the Tailwind compile input, so it defines the workspace `hover` variant: every `hover:` and
`group-hover:` utility matches a resting mouse (where the device can hover) and the chain the last tap landed in
(`data-touch-hover`, set by `ui/show/touch-equivalence`), so a finger reveals what pointing reveals.
Its theme also names the tones the shared Badge speaks in (`status-success`, `status-warning`, `status-error`,
`status-info`, `accent-purple`) from the worn look's own `--color-success`, `--color-warning`, `--color-error`,
`--color-info` and `--accent-purple`, so a toned chip draws with its tinted ground (test/badge-tones-in-workspace.test.mjs).

Success badges read paired `--badge-success-bg` and `--badge-success-text` roles from the palette resolver. It realizes
the existing 65% success tone and 15% tint as concrete RGB/RGBA values after the worn look's authored tokens, so
Tailwind's nested `color-mix()` fallback cannot turn the tint opaque under Dark Reader. Explicit paired-role tokens
remain editable. The existing shared Badge structure and fonts are unchanged; 21st.dev Button
138 was inspected for its paired foreground/background anatomy, with no copied code or replacement component.
An authored text or background role is preserved independently, including color formats the resolver does not
parse; only an absent role receives its derived default. These roles do not change the authored success tone.

Package-owned root look/visual layer for Bitfield Studio.

## Files

`show/schedule-calendar.css` styles the shared hour-lane slot preview, resize handle and non-working-hour shading. `ui/show/hour-grid/HourGrid.tsx` imports it; no calendar records or words live in this appearance file.

`show/text-highlights.css` is how each text mark kind looks (`::highlight(trillion-find)`, `trillion-citation`, `trillion-review`): only a background or underline over the marked words, their own element and colour kept. `ui/show/text-highlights/text-highlights.ts` imports it; the kinds are named in its `text-highlights.json`.

`show/live-composition.css` is the look of the live cut player (`ui/show/selection/LiveCompositionPreview.tsx`): the frame of the chosen shape, the picture layers over it and its playback controls; loaded through `scripts/workspace-looks.json`.

`show/public-app-capability.mjs` styles shared public capability cards and their native action controls. Message areas have room for long text; repeated text entries share responsive input/remove rows, secondary add/remove buttons, field errors and character hints. It inherits the consuming Screen Look's surface, text, border, focus and error tokens; the consuming app supplies only presentation DATA and words.

`show/public-app-editor.css` styles the Sites editor's Layers, Add and Sources side panel. The Sources list reuses the shared search field and presents studied-screen observations with their original links; its 21st.dev button opens the external catalog and does not imply an API connection.

The shared copy button's look is `show/copy-button.css`. Expansion's source-derived additions live in
`show/media-loading.css` and `show/aicss-activity.css`. Behavior and pinned
source/license records are in the matching `ui/show` folders. These are consumed
by Expansion's shared-controls build, not claims of live Trillion convergence.

| File | Purpose |
|---|---|
| `show/fonts/licences.json` | Which uses each face file in `show/fonts` is licensed for (`licensed_for`, e.g. `web`, `app`), with its foundry, terms, where to buy and the receipt. App builds carry only faces licensed for `app` (`ios/carry-licensed-faces.sh`); buying a licence is one edit here. `test/licensed-faces.test.mjs` refuses a face file it does not name. |
| `show/fonts/Look-Regular.woff2`, `Look-Medium.woff2`, `Look-SemiBold.woff2` | Trillion's own title face (family `Trillion`), made from Fraunces under the SIL Open Font License and tuned towards Recoleta; a face a look may choose as its `displayFontFamily`; Recoleta, the owner's choice, is the trillion looks' display face. |
| `show/fonts/Look-OFL.txt` | The SIL Open Font License the Trillion face is carried under, with the Fraunces Project's copyright. |
| `one-look-rules.json` | What every screen, page, widget and native view must take from the selected look, as DATA rules read by `scripts/check-one-look.mjs` (commit, deploy test, AI edit guard): fonts from `--font-primary`/`--font-display`/`--font-mono` (Typeface on the devices), no card with a bar down its left side, no raw-coloured button without the button face, no label shouted in capitals (`label-keeps-its-case`), no eyebrow line above a heading (`no-eyebrow`), no value shown as JSON text outside the shared value view (`values-through-the-value-view`), and no initials or round avatar outside the shared person mark (`initials-only-from-the-person-mark`). `kept` rows are files kept apart on purpose, each with why; `in_page` is what `scripts/visual-check.mjs` reads in every view it opens before a deploy. |
| `device-hosts.json` | Every device surface Trillion ships (web, Chrome extension, Mac, iPhone with its Share extension, notices and Live Activity) and how each wears the one look: `shared-parts` hosts run these parts themselves, `compiled-look` hosts read the look compiled into their language by `scripts/make-device-looks.mjs` (their `generated` rows, their `theme`); `source_roots` are checked by `scripts/check-device-hosts.mjs` against `stock_controls` and `look_literals` (a colour, face or theme decided in place, outside `look_files`) per language, each naming what to use instead; `surfaces` names the theme of a part whose ground the platform fixes (the Dynamic Island). A compiled-look host's `theme` is its first-launch look only: at run time it wears the look the person wears (`GET /looks/device`, `read-data/device-look-tokens.js`). A new platform (a watch, Android, Windows, glasses) is a row here, never a new design. |
| `things-to-store-and-run.json` | Source for editable look records, including optional Rillet Light and the current `midnight` default. |
| `show/` | Browser visual shell entry source. |
| `show/dashboard.css` | Appearance of the shared dashboard (`ui/show/dashboard`): greeting, stat cards, card grid, rows, feed, gallery, the card head's form button beside its more button, and the `spotlight` card (one thing large, its stages joined by the accent thread). It also draws one dashboard part alone (`.dashboard-piece`), as each of Home's parts is in its own pane; a words-only piece (the greeting) keeps the cards' inset from the pane's edges. |
| `show/attention-stack.css` | Appearance of the shared attention stack (`ui/show/attention-stack`): the big count, groups each headed by an icon, a title and a solid count badge, a filled button per thing, a sound player beside a thing that has one, all under the page's attention edge; under 34rem of its own width each thing stacks with its button at full width. |
| `show/one-at-a-time-queue.css` | Appearance of the shared one-at-a-time queue (`ui/show/one-at-a-time-queue`; a thing's own `body` in `.queue-card-body`): one focused column with the place in the list and a thin bar of how far the person got, one card with the next two edges of the deck behind it, the way to finish as the loudest thing on it (a full-width press, an inline form, or a calm note when it comes off by itself), the reasons folded under it, and Back, Open and Later along the bottom; the next card slides in from its side, never under reduced motion; under 30rem of its own width the card tightens and the reasons stack. |
| `show/needs-you-hold.css` | Appearance of what the hold draws inside the locked arrangement (`src/workspace/needs-you-hold.tsx`, `src/workspace/waiting-screen.tsx` on one thing): the quiet ways out under the held screen (set aside, turn off and what it costs, the stakes to choose from), and the held thing's own parts: a value to copy beside a step (`.waiting-value`), a saved login shown in place (`.waiting-login-in-place`) and the passage around the steps (`.waiting-words`). |
| `show/arrangement-lock.css` | Appearance of the locked arrangement (`screen-arrangement/show/arrangement-lock.tsx`): the one screen fills the window in the page's background on the notification layer, with a quiet Back over a screen asked for beside it and the caller's way out under it; while `html[data-arrangement-locked]` the page's arrangement, sidebar, notices and tours are not drawn. |
| `show/step-mark.css` | Appearance of the shared step mark (`ui/show/step-mark`): a round mark the height of a title line; to do is the step's number in a hairline ring, done is the look's success fill with a tick (never ink or the accent), unreadable is a dashed ring; checking is an empty ring that breathes slowly (off under reduced motion). |
| `show/steps-checklist.css` | Appearance of the shared steps checklist (`ui/show/steps-checklist`): count and two-pixel bar, one bordered list with hairlines, a round mark per row, a value on the right that wraps under the words when narrow, done rows muted and struck through. |
| `show/live-check.css` | Appearance of the shared live check (`ui/show/live-check`): quiet rows with a mark tile (turning while watched, a soft green tick when done), the line under, and a state pill. |
| `show/scan-code.css` | Appearance of the shared scan code (`ui/show/scan-code`): the code on a white tile any phone camera reads in every look, its words under it; in a guide row it sits under the row's buttons and is left out under 34rem of the guide's width, where the screen is usually the phone itself. |
| `show/write-page.css` | The Write screen's page (`.trillion-write`, set by `src/workspace/write-screen.tsx`): one reading column at most 45rem wide with generous margins, body text at 1rem with room between lines, and a block's own hint (Untitled on a new page's title) shown whenever the block is empty; loaded through `scripts/workspace-looks.json`. |
| `show/floating-corner.css` | Where the controls floating in a window corner sit (`ui/show/floating-occlusion/window-corner.tsx`): one group per corner, 1rem (or the safe area) from the window's edges, its controls side by side with one gap and the first at the corner itself; loaded through `scripts/workspace-looks.json`. |
| `show/nested-corners.css` | Nested corners, computed: a holder (marked `data-corner-holder`, or named by its own selector) states its corner (`--corner`) and the gap to what sits in its corners (`--corner-inset`); a follower (`data-corner-follows`, or named) takes `--corner-in`, the holder's corner less the gap, never below zero; a box whose corner follows what it holds takes `--corner-out` (`--corner-held` plus the gap). Holders today: framed expandable tabs (per size), the segmented control, a pane tab, the composer box, a floating window's glass frame, a pane's padded body, a floating panel, a notification card. Loaded last through `scripts/workspace-looks.json`; `scripts/check-narrow-widths.mjs` measures every screen against the rule (`corners-not-concentric`). |
| `show/notifications.css` | Appearance of the shared notification stack, dismiss, the unread dot and the notification center panel (full and compact) that fills whatever screen frame shows it. Each notification is the shared glance row (`show/listing-card.css` draws its tinted tile, the progress ring, title, chips, value and buttons), drawn bare inside the toast and the center row. Tones are CSS variables; behaviour is `ui/show/notifications`. |
| `show/touch.css` | How the page answers a finger, page-wide: no scrollbar is drawn anywhere, a press tints what was pressed (`data-touch-press`), no ring is drawn on a tapped pane (the selected pane's own frame is the one mark of the current pane; `data-touch-hover` from `ui/show/touch-equivalence` only drives hover looks), and resize edges (`[role=separator][tabindex]`) are never scrolled by the finger dragging them; controls answer a tap at once (`touch-action: manipulation`) and a held finger never selects a control's words; a field typed into by a finger is never under 16px, so a phone never zooms into it; loaded through `scripts/workspace-looks.json`. |
| `show/close-control.css` | The one close look (`.close-control`) every close wears, the pane's close and a tab's: a red X on a faint red ground wherever it is shown, the ground deepening when pointed at, tapped, pressed or focused, from the look's own `--color-error`; loaded through `scripts/workspace-looks.json`. |
| `show/rule-filter.css` | Appearance of the shared rule filter (`ui/show/rule-filter`): segmented chips (field, comparison, value, remove) on a row under the view bar, the builder (a Where / and / or column, the rule, a hover "…" per line; nested groups in inset boxes with the Not switch), the searchable value checklist with counts, the range popover as three rows that never share space (ends, track with room for its thumbs, typed ends), a grip on each line revealed on hover, and several words or phrases as removable tokens (`rule-filter-words`, `rule-filter-word`). Coss theme variables only. |
| `show/drag-reorder.css` | The shared sortable's motion (`ui/show/drag-reorder-list`): rows sliding out of the dragged row's way, the landing line (`--reorder-shift-duration`, `--reorder-shift-ease`, `--reorder-line`); reduced motion moves rows instantly. |
| `show/automation-preview.css` | The hover card of a control an automation stands behind (`ui/show/automation-preview`): its width, heading, one line of what it does, the still graph's box, "Open to edit", the dotted trigger and the quiet list of automations under a setting. |
| `show/switch.css` | The one on/off switch (`ui/show/switch`): a pill track whose gradient slides from off to on and a white pill thumb that follows it (21st.dev 21948, MIT); sizes per `data-size`, reduced motion without animation. |
| `show/chat.css` | How the chat part (`tools/chat`) shares its frame: list beside the conversation from 40rem of the frame's own width, taking turns below it with a Conversations button back to the list. Surface tokens only. |
| `show/chat-thread.css` | One conversation drawn as a chat (`tools/ui/show/chat/ChatThread`, a pursuit's Messages and every list's Chat view): centred column, newest at the bottom with the box pinned under it, day names, runs of one speaker (theirs left under picture, name and time; the reader's right in the primary ink), quoted replies, shared things as compact cards, reaction chips on a bubble's edge, tools beside a bubble on hover, focus or a tap, a "New" line, the button back to the newest; a list drawing a chat fills its place. Surface tokens only. |
| `show/mention-picker.css` | The look of what `@` shows (`ui/show/mention-picker`): the kind row above (each kind's icon in its colour), faint kind headers, and each thing with its kind's icon in a soft disc of its colour. Colours ride `[data-colour]`; loaded through `scripts/workspace-looks.json`. |
| `show/record-chip.css` | The look of the one live chip for a mentioned thing (`ui/show/record-chip`): a soft pill in its kind's colour, the kind's icon, then the name, on the line of the words around it; hover and focus deepen it, a chip that opens nothing is drawn still. Loaded through `scripts/workspace-looks.json`. |
| `show/record-kind-appearance.json` | How each kind of record looks wherever it appears (icon, label, tone by `record_kind`, with a fallback for a kind nobody styled): the record-kind mark, and every kind `@` offers from a person's own records (`src/work-mentions.mjs`). |
| `show/command-palette.css` | Find anything as a cmdk-style palette: the search field is the palette's top line with no box or focus ring of its own, larger words; result rows are one compact line with their icon. |
| `show/search-field.css` | The one search box (`ui/show/search-field`): the icon inside the start of the box that never takes a press, the toolbar-group surface. |
| `show/floating-menus.css` | The one surface and row anatomy of every floating menu and popover (`ui/show/action-menu`, the rule-filter popovers, the sidebar's "Add a list" picker, the `expandable-tabs` badge and detail): scale entry, left-aligned rows with icon, label, hint and check, a 20px grip seen on every reorderable row (at 60%, full strength on the row under the pointer, dimmed while dragging), the search box; and on a phone (`ui/show/phone-sheet`) the same menus, popovers and selects as a sheet at the bottom edge: dimmed page, full width, round top corners, a grip a swipe down closes, rows of a finger's size above the home indicator. |
| `show/navigation-preview.css` | Appearance of the navigation hover preview card (`ui/show/surface-preview`: opaque surface, heading that opens the screen, open/close motion from the trigger side) the glance mode (`data-mode="glance"`: summary line, In progress and Recent lists, actions footer) and of a live badge on a collapsed rail icon (`ui/show/surface-badges`): an unread notification is a small red dot (`.sidebar-rail-dot`), a number there is the same quiet grey pill as on the open sidebar (`.sidebar-rail-badge`); red is kept for notifications. Which mark a badge gets is the sidebar's DATA (`tools/sidebar/read-data/sidebar-badge-marks.json`). |
| `show/file-preview.css` | A file shown by `ui/show/file-preview` fits its host box: the player box is a size container and the shared player takes the widest size whose height fits (video by its own shape, `--media-aspect`), centred; a sound's player is a card no wider than 40rem. A markdown file reads as a document (`.file-preview-markdown` over the renderer's `doc-*` parts: headings, lists, quotes, code blocks, rules, links). |
| `show/file-preview.css` (`.kept-files`) | Files a run made (`ui/show/file-preview/KeptFiles.tsx`): each in a framed box of fixed height the player fits, its name and Open along its foot. |
| `show/media-preview.css` | Appearance of `ui/show/media-preview`: placeholder colour, the shimmer sweep (adapted from 21st.dev 19999, still under `prefers-reduced-motion`), picture fade-in, document pages read from the top, waveform bar colour, the text passage (its own lines, or a markdown note as its words: bold heading, ruled quote) held to whole lines below any controls its host floats over the top (`--media-preview-overlay-top`), and the type mark. Fills whatever box its host gives. |
| `show/status-overview.css` | Appearance of `ui/show/status-overview`: stat cards, the proportional strip, section lists and the secondary card. Every tone arrives as `--status-tone` from the record-kind palette, so no rule names a tone. |
| `show/action-row.css` | Appearance of the shared action row (`ui/show/action-row`): one rounded track (16px, concentric with 12px buttons and 4px padding) on a raised surface, every action the same weight, icon first, the hovered or focused action opening to show its name. Page surface, line and text variables only. |
| `show/fact-chips.css` | Appearance of `ui/show/fact-chips`: 26px rounded chips with a leading icon, and the hover card each opens (details list, tag editor, actions). |
| `show/edge-fade.css` | `screen-edge-fade`: a scrolling list of text fades out at its top and bottom edges; where scroll-driven animation exists, an edge fades only while there is more text beyond it. `[data-pane-cut]`: a pane dragged shorter than its screen's layout height blurs and fades out its foot over `--pane-cut-fade` (screen-arrangement `pane-sizes.json`); across, a screen always reflows to its pane. |
| `show/opened-beside-list.css` | A list with one item opened beside it (`data-opened-beside-list` on the row, `data-opened-list` on the list, `data-opened-item` on the opened item; Posts): in a pane under 760 px the opened item takes the whole pane and the list returns when it closes. |
| `show/sidebar-bar.css` | `sidebar-bar`: the thin sidebar bar's icon buttons and icons take the sizes its DATA sets (`--sidebar-bar-button`, `--sidebar-bar-icon` from `tools/sidebar/read-data/sidebar-bar.json`), over the shared button's own size. |
| `show/work-state-looks.json` | How each work-tree state reads to the person (label, tone, and `working` for a state someone is doing now, drawn with the loading mark) and which overview section it belongs to (Needs you, Moving, Finished lately, Not started), in the order sections and groups appear. Read by the Mac work tree's states, by Trillion's AI work screen for a job's status (`open`, `taken`, `blocked`, `finished`), and by the Work map for every record's state (a decision's `needs_decision`/`needs_outcome`/`closed`, an AI's `available`/`full`/`stale`/`paused`, a goal's `ended`); `settled` marks a state that counts as done in a map card's progress. A new state is one row. |
| `look-over-time.json` | DATA: how a screen look changes over the day: the record it lives in (`screen-look-over-time`), the most points, how often a screen repaints, how words stay readable while two looks blend (`keep_readable`: the ground colour and the least contrast; a colour that would fade into the blended ground shows as whichever of its two colours reads better), the sun anchors (sunrise, sunset, first and last light, each an altitude and a side) and the starting plans (Evening dims to black, Follow the sun, Only late at night). |
| `read-data/look-over-time.ts` | Pure: which two looks a plan has the screen between at a moment and how far along (`lookAtTime`, in the plan's or the device's zone, clock and sun points, holds), when a hold ends, the sun's crossing at a place, a plan read back and changed with plain-word refusals (`readLookPlan`, `changeLookPlan`), said in words (`sayLookPlan`), and two looks' values blended (`blendValue`, `blendLookValues`: colours in OKLab, numbers moved, any other value switched halfway); exports its colour helpers (`colourOf`, `contrast`, `over`, `Rgba`) for see-through and Ambience. |
| `read-data/browser-chrome-colour.mjs` | Pure: the colour a phone's status bar and the browser's own bar take for a page (`browserChromeColour(palette)`: the worn look's `--bg-primary`, else `--surface-base`, only when it is a plain colour, `PLAIN_PAGE_COLOUR`). The server page shell writes it as the first bytes' `<meta name="theme-color">` and `ApplyCurrentScreenLook.tsx` `paintBrowserChrome` keeps that tag on the worn look whenever it changes. |
| `read-data/look-now.ts` | Pure: the one answer to which look a screen wears now (`lookNow`: the worn look, or the plan's blend at this moment in this device's zone), asked by the workspace page (`ScreenLookSurface`) and every self-painting page (the file view an AI app draws), so no two surfaces wear different colours at the same moment. |
| `see-through.json` | DATA: how see-through the page's surfaces turn while something moves behind the whole page: the surface variables (`grounds`: the page's and the panes' colours; cards, fields and buttons stay solid), the blur that softens what is behind into glows (`behind_blur_px`, set as `--page-backdrop-blur`), the words variable, the least contrast words keep over them whatever is behind (judged over black and white behind), the least always let through and the search step. |
| `read-data/see-through.ts` | Pure: `leastCover(ground, words)` (the least cover of a surface colour that keeps words readable over anything behind it) and `seeThroughValues(values)` (a look's values with each ground colour see-through by its least cover); used by `PaintChosenScreenLook` while the page backdrop shows. |
| `show/theme-toggle.ts` | `toggleTheme()`: switches the page between light and dark by writing the Theme record (`look-follow-system.json`) through `pickMode`, as the Theme control does; the painter in `ScreenLookSurface.tsx` keeps the switch while mounted (`keepThemeToggle`). The keymap's `toggle-theme` row (Option+M) runs it. |
| `show/look-over-time-screen.tsx` | The Screen look over the day screen (`tool:screen-look-over-the-day`, `/look-over-the-day`, a module): on switch, today's colours as a strip with now marked, what the screen is doing now, starting plans, one row per point (a time or the sun with minutes, and the look), Hold this look / Let the plan carry on, Use the sun where I am. |
| `read-data/screen-look-record.ts` | A look as a `{ address, payload }` record, pure: the record, its `.look.json` file, reading a file back, a name as an id, and `changeScreenLookTokens` (each token keeps its kind and bounds). Shared by the page and the Worker's looks owner `src/looks.mjs`. |
| `read-data/tokens-on-element.ts` + `tokens-on-element.json` | The look tokens one element wears, one row per property with the word the card says (Fill, Text, Border, Corners): a token counts on a property only when changing it changes that property of the element (the caller answers that, in a browser by setting the token's page variables from `resolveScreenLookCssVariables` to another value and reading the element), the one the element's own classes name first (`variablesInClasses`). Pure; which properties count, their order and words are DATA. Used by `src/workspace/point-at-anything.tsx`. |
| `read-data/device-look-tokens.js` | Pure, dependency-free: a resolved palette split into what a device that cannot run CSS carries (`paletteTokens`: plain colours, lengths in points, faces by role; `deviceLook`: the same with colours as 0-1 channels and the primary button), and the colour readers (`channelsOrNull`, `channels`, `unitChannels`, `fontFamilies`). One owner for two roads: `scripts/make-device-looks.mjs` compiles the first-launch palettes, and the looks owner `src/looks.mjs` `device` hands the worn look to every device at run time. |
| `read-data/resolve-screen-look-palette.js` | The one resolver from a look's tokens to its concrete palette (CSS variable name to value), dependency-free so the Worker, the pages, the browser and `scripts/make-device-looks.mjs` all run it. A look may be based on another (`based_on`, the base's address; `layerScreenLookTheme`, or the optional second argument `lookup(address)` of `resolveScreenLookPalette`): its tokens are the base's with its own laid over them, matched by key, so a look stores only what differs; a base no look has, or a circle of looks, is refused (`test/look-based-on.test.mjs`). A look may name its dark counterpart (`dark_look`, an address; `resolveScreenLookSchemes(theme, lookup)` answers `{ light, dark }`, dark null when there is none): the same token keys with dark values, worn by a page under `prefers-color-scheme: dark`; a look based on another wears the base's dark look unless it names its own. It writes the look's faces as `--font-primary` (text), `--font-display` (titles and quotes) and `--font-mono` (code, from `monoFontFamily`). It owns the radius ladder (card, control 0.75x, chip 0.375x), the nested-corner rule (`nestedCorner`, `holdingCorner`), the spacing rhythm (`--space-unit`, `--space-<n>` from `spacingBase`) and the button look: corner = control radius, fill/text from the primary button colours, and the depth written as `--button-highlight`, `--button-shadow`, `--button-pressed-highlight`, `--button-pressed-scale`. It also owns, for every look: depth (`--surface-1..3` surface steps, `--surface-edge`, `--elevation-1..4`: a lit top edge on a dark ground, two soft drops in the look's `--shadow-tint` on a light one; `--surface-shadow` / `--surface-shadow-raised` are elevation 1 and 3); type roles (`--type-<role>-size/-leading/-tracking/-weight` for display, title-1..3, heading, heading-xs, body-lg, body, body-xs, label, caption, micro, sized by the font-size tokens); one focus ring (`--focus-ring-color` in the look's ink, `--focus-ring-width`, `--focus-ring-offset`, `--focus-ring-glow`, the three-layer `--focus-ring` and `--focus-ring-danger`; `--border-focus` is the ring colour); motion (`MOTION`: `--motion-instant/fast/base/sheet/slow` scaled by `--motion-scale`, which `show/surfaces.css` lowers to almost nothing under reduced motion, `--ease-enter/exit/move/snap/overshoot`, and a sampled `--ease-spring` with `--motion-spring`; `tools/ui/motion/animation.ts` reads the same `MOTION`); and glass (`--glass-blur`, `--glass-saturate`, `--glass-backdrop`). The quieter words, lines and fills are one ink ladder: `--ink` (the text colour) and `--ink-1..9` at opacities 0.03, 0.05, 0.08, 0.1, 0.16, 0.32, 0.54, 0.72, 0.92; `--glass-bg-secondary/subtle/hover/active`, `--border-primary/secondary` and `--text-dim/ghost/muted/subtle/tertiary/secondary/strong` read their step, so a look names only its ink. `show/coss-workspace.css` maps Tailwind's `text-xs/sm` (and the tracking of the larger sizes), `shadow-xs..2xl`, `ease-*` and the default transition onto these, so every shared part takes them without a class change. References (inspiration only, values read from shipped CSS): Linear's dark surface levels and edge highlight, Notion's warm two-layer shadows, Claude's focus shadow and duration ladder, ChatGPT's role type tokens and curves (`~/Documents/rea-sites/design-systems-2026-10-17/trillion-gap-list.json`). |
| `read-data/resolve-chosen-screen-look.ts` | The one rule for which look a screen wears: this device's own look while the looks hold it, else the account's choice, else the first look. Pure. |
| `do-work/device-screen-look.ts` | A look kept on this device only (browser storage, one `{ look_id }` record, followed by every tab); `wearScreenLook` sends a choice to this device or to the account. |
| `do-work/screen-look-records.ts` | The person's own looks in this page's records: keep a look among them, open a look file and wear it; the app's looks stay apart. |
| `look-follow-system.json` | DATA: the Theme control's modes (Light, Dark, Automatic) and their words, and the record they live in (`screen-look.follow-system`: the mode and the looks worn for light and for dark). |
| `read-data/look-follow-system.ts` | Pure: whether a look is light or dark by its own ground colour (`kindOfLook`), the look a mode wears now (`followedLookId`, Automatic following the computer's appearance), and the record after a mode is picked (`pickMode`) or a look is pressed (`pressLook`). |
| `show/use-system-dark.ts` | Whether the computer's own appearance setting is dark, and a change of it; read only for the Automatic mode. |
| `show/use-screen-looks.ts` | The looks a person can choose (app looks with their own over them) and the one worn, read the same way by every chooser and by the page painter. |
| `show/use-screen-look-choices.ts` | What every chooser does: wear, keep on this device or follow the account, edit, copy, save, and the corner Look button preference (`screen-look.corner-button`). |
| `show/ChooseScreenLook.tsx` | The Screen look card grid: every look drawn in its own colours, Edit, Create a look, Download, Open a look file, and the Only on this device and Look button in the corner switches. |
| `show/ScreenLookPopover.tsx` | The small Look chooser (the Mac's Look popover): Look button, short swatch list, Edit and New look, the Only on this device switch; turns into the editor in place. |
| `show/ScreenLookSwitch.tsx` | One chooser setting: the shared ui Switch with its name and one line of what it does. |
| `show/CompactScreenLookThemeEditor.tsx` | The look editor: the look's name and every value drawn through the shared `ui` TuningPanel (colour swatch with its wheel and typed code, a track with a small picture of the size or corner, fonts drawn in their own face), rows taken from the look's own tokens and sections; a card of real controls in the draft's colours beside the values (above them in a narrow pane). While it is open the whole page wears the draft (`use-screen-look-choices.ts`), so every move shows at once; Keep this look stores it. |
| `../screen-looks/read-data/look-tuning.json` | How the look editor draws each kind of value (control per kind, the small picture a number gets from the variable it sets, the font faces offered). A new kind, picture or face is a row here. |
| `tint-rules.json` | DATA: any-tint looks. The roles (a look token key, a pinned CSS lightness and a chroma limit per scheme), the schemes, and the chroma under which a picked colour is neutral. A new role or scheme is a row here. |
| `read-data/tint-look.ts` | Pure: from ONE picked colour keep only the hue and derive every role's token as `oklch(L C H)` with the lightness pinned and the chroma clamped to the role and to the sRGB gamut (`tintLook`), so contrast holds by construction; a near-grey pick is neutral on purpose; `screen-look-record.ts` `tintScreenLook` wears it through the look owner. |
| `type-registers.json` | DATA: typographic registers (compact, editorial) as the look token values each sets. A new register is a row. Which screens wear which is the person's look rules (`where-looks-apply.json`, by `place`). |
| `read-data/type-register.ts` | Pure: `wearRegister(theme, id)` swaps the look's type roles together through `changeScreenLookTokens`; `save_look` takes `register` and `tint` (tintScreenLook) and applies them before the tokens named one by one. |
| `show/ScreenLookSurface.tsx` | Page-wide look styles, the worn look painted on the page (or, while the person's look plan is on and not held to the worn look, the blend of the plan's two looks for this minute, repainted every minute on the device with nothing written; a look shown for a moment, the editor's draft, wins over both), and the Look popover floating bottom-right while the person keeps it on (portalled, so a hidden host still shows it). |
| `show/ScreenLookFullSurface.tsx` | The Screen look page an app places as a whole screen: heading plus the card grid. |
| `show/loading-mark.css` | The one loading animation (tools/ui/show/loading-mark): the needle stitching the accent thread, its ~300 ms wait before showing, the highlight crossing the loading rows, and the still version for reduced motion. |
| `show/border-beam.css` | Appearance of the shared border beam (`ui/show/border-beam`): the look's thread travelling round a working box's border with a soft bloom, its colour, width and turn time as variables, its ~300 ms wait and fade, and a still faint ring for reduced motion. |
| `show/catch-up.css` | Appearance of whether every copy is in step (`ui/show/catch-up`): the tinted pill and its icon form, the dot that breathes while work goes on and the ring that fills to a measured percent (both still for reduced motion), the panel's padding and popup height, and the two versions view: a column per version with its head when there is room, one stacked list under 32rem by container query. Tones are the plain tone words (good, attention, bad, info, quiet). |
| `show/file-field.css` | The shared file field (`ui/show/file-field`): a low dashed drop box beside "Choose from your files", the upload line with its share done, the chosen file's chip with its remove button, and the chooser popover's size; loaded through `scripts/workspace-looks.json`. |
| `scripts/make-device-looks.mjs` | Carries the one look from the screen-look themes into every device host that cannot run them (`device-hosts.json` `generated` rows name the file and its emitter: `swift-palette`, ...). Moved byte for byte from trillion-apps `web/scripts/`. |
| `test/look-font-fallback.test.mjs` | A look that names its face as a raw CSS variable still gets the shipped face in the resolved palette. Moved byte for byte from trillion-apps `web/test/`. |

## Rules

- Root executable source is declared with `source_bytes.address_label` pointing at the live package entry-byte record.
- Integrity metadata may remain metadata, but it must not be selected by the scene projector as code source.
- Visual policy stays package data; the platform shell remains a generic thing-to-put-on-screen runner.
- Runtime Kit package-set folders are not source authority after admission; restore/reseed from this package source into the log.
- The editable look list is the derived `package::screen-look::published-records` feed over `current-item/published-record/screen-look-editable-theme` records, not a hand-maintained UI fallback.
- A device may keep its own look over the account's (Only on this device, in the card grid and the popover). While it does, choices go to this device only and the account's look is never written; turning it off forgets the device's look and the device wears the account's look again. Looks the person saves always go to their account's own looks.
- The card grid previews each look from its resolved surface and accent colours. A choice repaints the page at once (PaintChosenScreenLook) and stays selected after a reload, from the account record or this device's own look.
- Settings uses shared `ui` buttons for selection and edit/create actions, with reduced-motion styling on the preview cards.
- Shared public auth-screen styling lives in screen-look as generic root visual
  CSS. Account-like package sets can provide branded markup and still get the
  same responsive split/mobile card, background wash, form sizing, and Look
  control spacing without duplicating package-local CSS.
- Auth-screen form controls are normalized in screen-look too: labels are grid
  rows, inputs are full-width bordered controls, buttons are full-width
  centered actions, and the mobile Bitfield wordmark is clamped so it does not
  push the sign-in card off-center.
- Account auth copy and brand alignment also live here: the Bitfield wordmark is
  centered in the responsive card, the wide split keeps brand/form composition,
  and the sign-in headline uses a lighter Bitfield-appropriate weight.
- `show/event-invitation/` composes the domain-blind `ui` invitation structure
  with screen-look-owned contrast, typography, borders, action, surface,
  responsive, and reduced-motion roles. Product callers supply only real event
  facts, media, copy, and actions.
- `show/morphing-ribbon/` owns the exact 736×414 background, forest ribbon,
  type pairing, grain, and shadow translated from saved X post
  `2042290581750059141`; its shape and motion behavior come from shared `ui`.
- `show/beautiful-ui-controls.css` owns the MIT BeautifulUI-derived DOM composer,
  choice-list and dialog appearance consumed by Expansion. Full notice is
  `show/BeautifulUI-LICENSE.txt`; source provenance lives in
  `<design-systems>/beautiful-ui/DESIGN-SYSTEM.md`.
# Grouped media records

`show/coss-workspace.css` provides `coss-grouped-media` and full-width group headings for the licensed shared media cards. Columns fit narrow containers; the consumer supplies grouping and record data.

`show/floating-workspace.css` supplies shared bounded floating conversation appearance, dark/light tokens, hidden measurement and responsive bounds for official react-rnd around source assistant-ui.

`show/nested-navigation-style.ts` supplies the shared nested navigation appearance mounted by `packages/ui`. It keeps compact course branches and selected lesson rows legible inside a mobile bottom sheet.

## Key Types / Functions

| Name | Shape | Role |
|---|---|---|
| `resolveChosenScreenLook` | `(looks, accountChoice: string, deviceChoice: string \| null) => { chosen, onThisDevice }` | Which look is worn; device first while the looks hold it. |
| `wearScreenLook` | `(lookId: string, onThisDevice: boolean) => Promise<void>` | The one way a chooser changes the look; while the look plan is on it also holds the worn look until the plan's next point. |
| `lookAtTime` | `(plan, now: Date, deviceZone) => { from, to, t, since, next, held } \| null` | Which looks the plan has the screen between now. |
| `changeLookPlan` / `readLookPlan` / `sayLookPlan` | `(plan, change, lookIds) => LookPlan` (throws plain words) / `(value) => LookPlan \| null` / `(plan, nameOf) => string` | The one way every screen, tool and AI changes, reads and says a plan. |
| `blendLookValues` / `blendValue` | `(a, b, t) => values` / `(a, b, t) => string` | Two looks' CSS values at `t`. |
| `applyScreenLookValues` / `previewScreenLook` | `(lookId, values)` / `(theme \| null)` | Paint resolved values on the page; show a look for a moment (the editor's draft) over the plan and the worn look. |
| `readDeviceScreenLook` / `keepScreenLookOnThisDevice` / `followAccountScreenLook` / `subscribeDeviceScreenLook` | storage-backed | This device's own look and its listeners. |
| `useScreenLooks` | `() => { looks, own, chosen, onThisDevice }` | The one read of looks and the worn look. |
| `useScreenLookChoices` | `() => ScreenLooks & { editing, pending, cornerButton, choose, setOnThisDevice, editChosen, copyChosen, saveEditing, ... }` | Shared chooser behaviour. |
| `CORNER_LOOK_BUTTON_PREFERENCE` | `'screen-look.corner-button'` | The person's workspace preference that shows the corner Look button. |
| `ChooseScreenLook` / `ScreenLookPopover` | React components | The card grid and the small popover. |
| `resolveScreenLookPalette` | `(theme) => { [cssVariable]: value }` | The concrete palette a screen wears, button depth variables included. |
| `nestedCorner` / `holdingCorner` | `(outer, gap) => max(0, outer - gap)` / `(held, gap) => held + gap` | The nested-corner rule as numbers, the same as `show/nested-corners.css`; `scripts/make-device-looks.mjs` writes it into every compiled device palette (`LookPalette.nested(in:gap:)`). |
| `resolveScreenLookSpacing` | `(theme) => { base, steps: { [n]: base * n } }` | The spacing rhythm: one step (the look's `spacingBase`, 4px when it names none) and the steps parts use (1-6, 8, 10, 12, 16), written onto the page as `--space-unit` and `--space-<n>`. |
| `resolveScreenLookButton` | `(theme) => { radius, fill, fill_pressed, text, sheen: { top, bottom }, border, highlight, contact, shadow, pressed_highlight, pressed_scale }` (lines are `{ offset_y, blur, color }`) | A look's primary button as plain values; the web, the Chrome extension and the iPhone apps' `ios/Shared/ButtonLook.swift` all come from it. |

## Dependencies

**Depends on:** `#workspace-records` (the workspace's records: inputs `editable-screen-look-themes`, `own-screen-look-themes`, `current-screen-look`, workspace preferences), `tools/ui` (Button, Switch, Text, Icon, AnchoredOverlay, notifications, Kibo file dropzone, file download), browser storage for a device's own look.

**Depended on by:** `src/workspace/main.tsx` (page surface, and the Screen look page as entry `screen-look`, the screen of tool:screen-looks), `src/looks.mjs` (the looks owner every AI and the Marketplace reach: `read-data/screen-look-record.ts`, `read-data/read-editable-screen-look-themes.ts`, `read-data/resolve-screen-look-palette.js`), `src/workspace/guide-screens.tsx` (the card grid lent to the Account screen), the Mac media workspace (`mount-screen-look-surface`, `mount-screen-look-full-surface`), tests `test/looks.test.mjs`, `test/screen-look-on-this-device.test.mjs`, `test/screen-look-popover.test.mjs`, `test/workspace-input-writes.test.mjs`.

`show/coss-workspace.css` also names the common status tones (`success`, `positive`, `warning`, `attention`, `error`, `danger`, `bad`, `info`, `neutral`, `muted`) as aliases of the record-kind palette (`--record-kind-<tone>`), so a state whose look says one of them draws in a real colour on a map card, a chip or a line instead of falling back to grey.

`read-data/look-scheme.ts` is the pure, JSON-free question "is this look light or dark": `screenLookScheme(variables, groundRole)` reads the look's own ground colour (with `parseColour`, `colourOf`, `contrast`, `toLinear`). `look-over-time.ts` re-exports it and `show/ApplyCurrentScreenLook.tsx` asks it with the plan's ground role; a public share page's script (`src/workspace/share-view.tsx`) imports only this file, so the share bundle carries no look-over-time plan data. `show/chart.css` holds the chart roles (ring centring, phone wrapping of the readings and legend).

`show/timed-text-style.ts` owns the existing caption and transcript word colors, current-word highlights, hover behavior and passage looks. Shared UI `inline-text-action` supplies the interaction; media playback supplies timing and words. No new appearance was introduced. It also owns the narrow caption band: a picture narrower than `captionReaderLook.narrowFrame` (480px, a phone's inline player) shows `narrowLines` (1) caption line across its width (`narrowInset` 8px from each side) at `narrowFontScale` (0.86) of the viewer's chosen size, laid out by `captionShellClass(..., band)` beside one settings button (`captionSettingsClass`, hidden with the play controls); the full caption toolbar (move, centre, background, colour, smaller, larger) shows only after that button is pressed, and the same button closes it. Mechanics from the inline players of Headspace (https://mobbin.com/screens/418cba49-c2c1-46ff-91cb-86242a022b5d: one caption line just above the scrubber, no caption chrome) and On (https://mobbin.com/screens/1b8f2290-5ce8-4486-a87a-7b3bf97b5475: caption choices behind one control in the bar), inspiration only. `playerFillsWindowClass` is how a video player looks while it fills the window (data-fills-window, set by media-playback when the browser gives the player no fullscreen of its own, as on an iPhone with an embedded player): fixed over the whole window at its live height (`h-dvh`), square, with no frame; its stacking is ui layer-order `playerFillingWindow`.

`colour-ladder.json` + `read-data/colour-ladder.ts` decide what a look does with a value it cannot draw: a colour with a channel out of range, a wrong-length hex, an unknown word, a number past its own bounds, or text that could close a style rule takes the next rung (the default look's colour for that token, then a neutral grey; the nearest bound; the default) instead of failing the look. Saving through `save_look` stays strict and refuses with words; both use the same `isColour`. Proof: `test/colour-ladder.test.ts`.

`theme-inputs.json` + `read-data/theme-from-inputs.ts` make a whole look from three picks (base, accent, contrast 0-100): every colour token is derived in OKLCH from role rows, written as `#rrggbb`, and held to contrast floors by moving ink away from its ground. `save_look` takes `colours: { base, accent, contrast? }`. It builds on `read-data/tint-look.ts` and `tint-rules.json` (the any-tint look owner). Proof: `test/theme-from-inputs.test.ts`.
