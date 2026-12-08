# Copy files another program keeps (a certificate and its key, kept by the front door) to where a server's own account may read
# them, then reload that server, so it reads the new files without a restart and keeps every open connection.
# COPIES is `FROM:TO` pairs separated by commas (one systemd Environment= word: a space would split the assignment). OWNER is the account that reads the copies, MODE their mode. RELOAD is the unit
# that reads them: it is reloaded only when it is running and a copy changed. A unit that starts later reads the copies at
# its start, so the unit that reads them starts this job first (a drop-in's Wants= and After=).
# Why (Dec 1 2026): a server read the certificate only at start (systemd LoadCredential), so each renewal of a short-lived
# certificate restarted PostgreSQL and dropped its connections. PostgreSQL and PgBouncer both read their TLS files again at a
# reload.
# Why --no-block (Dec 8 2026): the server unit is ordered After= this job (reads-copies-first.conf), so a reload asked for
# from inside this job waits for this job to end while this job waits for the reload. On Elestio that held both from
# 1:24 AM CST Dec 6 until Dec 8, and every computer-row apply that touched the server hung behind them. The reload is queued,
# this job ends, and systemd runs the reload next.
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
  systemctl reload --no-block "$RELOAD"
  echo "copied and reloaded $RELOAD"
else
  echo "copies current ($changed)"
fi
