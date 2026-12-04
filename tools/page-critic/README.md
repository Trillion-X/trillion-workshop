# tools/page-critic

Judges a public page against the saved craft rules at every width they name, and keeps a picture of each width with every finding boxed and numbered.

## Files

| File | Purpose |
|------|---------|
| `part.json` | What other parts and tools may use from this part. |
| `do-work/critique-a-page.mjs` | Opens the page in a headless browser at each width, scrolls it once so lazy pictures and frames load, measures it in the page (and again inside each embedded frame, of any origin, for the rules that say `in_frames`), watches embedded live demos for up to `wait_seconds`, forces each control's hover look through DevTools, asks each link once, boxes every finding and photographs the whole page; prints one JSON line. |
| `on-this-computer/ask-the-design-judges.mjs` | `tool:ask-the-design-judges-about-a-page`: applies a person's grade rules (their `grade_rule` rows, facts given as `rubrics`) to one rendered page at each width given. A rule's `reads.kind` picks how the page is measured (`boxes`, `link-colours`, `accent-words`, `nav-links`, `controls`, `focus-ring`, `hover-card`, `text-lines`, `card-pictures`, `price-rows`), `state` writes the reading in words and `says` what to change. Measured first, model second: a rule with `fails_when` (comparisons `lt`, `gt`, `eq`, `ne`, `not_in` between reading values or literals) is decided by numbers; a rule with a `question` is asked of a small model through `tools/ask-a-small-model-for-a-verdict` (`judgeContent`). Each rule must get every known case (`calibration`) right first, or it is refused; `reads.ask_only_when` keeps a reading a rule is not about from being judged. `fails_when` may also be a list of such lists, any one of which fails; `matches` tests words against a regular expression (a person's voice-law patterns). `reads.none_means_not_applicable` marks a part many pages lack (a card list, a price row). `sign_in: { kind: 'held-session', descriptor }` reads the page with its own origin's cookies from the proof session on that descriptor (4 from the engine's signed-in row, 0 from a vault pipe, with the request then named as the first argument); `open_by` presses one named navigation control first, for an app screen with no address. Prints `{ said, url, findings, verdicts, calibration, not_applicable, not_read, refused }`. |
| `what-this-tool-does-and-how-to-run-it.json` | The Workshop row Trillion reads for this folder: `tool:critique-a-public-page`, which packs `do-work`, `read-data` and `tools/headless-browser`'s `devtools.mjs` and `quiet-switches.json`. |
| `test/` | The critic run against planted local pages (Playwright's Chromium, `test-helpers/chromium.mjs`). |
| `read-data/page-craft-rules.json` | The craft rules as DATA: the widths, each rule's words and thresholds, and the selectors each rule reads. |

## Key Types / Functions

| Type | Signature / Shape | Role |
|------|-------------------|------|
| command | `node do-work/critique-a-page.mjs --url <page> --out <folder> [--fresh-within-days N] [--demo-url-pattern <regex>] [--rules <file>] [--browser <path>]` | One page, every width. |
| output | `{ url, findings_count, findings: [{ rule, width, says, text?, selector?, rect?, picture }], widths: [{ id, picture, findings }] }` | What was found, and where the marked pictures are under `--out`. |
| rule row | `{ id, says, widths?, ...thresholds }` | One craft rule; `id` picks its measurement, `says` is what a person reads. |
| `MEASURES` | `{ [rule id]: rule => [{ values, element }] }` (run inside the page) | `control_name` (browser-computed name from Chromium's accessibility tree for DATA-selected controls), heading_measure, body_width, eyebrow (short text immediately before a heading and under 60% of its size; case and letter spacing do not exempt it), `repeated_supporting_text` (exact heading repetitions, compact caption fragments adjacent to headings, and DATA-configured production/evidence commentary; preserves accessibility-linked text, status, controls, and sentence-shaped teaching prose), edge_padding, overflow_outside_container (a field, image, table or line reaching past its container or the browser edge, checked down to 240px), broken_anchor, card_cannot_open, stale, endless_scroll; test_data (placeholder words, edition hashes, long hex ids, example.com or proof+ addresses, a "real product screenshots" line, in visible text and alt text), tiny_images (a content picture or clip under a share of its space, a screenshot shrunk so its text is unreadable, or a picture stretched past its own size), duplicate_cards (siblings titled the same once hashes are taken away), stale_demo (looping clips that do not load or have no length); broken_link and no_hover are measured from outside the page, and so is the demo half of stale_demo (`watchDemos`: a frame whose address matches `demo_url_patterns` that cannot be reached, answers 4xx/5xx, shows an error phrase or alert, or is still empty after `wait_seconds`). |

`measurement_templates.rendered_label_size` supplies an optional rule definition for a caller-selected SVG teaching-label scope. The existing `rules` array is the public page critic's automatically executed policy at every configured width; it cannot hold an unconfigured selector/minimum without turning a lesson-specific bound into global policy. A consumer instantiates the template with `selector` and positive finite `min_height_px`, then passes it to the same `pageCraftMeasures` engine. There is one measurement implementation, in `measure-rendered-label-size.mjs`; this adds no second verifier or decision registry.

The result retains `rendered_labels` for readable as well as too-small labels. It measures individual SVG character heights perpendicular to their screen-transformed baseline, rather than treating a rotated or multiline union box or sideways shear as readable type height. Hidden ancestors are excluded; unavailable geometry is a finding. This is a configured size check, separate from containment, clipping, contrast, glyph shape or comprehension. A consumer selects its own diagram parts and keeps its own bound; the shared template has no universal minimum or default label selection.

## Control hit areas

A caller can set `reads.minimum_hit_size` on a `controls` rule when the question concerns the area that receives a pointer, including an enabled `::before` or `::after` expansion. The value is the owner's positive finite minimum in CSS pixels. The existing visible-box reader remains the default when that value is absent.

The optional reader uses Chromium's actual pseudo-element geometry and hit observations. It records an observed minimum square only when the requested CSS-pixel grid and boundary points all target the same control. An insufficient possible region can establish a small target. Clipped, overlapping, nonrectangular or unsupported geometry that does not yield a witness stays in `not_read`; failed samples do not prove that no acceptable target exists. Visible dimensions are retained separately. This measurement is not a continuous-geometry proof or a future-state guarantee.

The owner supplies its existing `fails_when` comparison, calibration cases, selectors and widths. For example, an owner whose minimum is 24 uses `reads.minimum_hit_size: 24` and its existing `smaller < 24` comparison. The reader does not introduce a global minimum or declare a rule qualified without its calibration.

## Frame, reduced-motion and page-order rules

Rows of `read-data/page-craft-rules.json`, each one line a person reads, measured in `do-work/measure-page-craft.mjs`:

| Rule | Fails when |
|------|------------|
| `first_screen_title` | No h1 is on the first screen (or the page has none). |
| `untitled_section` | A section of at least `min_words` words has no heading and no aria label. |
| `lopsided_sections` | Columns side by side carry content heights more than `max_ratio` apart (and at least `min_difference_px`). |
| `blank_stretch` | A vertical stretch with no text, picture or control is longer than `max_screens` of a screen. |
| `side_margins` | The page's `main` sits with left and right margins more than `max_difference_px` apart. |
| `reduced_motion_hidden` | Second pass: the page is opened again with `prefers-reduced-motion: reduce` and read at its first screen before scrolling; text there that is still invisible (opacity under `min_opacity`, or hidden) fails. |
| `heading_order` | The first heading is not an h1, there is more than `most_h1` h1, or a level is skipped. |
| `tab_order` | A control has a positive `tabindex`, or a focusable control sits inside `aria-hidden`. |
| `page_metadata` | A `required` item (title, `html[lang]`, viewport, description) is missing or empty. |

Accessible names are `control_name` above. Text touching the browser edge is `edge_padding`. `test/frame-motion-and-page-rules.test.mjs` runs the critic against a planted page that breaks every rule and one that keeps them all.

## Dependencies

**Depends on:** `tools/headless-browser` (`devtools.mjs`, a Chromium spoken to over DevTools, `quiet-switches.json`).

**Depended on by:** `tool:critique-a-public-page` (`what-this-tool-does-and-how-to-run-it.json`), and any check that imports `do-work/measure-page-craft.mjs` (`part.json`).

## Invariants

- Every threshold, selector and width is DATA; adding a rule's measurement is one `MEASURES` entry picked by the rule's id.
- `repeated_supporting_text` finds exact normalized heading repetitions, short unfinished caption fragments beside headings and configured production/evidence commentary. It protects labels, controls, live status, alerts and text referenced by accessibility attributes; complete sentence-shaped teaching prose remains allowed. It does not edit page content.
- The page is only read: nothing is clicked, typed or sent.
- The four rules that judge what a visitor sees (test_data, tiny_images, duplicate_cards, stale_demo) keep every word list, regex and threshold in their rule row (the demo address pattern is the caller's `--demo-url-pattern`); code holds no list of its own. A finding names its `selector` and `text`, and one found inside a frame is named `<frame selector> >> <selector>`.
- Duplicate findings (same rule, same values) are kept once, and each rule keeps at most `most_findings_per_rule`.
- `control_name` reads names from Chromium's accessibility tree, matched to selected DOM nodes through CDP backend node IDs and a shared class-free structural identity path. The path uses tag order among visible same-tag siblings; the short class/id path remains separate diagnostic text. The shared measurement owner compares identity, role, name, visibility and availability before and after the in-page measurement; added, removed, replaced, reordered or changed AX evidence is reported as unavailable and refuses that check. Geometry-only movement and proven-hidden control additions or removals do not invalidate the check. This bounded before/after check does not make the page observation atomic or guarantee its future state. Candidate selectors and supported explicit ARIA roles are DATA in `page-craft-rules.json`. Missing, ambiguous or unsupported AX evidence is never treated as an unnamed or named control by a DOM-text guess. The public critic applies this rule to the main document and visible embedded frames that are not explicitly ignored by DATA.
- `input_zoom` (at 390) flags a text field, text area or select whose computed text is under the row's `min_px` (16): a phone zooms the whole page when it is tapped. `sticky_hover` (at 390) flags a `:hover` rule in the page's own style sheets that no media query matching the row's `hover_media` pattern (`(hover: hover)`, `(any-hover: hover)`, `(pointer: fine)`) guards, boxed on the element it styles; it sticks after a tap on a touch screen. Both rules come from the MIT-licensed `mobile-native` skill in github.com/emilkowalski/skills; the code here is written fresh. Style sheets of another origin cannot be read by the page and are passed over. `test/mobile-native.test.mjs` runs the critic against a page planted with a small and a readable field and a guarded and an unguarded hover.

