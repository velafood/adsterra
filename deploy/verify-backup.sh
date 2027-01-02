#!/usr/bin/env bash
# Non-destructive verification of the newest Adsterra SQLite backup.
# Writes last-verify.json and sends a Telegram alert on failure when configured.
# Usage: deploy/verify-backup.sh [path-to-backup.db.gz]
set -euo pipefail
cd /

BACKUP_DIR="${BACKUP_DIR:-/home/adsterra/backups}"
if [ "${1:-}" != "" ]; then
  BACKUP="$1"
else
  BACKUP="$(ls -1t "${BACKUP_DIR}"/adsterra-*.db.gz 2>/dev/null | head -n 1 || true)"
fi
TMP=""
cleanup() {
  if [ -n "${TMP}" ] && [ -d "${TMP}" ]; then
    rm -rf "${TMP}"
  fi
}
trap cleanup EXIT

write_status() {
  local ok="$1"
  local integrity="$2"
  local counts="$3"
  local now
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  local tmp_json="${BACKUP_DIR}/.last-verify.json.$$"
  printf '{"ok":%s,"verifiedAt":"%s","file":"%s","integrity":"%s","counts":"%s"}\n' \
    "${ok}" "${now}" "${BACKUP:-}" "${integrity}" "${counts}" > "${tmp_json}" 2>/dev/null || return 0
  mv "${tmp_json}" "${BACKUP_DIR}/last-verify.json" 2>/dev/null || true
}

notify_failure() {
  local message="$1"
  write_status "false" "${2:-error}" ""
  echo "FAILED: ${message}" >&2
  if [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${TELEGRAM_CHAT_ID:-}" ]; then
    curl -sS --max-time 10 -X POST \
      "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
      --data-urlencode "chat_id=${TELEGRAM_CHAT_ID}" \
      --data-urlencode "text=Verifikasi backup Adsterra GAGAL: ${message}" \
      >/dev/null 2>&1 || true
  fi
  exit 1
}

if [ -z "${BACKUP}" ] || [ ! -f "${BACKUP}" ]; then
  notify_failure "Backup tidak ditemukan di ${BACKUP_DIR} (atau path tidak valid)." "missing"
fi

echo "Backup   : ${BACKUP} ($(du -h "${BACKUP}" | cut -f1))"
gzip -t "${BACKUP}" || notify_failure "gzip -t gagal untuk ${BACKUP}." "gzip_error"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/adsterra-restore-verify.XXXXXX")"
gunzip -c "${BACKUP}" > "${TMP}/adsterra.db" || notify_failure "Ekstraksi gzip gagal." "extract_error"

INTEGRITY="$(sqlite3 "${TMP}/adsterra.db" "PRAGMA integrity_check;" 2>&1 || true)"
echo "integrity: ${INTEGRITY}"
if [ "${INTEGRITY}" != "ok" ]; then
  notify_failure "PRAGMA integrity_check menghasilkan: ${INTEGRITY}" "integrity_error"
fi

COUNT_ROWS="$(sqlite3 -separator '=' "${TMP}/adsterra.db" "
  SELECT 'domains', COUNT(*) FROM domains
  UNION ALL SELECT 'placements', COUNT(*) FROM placements
  UNION ALL SELECT 'smartlinks', COUNT(*) FROM smartlinks
  UNION ALL SELECT 'stats_daily', COUNT(*) FROM stats_daily
  UNION ALL SELECT 'deployments', COUNT(*) FROM deployments
  UNION ALL SELECT 'alerts_sent', COUNT(*) FROM alerts_sent
  UNION ALL SELECT 'job_runs', COUNT(*) FROM job_runs
  UNION ALL SELECT 'kv_store', COUNT(*) FROM kv_store
  ORDER BY 1;
")"
echo "counts   :"
printf '%s\n' "${COUNT_ROWS}"
COUNTS_ONELINE="$(printf '%s\n' "${COUNT_ROWS}" | paste -sd ',' -)"
write_status "true" "${INTEGRITY}" "${COUNTS_ONELINE}"
echo "OK: backup dapat direstore dan lolos integrity_check."
