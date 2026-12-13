#!/usr/bin/env python3
# tools/play-an-edit-from-its-recipe/do-work/listen-for-row-changes.py
"""Tell, one JSON line each, every NOTIFY on one channel of a held Postgres database, as it arrives.

    python3 -I listen-for-row-changes.py NAME [CHANNEL]

Purpose
    The edit player must learn at once that a piece's ref moved. The owner's trigger (record_row_change) already runs
    pg_notify('row_changes', POSITION) for every row it records, so the player listens instead of polling. This is the one
    small program that holds that listening connection: libpq's LISTEN through psycopg2, which waits on the socket and wakes
    only when the server sends a notification.

Output (one JSON object per line, flushed)
    {"listening": true}                       the LISTEN is in force; a change committed from now on is told
    {"channel": "row_changes", "payload": "4112"}   one notification
    The program exits 1 when the connection is lost, so its caller listens again and reads what it missed.

Non-negotiable invariants
    1. The existing SQL tool opens NAME-connection through this account's declared held_value_reader. It owns connection
       settings, credential reads, TLS defaults, slot limits and error scrubbing; there is no second pg_service or vault
       configuration. No connection value is printed, written or put on a command line.
    2. The channel is a plain SQL name (letters, digits, underscore), never text put into SQL from elsewhere.
"""
import json
from pathlib import Path
import re
import select
import sys

import psycopg2

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "run-sql-in-my-database" / "do-work"))
from sql_here import HeldDatabaseError, connect


def say(line: dict) -> None:
    sys.stdout.write(json.dumps(line) + "\n")
    sys.stdout.flush()


def main(argv: list[str]) -> int:
    name = argv[1] if len(argv) > 1 else ""
    channel = argv[2] if len(argv) > 2 else "row_changes"
    if not re.fullmatch(r"[a-z0-9_]+", name) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", channel):
        sys.stderr.write("listen-for-row-changes: usage: listen-for-row-changes.py DATABASE [CHANNEL], both plain names\n")
        return 2
    connection = None
    listening = False
    try:
        connection = connect(f"{name}-connection", keepalives=1, keepalives_idle=30, connect_timeout=20)
        connection.cursor().execute(f"LISTEN {channel}")
        # LISTEN takes effect at commit. Keep the connector's normal transaction and commit gates instead of enabling
        # autocommit, which the shared connector rightly refuses in databases that hold governed page words.
        connection.commit()
        listening = True
        say({"listening": True})
        while True:
            # Waits on the socket; wakes only for a notification or a dropped connection. The committed session is idle.
            select.select([connection], [], [])
            connection.poll()
            while connection.notifies:
                note = connection.notifies.pop(0)
                say({"channel": note.channel, "payload": note.payload})
    except HeldDatabaseError as failure:
        # The connector's public error has already scrubbed the held value; retain its not-held/read-failure distinction.
        sys.stderr.write(f"listen-for-row-changes: {failure}\n")
        return failure.exit_code
    except (psycopg2.Error, OSError, ValueError) as failure:
        # Driver messages may contain connection details. The failure kind is enough for the parent to retry safely.
        state = "the connection was lost" if listening else "could not start listening"
        sys.stderr.write(f"listen-for-row-changes: {state}: {type(failure).__name__}\n")
        return 1
    finally:
        if connection is not None:
            connection.close()


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
