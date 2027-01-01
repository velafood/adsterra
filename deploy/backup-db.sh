#!/usr/bin/env bash
# Daily SQLite backup for Adsterra Publisher Automation.
# Installed as /usr/local/bin/adsterra-backup-db by deploy/setup-vps.sh.
set -euo pipefail
# Hindari error "Failed to restore initial working directory" saat dipanggil
# dari direktori yang tidak bisa diakses user adsterra (mis. cwd /root).
cd /

APP_DIR="${APP_DIR:-/home/adsterra/projects/adsterra}"
DB="${APP_DIR}/data/adsterra.db"
BACKUP_DIR="${BACKUP_DIR:-/home/adsterra/backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"

if [ ! -f "$DB" ]; then
  echo "DB not found: $DB"
  exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="${BACKUP_DIR}/adsterra-${STAMP}.db"

# sqlite3 .backup is safe while the worker is writing (WAL mode).
sqlite3 "$DB" ".timeout 5000" ".backup '${OUT}'"
gzip -9 "$OUT"
find "$BACKUP_DIR" -name 'adsterra-*.db.gz' -mtime +"$KEEP_DAYS" -delete
echo "Backup OK: ${OUT}.gz ($(du -h "${OUT}.gz" | cut -f1))"
