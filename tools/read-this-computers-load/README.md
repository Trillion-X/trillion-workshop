# Read this computer's load

A read-only sample of the computer's 1-minute load, core count, memory pressure and the names of the five processes of this account using the most CPU, run every five minutes by workflow:sample-this-computers-load. Entry: do-work/read-load.py, one JSON line. Changes nothing.

The engine runs it as a container row on the computer the call is pinned to, with that computer (`{"from": "computer"}`) as its request; the host it answers is that computer's label, else its id. Inside a contained run on a Mac it may not start a set-user-id program (/bin/ps, /usr/bin/top), so it reads CPU time through libproc, which sees only this account's processes. Test: test/read-load.test.mjs runs it inside that boundary.
