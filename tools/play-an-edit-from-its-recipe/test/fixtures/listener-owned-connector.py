"""Run the actual listener with a held-connector boundary that never opens a network socket."""
import importlib.util
import json
import os
from pathlib import Path
import select
import sys
import time
import types

listener_file, scenario, record_file = sys.argv[1:4]
record = Path(record_file)
secret = "postgresql://fixture:must-not-be-reported@private.invalid/fixture"


def note(**fields):
    with record.open("a") as out:
        out.write(json.dumps(fields) + "\n")


class DriverError(Exception):
    pass


class HeldDatabaseError(RuntimeError):
    exit_code = 1


class NotHeld(HeldDatabaseError):
    exit_code = 3


class CouldNotAsk(HeldDatabaseError):
    exit_code = 2


class Connection:
    def __init__(self):
        self.notifies = []
        self.polls = 0
        self.committed = False

    def cursor(self):
        return self

    def execute(self, sql):
        note(sql=sql)
        if scenario == "listen-refused":
            raise DriverError(secret)

    def commit(self):
        if scenario == "commit-refused":
            raise DriverError(secret)
        self.committed = True
        note(committed=True)

    def poll(self):
        assert self.committed, "LISTEN must be committed before it is announced"
        self.polls += 1
        if self.polls == 1:
            self.notifies.append(types.SimpleNamespace(channel="row_changes", payload="4112"))
        else:
            raise DriverError(secret)

    def close(self):
        note(closed=True)


def connect(name, **options):
    note(connect_name=name, option_names=sorted(options))
    assert name == "fixture_client-connection", "use the existing held database name"
    assert "service" not in options and "password" not in options, "no duplicate pg_service or password reader"
    if scenario == "not-held":
        raise NotHeld("not held: this computer's vault holds no fixture_client-connection")
    if scenario == "read-failed":
        raise CouldNotAsk("could not ask the vault: the declared reader did not answer")
    return Connection()


def deny_direct(*args, **kwargs):
    raise AssertionError("the listener bypassed the existing held connector")


owned = types.ModuleType("sql_here")
owned.connect = connect
owned.HeldDatabaseError = HeldDatabaseError
sys.modules["sql_here"] = owned
driver = types.ModuleType("psycopg2")
driver.Error = DriverError
driver.connect = deny_direct
sys.modules["psycopg2"] = driver

spec = importlib.util.spec_from_file_location("actual_row_listener", listener_file)
listener = importlib.util.module_from_spec(spec)
spec.loader.exec_module(listener)

attempt = 0
if scenario == "reconnect":
    attempt = sum(1 for line in record.read_text().splitlines() if json.loads(line).get("started")) if record.exists() else 0
    note(started=True, pid=os.getpid(), argv=sys.argv[4:])


def readable(readers, writes, errors, timeout=None):
    note(wait_seconds=timeout)
    if scenario == "reconnect" and attempt > 0:
        time.sleep(60)  # The parent stops this actual child after its second LISTEN opens.
    return readers, writes, errors


if scenario == "parent-gone":
    asked = []
    real_parent = os.getppid()
    # The first read is the parent at start; every later read is the system, as after the parent was killed.
    os.getppid = lambda: asked.append(1) or (real_parent if len(asked) == 1 else 1)

select.select = readable
database, channel = ("bad name", "row_changes") if scenario == "bad-database" else ("fixture_client", "row_changes")
if scenario == "bad-channel":
    channel = "row_changes; drop table tasks"
code = listener.main([listener_file, database, channel])
note(exit_code=code)
raise SystemExit(code)
