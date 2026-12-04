# tools/saved-logins/

Src/saved-logins.json at the tag.

Moved here byte for byte from Trillion-X/trillion by `tools/move-code-between-trees`; `moved-from.json` names each file's source path and commit and the identity of its bytes there and here. Trillion-X/trillion imports these files from this package. The folder keeps the source tree's own paths under it, so the files import each other as they did.

## Moved from ai-command-center (hooks-small-trio, Dec 4 2026)

| Old path (ai-command-center) | Here | What it is |
|---|---|---|
| `.claude/hooks/lib/held_logins_check.py` | `src/held_logins_check.py` | Checks that every held connection name on each computer still logs in as the role it should and still reads every table it read before; opens a finding row for each loss. `/opt/homebrew/anaconda3/bin/python3 -I tools/saved-logins/src/held_logins_check.py [--only COMPUTER:HELD_NAME ...] [--why WORDS]` |
| `.claude/hooks/__tests__/held_logins_check.test.py` | `test/held_logins_check.test.py` | What each held name reads now is compared with what it read last time; only real losses become findings. |

Its settings stay in ai-command-center (its `held-logins-check` DATA file), read through the control plane's `control_data.read_named_data` (checkout: `AI_COMMAND_CENTER`, else `dev/ai-command-center` in the home folder); the hourly look runs this program through `.claude/hooks/lib/committed_hooks.py` there.
