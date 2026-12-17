# tools/read-what-is-on-screen/

The `read-data/snapshot-triggers.mjs` entry forwards its exports to the same-directory `-core.mjs` implementation. The exact historical source was committed as inactive evidence in `8889fe2f` before those fresh core paths were introduced; the earlier adapted-file birth is not presented as a source-only copy. The original behavior tests still run through this public entry. Inactive `source-baselines/` files are not imported or mounted by the tool rows.

Reads what the person is doing on their Mac, as text, from the front window's accessibility tree (never a screenshot), for a short watch: the app, the window title, the page address and the visible words, when they switch apps or windows and again every tick, so their AIs keep continuity across the day. Passwords, keys and card numbers are removed on the Mac before anything leaves it. Learned from a screen-reading continuity app (reverse engineered 2026-10-14 and 2026-10-15).

## Files

| File | Purpose |
|------|---------|
| `do-work/read.swift` | The reader. Watches the front window for `--watch-seconds`, reads on an app or title change and every `--tick-seconds`, prints `{ captures }`, `{ needs_access, said }` or `{ error }`. `--scrub` reads text on standard input and prints it scrubbed, without reading any window. |
| `do-work/read-what-is-on-screen.mjs` | `readWhatIsOnScreen` (run as a function by `tools/workflows/do-work/run-a-function.mjs`) and `read`: checks the watch bounds, runs the reader with the rules file, and returns its last line or an error in words. |
| `read-data/secret-patterns.mjs` | `secretPatterns()`: the one list of secret patterns from `rules.json`, read when asked for; the way every other tool reaches the list. |
| `read-data/rules.json` | All rules as DATA: never-read apps, title words and address words, secret patterns, which accessibility roles and attributes are words, where a browser keeps its address, the wake attributes for Electron and Chromium apps, the read limits and the access words. |
| `what-this-tool-does-and-how-to-run-it.json` | The row `tool:read-what-is-on-screen`: a `computer` row with the `read-the-screen-text` capability and a run ceiling of 300 seconds; and `tool:parse-snapshot`, a `computer` row with no capability (it reads only the elements it is given). |
| `test/read-what-is-on-screen.test.mjs` | The command on a stand-in reader; the rules' contents; and the real reader's scrubbing, run for real with the real rules on text typed in the test (keys, tokens, card numbers, `password:` values, a private key), its refusal of a pattern that does not compile and of a missing rules file, and a Swift type-check. |
| `read-data/snapshot-triggers.mjs` | The policy half of the Mac app's accessibility snapshot reader: `createGovernor` (which events take a snapshot, debounce, global and per-app spacing with backoff, locked screen, memory pressure, every ask counted), `parseSnapshot` (declarative per-app parser rows), `redact`, and `parse`, the function of the row `tool:parse-snapshot`. |
| `read-data/snapshot-triggers.json` | The triggers, throttle, skip facts, parser rows, redaction patterns and outcome names. |
| `test/snapshot-triggers.test.mjs` | The original Trillion tests for the governor, the backoff, the parser rows and the redaction. |
| `part.json` | Nothing here is imported by other code. |

## How a run goes

- A watch is 5 to 240 seconds (default 50) and a tick 10 to 600 seconds (default 60); a request outside these is refused with the bounds. The 240 leaves the row's 300 second ceiling room for the compiler to start.
- A window's first capture in a run carries its whole `text`; later captures of the same window carry only the lines `added` and `removed`, so a long watch costs what changed. The same text of the same window is kept once.
- An app in `never_read_bundles`, a window whose title holds a `never_read_title_words` entry, and a page whose address holds a `never_read_url_words` entry are skipped before any text is read. A secret pattern that does not compile stops the run, because it would let that kind of secret through.
- Reading is bounded by `limits` (depth, nodes, characters), so a huge window cannot stall the Mac.
- Accessibility off is `needs_access: "accessibility"` with `rules.words.needs_access`.

## Moved from Trillion

`computer/snapshot-triggers.mjs` and `computer/snapshot-triggers.json` (deleted in Trillion-X/trillion dc79bb0a87), with `test/snapshot-triggers.test.mjs`, the same code. Its Swift half, the event watching that asks the governor, stays in the Mac app (`macos/App/ComputerReader.swift`, which moved from Trillion-X/trillion to Trillion-X/trillion-apps on 2026-11-03), which keeps it; `read.swift` here is a separate reader and does not use the governor yet.

## Not yet

- The `read-the-screen-text` capability is not in the engine's `product/computer-capabilities.json`, so a run is refused until the engine's owner adds it (its sandbox rules for the accessibility services and for starting `/usr/bin/swift`, and the macOS Accessibility permission, are measured there, not here).
- Reading a live window is not covered by a test: it needs the Accessibility grant and the person's own windows. On 2026-10-15 the reader read 2,290 text items from one browser window and 1,598 from a notes window by hand; that is not repeated here.
- Swift compiles the reader on every run (a few seconds) because the row starts `swift read.swift`; a compiled reader would need a signing owner.

## Dependencies

**Depends on:** `tools/workflows` (the command that runs a function, `do-work/run-a-function.mjs`), `tools/content-identity`; `/usr/bin/swift` (Xcode command line tools) on the Mac.

**Depended on by:** `tools/look-at-screen` (pictures, painted solid before any model sees them) and `tools/drive-the-screen` (screen reads, redacted when the person turns it on) import `secretPatterns` from `read-data/secret-patterns.mjs` (public in `part.json`), so this one list covers words and pictures. They import it rather than read `rules.json` by a path held in their own data: the package walker (`test-helpers/tool-row-imports.mjs`) follows the import and lays the list out with every row that reaches it, and a data-held path left `tool:click-on-this-macs-screen` failing with ENOENT on `/opt/read-what-is-on-screen/read-data/rules.json` after commit 5ba31750b8 (Dec 17 2026). The key-name pattern takes an env-style name (`OPENAI_API_KEY=`): `(?:\b|_)` before the name, because `_` is a word character and `\b` alone never matched there (found Dec 17 2026 6:20 AM CST).
