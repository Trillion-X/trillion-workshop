# tools/run-sql-in-my-database/do-work/sql_reader.py
"""The Python half of sql-reader.mjs: a tool run as a program on the caller's own computer reads its SQL there, never
through the engine, and the local SQL reader is a setting of the computer, never a tool's input.

The one place a computer names its local SQL reader is this tool's own computer settings file (read-data/sql-here.json
`settings_file`, kept with `sql_here.py --keep-settings`): `local_reader`, a JSON list, the program and its leading words. It
answers one request per input line (sql_here.py --lines): it takes this tool's own request ({credential_name | database, sql,
params} or {statements, then}) and prints one object per line, {"result": ...} or {"error": ...}. Dec 3 2026 (team-lead): one
setting, one road; the environment variables SQL_READER_* that came before are gone, so nothing has to pass a variable to a
step. A computer with no settings file keeps its engine road; a settings file that names no local_reader is refused by name.

A program named in a tool's input would let a remote caller make the engine run any command where the tool runs (Dec 3
2026), so an input that names one (sql_reader) is refused by name: refuse_a_program_in_the_input(request)."""
import json
import os
import pwd

PROGRAM_INPUTS = ("sql_reader",)
HERE = os.path.dirname(os.path.realpath(__file__))


class ProgramInInput(ValueError):
    pass


def in_account_home(path):
    """PATH with a leading ~ read as the OS account's own home (its passwd entry), never $HOME: a run the engine wakes sets HOME
    to its own run folder, where this computer's settings are not (Dec 4 2026, team-lead's ruling: one settings file, found
    from the account's home, for every reader)."""
    if path == "~" or path.startswith("~/"):
        return pwd.getpwuid(os.getuid()).pw_dir + path[1:]
    return path


def settings_path():
    """This computer's settings file of the run-sql tool (read-data/sql-here.json `settings_file`), in the OS account's home."""
    with open(os.path.join(HERE, "..", "read-data", "sql-here.json"), encoding="utf-8") as handle:
        return in_account_home(json.load(handle)["settings_file"])


def sql_reader():
    """The local reader's argv from this computer's run-sql settings, or None when this computer keeps no settings file."""
    path = settings_path()
    try:
        with open(path, encoding="utf-8") as handle:
            kept = json.load(handle)
    except FileNotFoundError:
        return None
    except ValueError:
        raise ValueError(f"this computer's run-sql settings {path} are not JSON") from None
    reader = kept.get("local_reader") if isinstance(kept, dict) else None
    if not isinstance(reader, list) or not reader or not all(isinstance(part, str) and part for part in reader):
        raise ValueError(f"this computer's run-sql settings ({path}) name no local_reader: a JSON list, the program and its "
                         "leading words (keep it with sql_here.py --keep-settings)")
    return [in_account_home(reader[0])] + reader[1:]


def reader_lines():
    """The local reader always answers one request per line (sql_here.py --lines)."""
    return True


def refuse_a_program_in_the_input(request):
    named = [key for key in PROGRAM_INPUTS if isinstance(request, dict) and key in request]
    if named:
        raise ProgramInInput(f"{', '.join(named)} is not an input: a program is never named in a tool's input (a remote caller "
                             "could run any command); this computer names its local SQL reader in its run-sql settings "
                             "(local_reader)")
