# Copy files another program keeps (a certificate and its key, kept by the front door) to where a server's own account may read
# them, then reload that server, so it reads the new files without a restart and keeps every open connection.
# COPIES is `FROM:TO` pairs separated by commas (one systemd Environment= word: a space would split the assignment). OWNER is the account that reads the copies, MODE their mode. RELOAD is the unit
# that reads them: it is reloaded only when it is running and a copy changed. A unit that starts later reads the copies at
# its start, so the unit that reads them starts this job first (a drop-in's Wants= and After=).
# Why (Dec 1 2026): a server read the certificate only at start (systemd LoadCredential), so each renewal of a short-lived
# certificate restarted PostgreSQL and dropped its connections. PostgreSQL and PgBouncer both read their TLS files again at a
# reload.
set -eu
: "${COPIES:?}" "${OWNER:?}" "${MODE:?}" "${RELOAD:?}"
changed=no
for pair in $(printf '%s' "$COPIES" | tr ',' ' '); do
  from=${pair%%:*} to=${pair#*:}
  [ -n "$from" ] && [ -n "$to" ] && [ "$from" != "$pair" ] || { echo "COPIES holds $pair, which is not FROM:TO." >&2; exit 2; }
  if ! cmp -s "$from" "$to"; then
    install -D -o "$OWNER" -g "$OWNER" -m "$MODE" "$from" "$to"
    changed=yes
  fi
done
if [ "$changed" = yes ] && systemctl is-active --quiet "$RELOAD"; then
  systemctl reload "$RELOAD"
  echo "copied and reloaded $RELOAD"
else
  echo "copies current ($changed)"
fi
