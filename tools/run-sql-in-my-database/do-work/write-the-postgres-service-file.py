#!/usr/bin/env python3
# tools/run-sql-in-my-database/do-work/write-the-postgres-service-file.py
"""Write this computer's libpq service file from the connections its vault holds, so psql opens each one by name.

    python3 -I write-the-postgres-service-file.py

Purpose
    One service entry per held connection NAME-connection whose value is a postgres connection string: [NAME] with its host,
    port, dbname, user and sslmode (sslrootcert=system when the value asks verify-full and names no root, so the server's
    public certificate is checked against the system's roots). No password is ever written: a program gets it for one run
    through with-the-held-password.py. The file is ~/.pg_service.conf of the OS account (found from the account, never
    $HOME), the file libpq reads for `service=NAME`, replaced whole, mode 0600. The vault reader is the settings file's
    held_value_reader, as sql_here.py reads it. Run it again whenever the vault's connections change.

Non-negotiable invariants
    1. No password, and no connection string, is printed or written: each value is read on a pipe and only its other parts
       are kept.
    2. A name whose value is not a postgres connection string is left out, and so is a name held only on another computer
       (the reader's exit 3); any other reader failure stops the run with the file unchanged.
    3. It prints the services it wrote, one per line, and nothing of any value.
"""
import json
import os
import pwd
import subprocess
import sys
import tempfile
import urllib.parse

SETTINGS = ".config/run-sql-in-my-database/settings.json"
SUFFIX = "-connection"


def account_home() -> str:
    return pwd.getpwuid(os.getuid()).pw_dir


def reader() -> list[str]:
    with open(os.path.join(account_home(), SETTINGS), encoding="utf-8") as handle:
        words = json.load(handle).get("held_value_reader")
    if not isinstance(words, list) or not words or not all(isinstance(word, str) and word for word in words):
        raise SystemExit(f"write-the-postgres-service-file: {SETTINGS} names no held_value_reader")
    return words


def entry(name: str, value: str) -> list[str] | None:
    parts = urllib.parse.urlsplit(value)
    if parts.scheme not in ("postgres", "postgresql") or not parts.hostname or not parts.username:
        return None
    query = {key: values[-1] for key, values in urllib.parse.parse_qs(parts.query).items()}
    lines = [f"[{name}]", f"host={parts.hostname}", f"port={parts.port or 5432}",
             f"dbname={urllib.parse.unquote(parts.path.lstrip('/'))}", f"user={urllib.parse.unquote(parts.username)}"]
    for key in ("sslmode", "sslrootcert", "options", "application_name", "connect_timeout"):
        if key in query:
            lines.append(f"{key}={query[key]}")
    if query.get("sslmode") == "verify-full" and "sslrootcert" not in query:
        lines.append("sslrootcert=system")
    return lines


def main() -> int:
    words = reader()
    listed = subprocess.run(words + ["names"], capture_output=True, text=True)
    if listed.returncode:
        sys.stderr.write(f"write-the-postgres-service-file: the vault could not list its names (exit {listed.returncode})\n")
        return 2
    # The reader answers one JSON object per held name, {"name": NAME}.
    names = sorted(json.loads(line)["name"] for line in listed.stdout.splitlines() if line.strip())
    entries = []
    for held in names:
        if not held or not held.endswith(SUFFIX) or held.startswith("secret-row-"):
            continue
        read = subprocess.run(words + ["read", held], capture_output=True, text=True)
        if read.returncode == 3:
            continue
        if read.returncode:
            sys.stderr.write(f"write-the-postgres-service-file: the vault could not read {held} (exit {read.returncode}); the file is unchanged\n")
            return 2
        lines = entry(held[: -len(SUFFIX)], read.stdout.strip())
        if lines:
            entries.append(lines)
    path = os.path.join(account_home(), ".pg_service.conf")
    text = "# Written by tools/run-sql-in-my-database/do-work/write-the-postgres-service-file.py from this computer's vault;\n" \
           "# no password is here. psql service=NAME, with the password from with-the-held-password.py.\n\n" + \
           "\n\n".join("\n".join(lines) for lines in entries) + "\n"
    handle, scratch = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".pg_service.conf.")
    with os.fdopen(handle, "w", encoding="utf-8") as out:
        out.write(text)
    os.chmod(scratch, 0o600)
    os.replace(scratch, path)
    for lines in entries:
        print(lines[0][1:-1])
    return 0


if __name__ == "__main__":
    sys.exit(main())
