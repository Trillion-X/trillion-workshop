# tools/run-sql-in-my-database/do-work/sql_reader.py
"""The Python half of sql-reader.mjs: a tool run as a program on the caller's own computer reads its SQL there, never
through the engine, and the local SQL reader is a setting of the computer, never a tool's input.

    SQL_READER_COMMAND      a JSON list: the program and its arguments. It takes tool:run-sql-in-my-database's own request on
                            standard input and prints one object, {"result": ...} or {"error": ...}.
    SQL_READER_LINES=1      the reader answers one request per input line on one running process (a reader's --lines form).
    SQL_READER_READS_ONLY=1 the reader only reads: a tool sends its writes through its engine road.

A program named in a tool's input would let a remote caller make the engine run any command where the tool runs (Dec 3
2026), so an input that names one (sql_reader) is refused by name: refuse_a_program_in_the_input(request)."""
import json
import os

PROGRAM_INPUTS = ("sql_reader",)


class ProgramInInput(ValueError):
    pass


def sql_reader(env=None):
    """The reader's argv from SQL_READER_COMMAND, or None when this computer names none."""
    given = (os.environ if env is None else env).get("SQL_READER_COMMAND")
    if not given:
        return None
    try:
        reader = json.loads(given)
    except ValueError:
        reader = None
    if not isinstance(reader, list) or not reader or not all(isinstance(part, str) and part for part in reader):
        raise ValueError("SQL_READER_COMMAND must be a JSON list: the program and its arguments")
    return reader


def reader_lines(env=None):
    return (os.environ if env is None else env).get("SQL_READER_LINES") == "1"


def reader_reads_only(env=None):
    return (os.environ if env is None else env).get("SQL_READER_READS_ONLY") == "1"


def refuse_a_program_in_the_input(request):
    named = [key for key in PROGRAM_INPUTS if isinstance(request, dict) and key in request]
    if named:
        raise ProgramInInput(f"{', '.join(named)} is not an input: a program is never named in a tool's input (a remote caller "
                             "could run any command); this computer names its SQL reader in SQL_READER_COMMAND")
