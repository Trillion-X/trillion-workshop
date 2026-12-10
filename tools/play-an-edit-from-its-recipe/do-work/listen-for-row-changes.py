#!/usr/bin/env python3
# tools/play-an-edit-from-its-recipe/do-work/listen-for-row-changes.py
"""Tell, one JSON line each, every NOTIFY on one channel of a held Postgres database, as it arrives.

    sh read-a-held-value.sh read NAME-connection | python3 -I listen-for-row-changes.py NAME [CHANNEL]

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
    1. Host, port, database, user and sslmode come from the service entry NAME in the account's pg_service.conf (the same
       entry psql service=NAME uses, written from the vault); only the password is read from standard input, from the vault
       reader's connection string. Nothing of it is printed, written or put on a command line.
    2. The channel is a plain SQL name (letters, digits, underscore), never text put into SQL from elsewhere.
"""
import json
import re
import select
import ssl
import sys
import urllib.parse

import psycopg2


def password(text: str) -> str:
    parts = urllib.parse.urlsplit(text.strip())
    if parts.scheme not in ("postgres", "postgresql") or not parts.password:
        sys.stderr.write("listen-for-row-changes: standard input held no postgres connection string with a password\n")
        raise SystemExit(2)
    return urllib.parse.unquote(parts.password)


def say(line: dict) -> None:
    sys.stdout.write(json.dumps(line) + "\n")
    sys.stdout.flush()


def main(argv: list[str]) -> int:
    name = argv[1] if len(argv) > 1 else ""
    channel = argv[2] if len(argv) > 2 else "row_changes"
    if not re.fullmatch(r"[a-z0-9_]+", name) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", channel):
        sys.stderr.write("listen-for-row-changes: usage: listen-for-row-changes.py DATABASE [CHANNEL], both plain names\n")
        return 2
    # The service entry says sslrootcert=system, which this program's libpq (built by its Python, not Homebrew's) cannot read;
    # the server's certificate is still verified in full, against the CA file of the Python that runs this program.
    roots = ssl.get_default_verify_paths().cafile
    connection = psycopg2.connect(service=name, password=password(sys.stdin.readline()), sslrootcert=roots, keepalives=1, keepalives_idle=30, connect_timeout=20)
    connection.autocommit = True
    connection.cursor().execute(f"LISTEN {channel}")
    say({"listening": True})
    while True:
        # Waits on the socket; wakes only when the server sends something (a notification or a dropped connection).
        select.select([connection], [], [])
        try:
            connection.poll()
        except psycopg2.Error as failure:
            sys.stderr.write(f"listen-for-row-changes: the connection was lost: {type(failure).__name__}\n")
            return 1
        while connection.notifies:
            note = connection.notifies.pop(0)
            say({"channel": note.channel, "payload": note.payload})


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
