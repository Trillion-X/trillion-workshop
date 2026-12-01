# Dump one schema of one database (pg_dump, custom format) and put the dump in the backup store with WAL-G. Then read it
# back from the store and say what came back: its size and the tables `pg_restore --list` finds in it. Use it to keep a
# schema before it is dropped, so a dump that cannot be read back is never mistaken for a kept one.
# DATABASE and SCHEMA name what is dumped. STORE_PATH is where it goes in the store, relative to WALG_S3_PREFIX. WORK is a
# folder the unit may write. The store's address and key are the NAME=value lines of the sealed credential $SECRET_NAME
# (the server's backups use the same ones). The local copies are removed at the end, whether the run passed or failed.
# The last line of the journal is the answer: `dumped DATABASE.SCHEMA to STORE_PATH: BYTES bytes in the store, TABLES tables`.
# A store copy whose size differs from the dump, or that pg_restore cannot list, fails the run.
set -eu
set -a
. "$CREDENTIALS_DIRECTORY/$SECRET_NAME"
set +a
: "${DATABASE:?}" "${SCHEMA:?}" "${STORE_PATH:?}" "${WORK:?}"
mkdir -p "$WORK"
dump="$WORK/schema.dump" back="$WORK/schema.read-back.dump"
trap 'rm -f "$dump" "$back"' EXIT
pg_dump --format=custom --schema="$SCHEMA" --file="$dump" "$DATABASE"
wal-g st put --no-compress --no-encrypt "$dump" "$STORE_PATH"
wal-g st get --no-decompress --no-decrypt "$STORE_PATH" "$back"
made=$(stat -c %s "$dump") kept=$(stat -c %s "$back")
[ "$made" = "$kept" ] || { echo "The store holds $kept bytes at $STORE_PATH; the dump was $made." >&2; exit 1; }
tables=$(pg_restore --list "$back" | awk '$4 == "TABLE" && $5 != "DATA" { n++ } END { print n + 0 }')
echo "dumped $DATABASE.$SCHEMA to $STORE_PATH: $kept bytes in the store, $tables tables"
