# Brings the rows the old database got since the first copy into only the named tables of the copy, so a cutover's pause
# carries them without copying a large table that did not change. No row of the copy is ever deleted (Dec 1 2026: a copy that
# deleted every row it was not handed wiped 115 customer comments and 279 changelog rows): each table is written by primary key
# with read-data/upsert-a-table-from-staging.sql (a key the copy lacks is added, a key it has takes the old row's values when
# they differ, a key only the copy has stays), and each sequence the table owns goes forward to the old database's value,
# never back. It runs as the database server's own account over its unix socket, on the copy's server, and reads the old
# database through the held connection $SECRET_NAME (its own login, over TLS: set PGSSLROOTCERT=system) only in read-only
# transactions: COPY (SELECT ...) TO STDOUT on the old database, streamed into COPY ... FROM STDIN of a temporary staging
# table on the copy (a pg_dump would name the real table in its own COPY lines, which would have to be rewritten). A sequence
# the old login may not read is left as it is. REFRESH_TABLES names the tables (schema.table, spaces between); each must
# already exist in the copy with a primary key, else the run names it and nothing is read or written. UPSERT_SQL_FILE is
# where the unit's files put read-data/upsert-a-table-from-staging.sql. Everything is one transaction, with
# session_replication_role=replica so foreign keys and triggers do not fire on rows that already passed them in the old
# database. Only the stream's last statement commits it, so a stream that stops part way (the old database could not be
# read) commits nothing, and the run fails unless psql answers from after the commit. The old database is never written.
set -eu
[ -n "${TO_DATABASE:-}" ] && [ -n "${REFRESH_TABLES:-}" ] && [ -n "${UPSERT_SQL_FILE:-}" ] || {
  echo "Needs TO_DATABASE, REFRESH_TABLES and UPSERT_SQL_FILE." >&2; exit 2; }
[ -r "$UPSERT_SQL_FILE" ] || { echo "Cannot read $UPSERT_SQL_FILE." >&2; exit 2; }
url=$(cat "$CREDENTIALS_DIRECTORY/$SECRET_NAME")
missing=
keyless=
for t in $REFRESH_TABLES; do
  state=$(psql -X -At -d "$TO_DATABASE" -c "select case when to_regclass('$t') is null then 'missing'
    when not exists (select 1 from pg_index where indrelid = to_regclass('$t') and indisprimary) then 'keyless' else 'ok' end")
  case $state in
    ok) ;;
    missing) missing="$missing $t" ;;
    *) keyless="$keyless $t" ;;
  esac
done
[ -z "$missing" ] || { echo "Not in $TO_DATABASE:$missing; copy the database first." >&2; exit 2; }
[ -z "$keyless" ] || { echo "No primary key in $TO_DATABASE:$keyless; refused, nothing read or written." >&2; exit 2; }

# The rows of one SELECT on the old database, as COPY text, in a read-only transaction.
read_old() {
  PGOPTIONS='-c default_transaction_read_only=on' psql -X -q "$url" -c "COPY ($1) TO STDOUT"
}

# Each step that can fail ends the stream before its COMMIT: psql then reaches the end of its input inside the transaction,
# which the server rolls back, and prints nothing after it.
done_line=$({
  echo "BEGIN;"
  echo "SET LOCAL session_replication_role = replica;"
  echo "CREATE TEMP TABLE refresh_old_sequences (name text PRIMARY KEY, value bigint) ON COMMIT DROP;"
  echo "COPY refresh_old_sequences (name, value) FROM STDIN;"
  read_old "select schemaname || '.' || sequencename, last_value from pg_sequences where last_value is not null" || exit 1
  printf '%s\n' '\.' '\set old_sequences refresh_old_sequences'
  n=0
  for t in $REFRESH_TABLES; do
    n=$((n + 1))
    columns=$(psql -X -At -d "$TO_DATABASE" -c "select string_agg(quote_ident(attname), ', ' order by attnum)
      from pg_attribute where attrelid = '$t'::regclass and attnum > 0 and not attisdropped") || exit 1
    echo "CREATE TEMP TABLE refresh_staging_$n (LIKE $t INCLUDING DEFAULTS) ON COMMIT DROP;"
    echo "COPY refresh_staging_$n ($columns) FROM STDIN;"
    read_old "select $columns from $t" || exit 1
    printf '%s\n' '\.' "\\set target $t" "\\set staging refresh_staging_$n"
    cat "$UPSERT_SQL_FILE" || exit 1
  done
  echo "COMMIT;"
  printf '%s\n' '\echo committed'
} | psql -X -q -v ON_ERROR_STOP=1 -d "$TO_DATABASE") || done_line=
[ "$done_line" = committed ] || { echo "The refresh did not commit; $TO_DATABASE is as it was." >&2; exit 1; }
echo "refreshed $(echo "$REFRESH_TABLES" | wc -w | tr -d ' ') tables of $TO_DATABASE from the old database, no row removed"
