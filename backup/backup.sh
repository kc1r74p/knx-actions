#!/bin/sh
# Back up /config and /data with restic, forever: once at start, then every BACKUP_EVERY seconds.
#   RESTIC_REPOSITORY   where (s3:https://s3.example.com/bucket, sftp:user@host:/backups, rclone:remote:path, /repo, ...)
#   RESTIC_PASSWORD     encrypts the backup: keep it somewhere else too, without it the backup is unreadable
#   BACKUP_EVERY        seconds between runs, default 86400 (a day)
#   BACKUP_HISTORY      "true" (default): also back up history.db, as a consistent copy made by sqlite
#   BACKUP_KEEP         "--keep-daily 7 --keep-weekly 4 --keep-monthly 6" (restic forget options)
#   BACKUP_PING_URL     optional: GET after each successful run (healthchecks.io and similar tell you when it stops)
# The S3 / B2 / rclone credentials are the usual environment variables of restic and rclone.
set -eu

: "${RESTIC_REPOSITORY:?set RESTIC_REPOSITORY}"
: "${RESTIC_PASSWORD:?set RESTIC_PASSWORD}"
EVERY="${BACKUP_EVERY:-86400}"
KEEP="${BACKUP_KEEP:---keep-daily 7 --keep-weekly 4 --keep-monthly 6}"
STAGE=/tmp/stage

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) backup: $*"; }

run_once() {
  rm -rf "$STAGE" && mkdir -p "$STAGE"
  # history.db is in WAL mode: copying the files while the server writes can tear them, sqlite makes a consistent copy
  if [ "${BACKUP_HISTORY:-true}" = "true" ] && [ -f /data/history.db ]; then
    sqlite3 /data/history.db ".backup '$STAGE/history.db'" || { log "history.db copy failed, backing up without it"; rm -f "$STAGE/history.db"; }
  fi
  # shellcheck disable=SC2086
  restic backup --host knx-actions --exclude '/data/history.db*' --exclude '/data/*.tmp' /config /data "$STAGE" \
    && restic forget $KEEP --prune --host knx-actions
}

if ! restic cat config >/dev/null 2>&1; then
  log "no repository at $RESTIC_REPOSITORY yet: creating it"
  restic init
fi

while true; do
  if run_once; then
    log "ok"
    [ -z "${BACKUP_PING_URL:-}" ] || wget -q -O /dev/null "$BACKUP_PING_URL" || log "could not reach BACKUP_PING_URL"
  else
    log "FAILED (will try again in ${EVERY}s)"
  fi
  sleep "$EVERY"
done
