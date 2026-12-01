#!/bin/sh
# tools/start-a-computer/do-work/cap-the-journal.sh
#
# Runs as root on a computer, sent over SSH on standard input (`ssh root@ADDRESS env JOURNAL_MAX=... JOURNAL_WORDS=... sh -s
# < this file`, with JOURNAL_FILE), by start-a-computer.mjs after the machine is set up, and by every apply whose computer's cap drop-in is missing
# or says other words. The system journal is the one log a computer keeps. The drop-in's words are JOURNAL_WORDS, written by
# start-a-computer.mjs `journalCapWords` alone: SystemMaxUse (read-data/settings.json `journal.system_max_use`, the same number
# on every place, which is JOURNAL_MAX) and ForwardToSyslog=no, so rsyslog no longer writes a second, uncapped copy of every engine line to /var/log/syslog
# (a weekly rotation let that copy fill a disk in days). The journal on disk is trimmed to the cap, and the numbered syslog
# copies already rotated away, which only repeat what the journal holds, are removed. ROOT (empty on a machine) is put
# before every folder, so the tests run this on a made-up folder.
#
# The drop-in is written, and the journal restarted to read it, only when its words differ from the ones there. Every apply
# used to restart the journal, and every service that logs waits while it comes back: on Nov 20 2026 at 5:42 AM CST one
# front-door sign-in page that had sent its first byte took over 5 s for the rest, in the same second as a restart that
# changed nothing.
set -eu
ROOT=${ROOT:-}
case "$JOURNAL_MAX" in [0-9]*[KMG]) ;; *) echo "JOURNAL_MAX must be a size such as 500M." >&2; exit 2 ;; esac
install -d -m 0755 "$ROOT/etc/systemd/journald.conf.d"
# The drop-in is JOURNAL_FILE (start-a-computer.mjs JOURNAL_CAP_FILE). systemd reads every journald drop-in, /etc and /usr/lib
# alike, in the order of its file name, and the last one to set a key wins: a name that sorts after every package's drop-in
# (systemd's own /usr/lib/systemd/journald.conf.d/syslog.conf says ForwardToSyslog=yes) is the one whose words hold. Dec 1 2026:
# the cap had been 99-journal-cap.conf, which sorts before syslog.conf, so rsyslog kept writing its copy on every computer.
# An earlier cap file of this script under another name is removed.
case "${JOURNAL_FILE:-}" in /etc/systemd/journald.conf.d/*.conf) ;; *) echo "JOURNAL_FILE must be a drop-in in /etc/systemd/journald.conf.d." >&2; exit 2 ;; esac
CAP="$ROOT$JOURNAL_FILE"
for old in "$ROOT"/etc/systemd/journald.conf.d/*journal-cap.conf; do [ "$old" = "$CAP" ] || [ ! -e "$old" ] || rm -f -- "$old"; done
[ -n "${JOURNAL_WORDS:-}" ] || { echo "JOURNAL_WORDS must be the drop-in's words." >&2; exit 2; }
WANT=$(printf '%s' "$JOURNAL_WORDS")
if [ ! -f "$CAP" ] || [ "$(cat "$CAP")" != "$WANT" ]; then
  printf '%s\n' "$WANT" > "$CAP"
  systemctl restart systemd-journald
fi
journalctl --vacuum-size="$JOURNAL_MAX"
rm -f "$ROOT"/var/log/syslog.[0-9]
