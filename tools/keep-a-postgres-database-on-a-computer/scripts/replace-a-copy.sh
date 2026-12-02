# Sets one stale copy aside so copy-a-database.sh can copy it again: ends TO_DATABASE's sessions, renames it to
# TO_DATABASE_retired_<YYYYMMDD_HHMMSS> (cut so the name fits Postgres's 63 bytes), and makes TO_DATABASE again, empty, owned
# by TO_ROLE and closed to every other login (PUBLIC), the way set-up-postgres-role.sh first made it; template1 gives it this
# server's extensions again. Nothing is dropped: whatever was written to the stale copy is still in the retired one, and
# retiring that after reading it is a separate step (Dec 1 2026: copy tools never lose rows; a scratch copy that removed what
# it did not name wiped 115 customer comments and 279 changelog rows). A cutover uses it while the old database's writers are paused, when the first copy
# no longer compares equal (workflow:move-a-pursuits-databases-onto-another-server, copy-again-or-keep). It runs as the
# database server's own account over its unix socket. It acts only when REPLACE_STALE_COPY names the same database as
# TO_DATABASE, so a unit cannot set aside a database by a mistyped name, and it never touches the old server. The rights
# other logins had in the set-aside copy (a site's own login, a reader) are given again by their own files after the copy.
set -eu
[ -n "${TO_ROLE:-}" ] && [ -n "${TO_DATABASE:-}" ] || { echo "Needs TO_ROLE and TO_DATABASE." >&2; exit 2; }
[ "${REPLACE_STALE_COPY:-}" = "$TO_DATABASE" ] || { echo "REPLACE_STALE_COPY must name $TO_DATABASE to set it aside." >&2; exit 2; }
export TO_ROLE TO_DATABASE
exec psql -X -q -v ON_ERROR_STOP=1 -d postgres -f - <<'SQL'
\getenv role TO_ROLE
\getenv database TO_DATABASE
SELECT format('ALTER DATABASE %I ALLOW_CONNECTIONS false', :'database') FROM pg_database WHERE datname = :'database' \gexec
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = :'database' AND pid <> pg_backend_pid();
SELECT left(:'database', 63 - length('_retired_YYYYMMDD_HH24MISS')) || to_char(now(), '"_retired_"YYYYMMDD_HH24MISS') AS retired \gset
SELECT format('ALTER DATABASE %I RENAME TO %I', :'database', :'retired') FROM pg_database WHERE datname = :'database' \gexec
SELECT format('ALTER DATABASE %I ALLOW_CONNECTIONS true', :'retired') FROM pg_database WHERE datname = :'retired' \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'database', :'role') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'database') \gexec
\echo set the stale copy aside as :retired (nothing dropped) and made :database again, empty, for a new copy, owned by :role
SQL
