#!/usr/bin/env bash
# Upload the latest SQLite backup to Cloudflare R2 (S3-compatible) via rclone.
# Required env (biasanya dari .env lewat systemd EnvironmentFile):
#   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
# Optional:
#   R2_PREFIX (default "adsterra"), R2_KEEP_DAYS (default 30), BACKUP_DIR
# Usage: deploy/backup-offsite.sh [backup-file.db.gz]
set -euo pipefail
cd /

BACKUP_DIR="${BACKUP_DIR:-/home/adsterra/backups}"
PREFIX="${R2_PREFIX:-adsterra}"
KEEP_DAYS="${R2_KEEP_DAYS:-30}"
STATUS_FILE="${BACKUP_DIR}/last-offsite.json"

if [ -z "${R2_ACCOUNT_ID:-}" ] || [ -z "${R2_ACCESS_KEY_ID:-}" ] || \
   [ -z "${R2_SECRET_ACCESS_KEY:-}" ] || [ -z "${R2_BUCKET:-}" ]; then
  echo "SKIP: R2 belum dikonfigurasi (set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET di .env)."
  exit 0
fi

if ! command -v rclone >/dev/null 2>&1; then
  echo "ERROR: rclone belum terpasang. Install dengan: sudo apt-get install -y rclone" >&2
  exit 1
fi

if [ "${1:-}" != "" ]; then
  BACKUP="$1"
else
  BACKUP="$(ls -1t "${BACKUP_DIR}"/adsterra-*.db.gz 2>/dev/null | head -n 1 || true)"
fi
if [ -z "${BACKUP}" ] || [ ! -f "${BACKUP}" ]; then
  echo "Backup tidak ditemukan di ${BACKUP_DIR} (atau path tidak valid)." >&2
  exit 1
fi

export RCLONE_CONFIG_R2_TYPE=s3
export RCLONE_CONFIG_R2_PROVIDER=Cloudflare
export RCLONE_CONFIG_R2_ACCESS_KEY_ID="${R2_ACCESS_KEY_ID}"
export RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="${R2_SECRET_ACCESS_KEY}"
export RCLONE_CONFIG_R2_ENDPOINT="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"

BASENAME="$(basename "${BACKUP}")"
DEST="r2:${R2_BUCKET}/${PREFIX}/${BASENAME}"
rclone copyto "${BACKUP}" "${DEST}"

if [ "${KEEP_DAYS}" -gt 0 ] 2>/dev/null; then
  rclone delete "r2:${R2_BUCKET}/${PREFIX}" --min-age "${KEEP_DAYS}d" >/dev/null 2>&1 || true
fi

BYTES="$(stat -c%s "${BACKUP}")"
UPLOADED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
TMP_JSON="${BACKUP_DIR}/.last-offsite.json.$$"
printf '{"file":"%s","bucket":"%s","key":"%s","uploadedAt":"%s","bytes":%s}\n' \
  "${BASENAME}" "${R2_BUCKET}" "${PREFIX}/${BASENAME}" "${UPLOADED_AT}" "${BYTES}" > "${TMP_JSON}"
mv "${TMP_JSON}" "${STATUS_FILE}"
echo "Offsite OK: ${DEST} ($(du -h "${BACKUP}" | cut -f1))"
