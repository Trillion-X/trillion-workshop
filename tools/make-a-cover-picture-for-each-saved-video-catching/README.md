# tools/make-a-cover-picture-for-each-saved-video-catching/

Make a cover picture for each saved video, catching up on older files newest first without restarting when new ones keep arriving.

Moved here byte for byte from Trillion-X/trillion by `tools/move-code-between-trees`; `moved-from.json` names each file's source path and commit and the identity of its bytes there and here. Trillion-X/trillion imports these files from this package. The folder keeps the source tree's own paths under it, so the files import each other as they did.

## Moved from ai-command-center (hooks-small-trio, Dec 4 2026)

| Old path (ai-command-center) | Here | What it is |
|---|---|---|
| `.claude/hooks/lib/cover_laws.py` | `src/cover_laws.py` | The cover laws: the one check every made cover (thumbnail) must pass before anything is paid for or kept (`cover_laws.check(covers, references)`). Read by workflow:make-one-piece-of-content-from-audience-to-publish (steps titles-and-hooks#cover-laws and #covers) and tested by ai-command-center's `.claude/hooks/pikzels-covers-only-from-the-cover-step.test.py`. |
