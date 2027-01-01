#!/usr/bin/env bash
# Non-destructive verification of the newest Adsterra SQLite backup.
# Usage: sudo -u adsterra deploy/verify-backup.sh [path-to-backup.db.gz]
set -euo pipefail
cd /

BACKUP_DIR="${BACKUP_DIR:-/home/adsterra/backups}"
if [ "${1:-}" != "" ]; then
  BACKUP="$1"
else
  BACKUP="$(ls -1t "${BACKUP_DIR}"/adsterra-*.db.gz 2>/dev/null | head -n 1 || true)"
fi
if [ -z "${BACKUP}" ] || [ ! -f "${BACKUP}" ]; then
  echo "Backup tidak ditemukan di ${BACKUP_DIR} (atau path tidak valid)." >&2
  exit 1
fi

echo "Backup   : ${BACKUP} ($(du -h "${BACKUP}" | cut -f1))"
gzip -t "${BACKUP}"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/adsterra-restore-verify.XXXXXX")"
trap 'rm -rf "${TMP}"' EXIT
gunzip -c "${BACKUP}" > "${TMP}/adsterra.db"

INTEGRITY="$(sqlite3 "${TMP}/adsterra.db" "PRAGMA integrity_check;")"
echo "integrity: ${INTEGRITY}"
if [ "${INTEGRITY}" != "ok" ]; then
  echo "FAILED: PRAGMA integrity_check menghasilkan: ${INTEGRITY}" >&2
  exit 1
fi

echo "counts   :"
sqlite3 -separator '=' "${TMP}/adsterra.db" "
  SELECT 'domains', COUNT(*) FROM domains
  UNION ALL SELECT 'placements', COUNT(*) FROM placements
  UNION ALL SELECT 'smartlinks', COUNT(*) FROM smartlinks
  UNION ALL SELECT 'stats_daily', COUNT(*) FROM stats_daily
  UNION ALL SELECT 'deployments', COUNT(*) FROM deployments
  UNION ALL SELECT 'alerts_sent', COUNT(*) FROM alerts_sent
  UNION ALL SELECT 'job_runs', COUNT(*) FROM job_runs
  UNION ALL SELECT 'kv_store', COUNT(*) FROM kv_store
  ORDER BY 1;
"
echo "OK: backup dapat direstore dan lolos integrity_check."
