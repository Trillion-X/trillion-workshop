"""Read-only lock proof through the existing SQL owner's direct connections, never its forwarding road."""
import hashlib
import json
from datetime import timedelta
from pathlib import Path
import sys
import threading
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "run-sql-in-my-database" / "do-work"))
import sql_here as owner


def rows(conn, sql, params=None):
    columns, found, cursor = owner.statement(conn, sql, params, stream=False)
    try:
        return [dict(zip(columns, row)) for row in found]
    finally:
        cursor.close()


def prove(given):
    request, recipe, guard = given["request"], given["recipe"], given["guard"]
    proof = {"protocol": "direct-sql-claim-clock-proof/1", "ok": False, "read_only": True,
             "guard_sha256": hashlib.sha256(guard.encode()).hexdigest(), "forwarding_used": False,
             "canonical_row_values_changed": False, "connections_acquired_sequentially": True,
             "synthetic_heartbeat_ms": 1500, "lock_timeout_ms": 3000, "statement_timeout_ms": 4000}
    connections = []
    try:
        # connect() is the unchanged owner's exported direct API. NotHeld never becomes a forwarded request here.
        for _ in range(2):
            try:
                connections.append(owner.connect(request["database"] + "-connection"))
            except owner.HeldDatabaseError as error:
                proof.update(blocked="direct_connection_unavailable", owner_refusal_type=type(error).__name__)
                return proof
        locker, claimant = connections
        pids = [rows(conn, "select pg_backend_pid() as pid")[0]["pid"] for conn in connections]
        for conn in connections:
            conn.rollback()
        proof["simultaneous_backend_pids"] = pids
        assert pids[0] != pids[1], "Two real simultaneous PostgreSQL backends are required."
        params = [request["task_id"], request["by"], request["taken_at"], request["claim_key"], recipe]
        assert rows(locker, guard, params) == [{"verified_claim": 1}]
        locker.rollback()
        proof["actual_current_claim_verified_before"] = True
        before = "select id,live from public.users"
        after = "select id,jsonb_build_object('how','heartbeat','seen_at',transaction_timestamp(),'minutes',0.025) as live from public.users"
        assert guard.count(before) == 1
        synthetic = guard.replace(before, after)
        assert synthetic.count("clock_timestamp() as decided_at") == 1
        variants = [("transaction_time_control", synthetic.replace("clock_timestamp() as decided_at", "transaction_timestamp() as decided_at")),
                    ("decision_time_after_locks", synthetic)]
        samples = {}
        for name, sql in variants:
            worker = None
            outcome = {}
            try:
                rows(locker, "select set_config('lock_timeout','3s',true),set_config('statement_timeout','4s',true)")
                assert rows(locker, "select recipe from public.workflow_recipes where recipe=$1 for update", [recipe]) == [{"recipe": recipe}]
                # Start the claimant transaction only after the locker owns the recipe. Its synthetic deadline is
                # read from PostgreSQL, then the test requires it still to be live when the actual lock wait is seen.
                started = rows(claimant, "select set_config('lock_timeout','3s',true),set_config('statement_timeout','4s',true),transaction_timestamp() as transaction_started_at")[0]["transaction_started_at"]
                heartbeat_deadline = started + timedelta(milliseconds=1500)

                def ask_claimant():
                    try:
                        outcome["rows"] = rows(claimant, sql, params)
                    except Exception as error:
                        outcome["sqlstate"] = getattr(error, "pgcode", None)
                        outcome["error_type"] = type(error).__name__

                worker = threading.Thread(target=ask_claimant, daemon=True)
                worker.start()
                deadline, blocked_at = time.monotonic() + 2.5, None
                while time.monotonic() < deadline and worker.is_alive():
                    observed = rows(locker, "select $1::integer=any(pg_blocking_pids($2::integer)) as blocked,clock_timestamp() as observed_at", pids)[0]
                    if observed["blocked"]:
                        blocked_at = observed["observed_at"]
                        break
                    time.sleep(0.025)
                assert blocked_at is not None, "The actual second backend must be blocked by this proof's first backend."
                assert blocked_at < heartbeat_deadline, "The synthetic heartbeat must still be valid when the real lock wait is observed."
                time.sleep((heartbeat_deadline - blocked_at).total_seconds() + 0.2)
                released_at = rows(locker, "select clock_timestamp() as observed_at")[0]["observed_at"]
                locker.rollback()
                worker.join(5)
                assert not worker.is_alive(), "The bounded claimant query must finish after the owned lock is released."
                elapsed = (released_at - blocked_at).total_seconds() * 1000
                assert released_at > heartbeat_deadline and elapsed >= 200
                if name == "transaction_time_control":
                    assert outcome.get("rows") == [{"verified_claim": 1}], "The old clock must accept after the synthetic heartbeat expires behind a real row lock."
                else:
                    assert outcome.get("sqlstate") == "22012", "Only the actual guard's division-by-zero refusal proves the corrected clock; a timeout is not a pass."
                samples[name] = {"actual_blocking_backend": pids[0], "actual_waiting_backend": pids[1],
                                 "blocked_at": blocked_at, "release_started_at": released_at,
                                 "synthetic_heartbeat_deadline": heartbeat_deadline,
                                 "heartbeat_live_when_blocked": True, "heartbeat_expired_before_release": True,
                                 "confirmed_blocked_ms": elapsed, **outcome}
            finally:
                locker.rollback()
                if worker is not None:
                    worker.join(5)
                    if worker.is_alive():
                        claimant.cancel()  # Only this proof's own read-only query; never an original workflow or another operation.
                        worker.join(5)
                    assert not worker.is_alive(), "The proof's own database thread did not finish."
                claimant.rollback()
        assert rows(locker, guard, params) == [{"verified_claim": 1}]
        locker.rollback()
        proof.update(ok=True, actual_current_claim_verified_after=True, samples=samples,
                     synthetic_heartbeat_location="Only the held_actor SELECT result; the real user row is unchanged.")
        return proof
    except Exception as error:
        proof.update(error_type=type(error).__name__, assertion=str(error) if isinstance(error, AssertionError) else None)
        return proof
    finally:
        for conn in connections:
            try:
                conn.rollback()
            finally:
                conn.shut()  # End both owned sockets now rather than leave idle kept connections behind.


if __name__ == "__main__":
    result = prove(json.load(sys.stdin))
    print(json.dumps(result, default=str))
    sys.exit(0 if result["ok"] else 1)
