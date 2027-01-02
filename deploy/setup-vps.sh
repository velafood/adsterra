#!/usr/bin/env bash
# Bootstrap a fresh Ubuntu 24.04 VPS (Vultr Singapore / Oracle / etc.) for
# Adsterra Publisher Automation (Phase 0-3).
#
# Usage (as root):
#   sudo bash deploy/setup-vps.sh
# Optional overrides:
#   REPO_URL=https://github.com/<you>/<repo>.git sudo -E bash deploy/setup-vps.sh
#   APP_USER=adsterra APP_DIR=/home/adsterra/projects/adsterra VERIFY_CONCURRENCY=8 sudo -E bash deploy/setup-vps.sh
#
# What it does:
#   - apt update/upgrade + base packages (git, sqlite3, ufw, fail2ban, ...)
#   - creates a 2 GB swapfile (idempotent)
#   - installs Node.js 26 (NodeSource)
#   - creates the app user, copies root's authorized_keys, enables UFW (22/80/443)
#   - copies/clones the repo into APP_DIR and runs `npm ci`
#   - installs Chromium + OS deps for Playwright (into the app user's cache)
#   - creates .env from .env.example (fixture mode) if missing
#   - installs systemd units + daily SQLite backup cron
set -euo pipefail

APP_USER="${APP_USER:-adsterra}"
APP_DIR="${APP_DIR:-/home/${APP_USER}/projects/adsterra}"
REPO_URL="${REPO_URL:-}"
SWAP_SIZE_GB="${SWAP_SIZE_GB:-2}"
NODE_MAJOR="${NODE_MAJOR:-26}"
PLAYWRIGHT_VERSION="${PLAYWRIGHT_VERSION:-1.64.0}"
VERIFY_CONCURRENCY="${VERIFY_CONCURRENCY:-8}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

log() { printf '\n==> %s\n' "$*"; }

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Jalankan sebagai root: sudo bash deploy/setup-vps.sh" >&2
  exit 1
fi

log "APT update & base packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get upgrade -y
apt-get install -y curl ca-certificates git sqlite3 ufw fail2ban rsync jq unzip

log "Swap ${SWAP_SIZE_GB} GB (jika belum ada)"
if ! swapon --show | grep -q '/swapfile'; then
  if [ ! -f /swapfile ]; then
    fallocate -l "${SWAP_SIZE_GB}G" /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=$((SWAP_SIZE_GB * 1024)) status=none
  fi
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

log "Install Node.js ${NODE_MAJOR}.x"
current_major=""
if command -v node >/dev/null 2>&1; then
  current_major="$(node -v | sed 's/^v//' | cut -d. -f1)"
fi
if [ "${current_major}" != "${NODE_MAJOR}" ]; then
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
  apt-get install -y nodejs
fi
echo "node $(node -v) / npm $(npm -v)"

log "Create user ${APP_USER} (jika belum ada) & salin SSH key"
if ! id -u "${APP_USER}" >/dev/null 2>&1; then
  useradd -m -s /bin/bash "${APP_USER}"
  usermod -aG sudo "${APP_USER}"
fi
APP_HOME="$(getent passwd "${APP_USER}" | cut -d: -f6)"

log "Siapkan path Node ${NODE_MAJOR} untuk systemd unit (${APP_HOME}/.local/node26/bin/node)"
NODE_BIN="$(command -v node)"
install -d -o "${APP_USER}" -g "${APP_USER}" "${APP_HOME}/.local/node26/bin"
ln -sfn "${NODE_BIN}" "${APP_HOME}/.local/node26/bin/node"

# Source keys: root (Vultr) or the default ubuntu user (Oracle Cloud images).
KEY_SOURCE=""
if [ -s /root/.ssh/authorized_keys ]; then
  KEY_SOURCE="/root/.ssh/authorized_keys"
elif [ -s /home/ubuntu/.ssh/authorized_keys ]; then
  KEY_SOURCE="/home/ubuntu/.ssh/authorized_keys"
fi
if [ -n "${KEY_SOURCE}" ] && [ ! -s "${APP_HOME}/.ssh/authorized_keys" ]; then
  install -d -m 700 -o "${APP_USER}" -g "${APP_USER}" "${APP_HOME}/.ssh"
  install -m 600 -o "${APP_USER}" -g "${APP_USER}" "${KEY_SOURCE}" "${APP_HOME}/.ssh/authorized_keys"
fi

log "Firewall UFW: izinkan OpenSSH, 80, 443"
ufw allow OpenSSH >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw --force enable
systemctl enable --now fail2ban >/dev/null 2>&1 || true

log "Siapkan direktori aplikasi ${APP_DIR}"
install -d -o "${APP_USER}" -g "${APP_USER}" "$(dirname "${APP_DIR}")"
if [ ! -f "${APP_DIR}/package.json" ]; then
  if [ -n "${REPO_URL}" ]; then
    runuser -u "${APP_USER}" -- env HOME="${APP_HOME}" git clone "${REPO_URL}" "${APP_DIR}"
  elif [ -f "${REPO_ROOT}/package.json" ] && [ "${REPO_ROOT}" != "${APP_DIR}" ]; then
    echo "Menyalin repo dari ${REPO_ROOT} ke ${APP_DIR} ..."
    install -d -o "${APP_USER}" -g "${APP_USER}" "${APP_DIR}"
    rsync -a --exclude node_modules --exclude data --exclude dist-sites --exclude .env "${REPO_ROOT}/" "${APP_DIR}/"
  else
    echo "!! ${APP_DIR}/package.json tidak ditemukan." >&2
    echo "   Clone repo ke ${APP_DIR} dulu, atau jalankan dengan REPO_URL=https://github.com/<anda>/<repo>.git" >&2
    exit 1
  fi
fi
chown -R "${APP_USER}:${APP_USER}" "${APP_DIR}"

log "Install npm dependencies (npm ci)"
runuser -u "${APP_USER}" -- env HOME="${APP_HOME}" bash -lc "cd '${APP_DIR}' && npm ci --no-fund --no-audit"

log "Install Chromium + dependensi OS untuk Playwright ${PLAYWRIGHT_VERSION}"
if PLAYWRIGHT_BROWSERS_PATH="${APP_HOME}/.cache/ms-playwright" \
  bash -lc "cd '${APP_DIR}' && npx --yes playwright@${PLAYWRIGHT_VERSION} install --with-deps chromium"; then
  chown -R "${APP_USER}:${APP_USER}" "${APP_HOME}/.cache"
else
  echo "WARNING: instalasi Chromium gagal (umumnya terjadi di ARM64). Setup tetap dilanjutkan;" >&2
  echo "         worker + dashboard tetap jalan, tetapi job verify-sites butuh Chromium." >&2
  echo "         Lihat docs/oracle-always-free.md bagian Chromium di ARM64." >&2
fi

log "Buat .env dari .env.example (jika belum ada)"
if [ ! -f "${APP_DIR}/.env" ]; then
  runuser -u "${APP_USER}" -- cp "${APP_DIR}/.env.example" "${APP_DIR}/.env"
  runuser -u "${APP_USER}" -- sed -i "s/^VERIFY_CONCURRENCY=.*/VERIFY_CONCURRENCY=${VERIFY_CONCURRENCY}/" "${APP_DIR}/.env"
  runuser -u "${APP_USER}" -- sed -i "s/^ADSTERRA_TRANSPORT=.*/ADSTERRA_TRANSPORT=fixture/" "${APP_DIR}/.env"
  echo ">> .env dibuat (mode fixture). Edit ${APP_DIR}/.env untuk mengisi token & Telegram."
fi
chmod 600 "${APP_DIR}/.env"
chown "${APP_USER}:${APP_USER}" "${APP_DIR}/.env"

log "Install systemd units"
install -m 644 "${APP_DIR}/deploy/adsterra-worker.service" /etc/systemd/system/adsterra-worker.service
install -m 644 "${APP_DIR}/deploy/adsterra-dashboard.service" /etc/systemd/system/adsterra-dashboard.service
install -m 644 "${APP_DIR}/deploy/adsterra-backup-offsite.service" /etc/systemd/system/adsterra-backup-offsite.service
install -m 644 "${APP_DIR}/deploy/adsterra-backup-offsite.timer" /etc/systemd/system/adsterra-backup-offsite.timer
install -m 644 "${APP_DIR}/deploy/adsterra-backup-verify.service" /etc/systemd/system/adsterra-backup-verify.service
install -m 644 "${APP_DIR}/deploy/adsterra-backup-verify.timer" /etc/systemd/system/adsterra-backup-verify.timer
sed -i "s|/home/adsterra/projects/adsterra|${APP_DIR}|g; s|/home/adsterra/.cache|${APP_HOME}/.cache|g; s|/home/adsterra/.local/node26|${APP_HOME}/.local/node26|g; s|^User=adsterra$|User=${APP_USER}|; s|^Group=adsterra$|Group=${APP_USER}|" \
  /etc/systemd/system/adsterra-worker.service /etc/systemd/system/adsterra-dashboard.service \
  /etc/systemd/system/adsterra-backup-offsite.service /etc/systemd/system/adsterra-backup-verify.service
systemctl daemon-reload
systemctl enable --now adsterra-backup-offsite.timer adsterra-backup-verify.timer >/dev/null 2>&1 || true

log "Install backup SQLite harian (cron 03:30 UTC / 10:30 WIB)"
install -d -m 700 -o "${APP_USER}" -g "${APP_USER}" "${APP_HOME}/backups"
install -m 755 "${APP_DIR}/deploy/backup-db.sh" /usr/local/bin/adsterra-backup-db
sed -i "s|/home/adsterra/projects/adsterra|${APP_DIR}|g; s|/home/adsterra/backups|${APP_HOME}/backups|g" /usr/local/bin/adsterra-backup-db
cat > /etc/cron.d/adsterra-backup <<EOF
# Backup SQLite harian 03:30 UTC (10:30 WIB); simpan 14 hari
30 3 * * * ${APP_USER} /usr/local/bin/adsterra-backup-db >> /var/log/adsterra-backup.log 2>&1
EOF
chmod 644 /etc/cron.d/adsterra-backup

log "Selesai. Langkah berikutnya:"
cat <<EOF
1) Edit ${APP_DIR}/.env:
     nano ${APP_DIR}/.env
   Isi: ADSTERRA_API_KEY, ADSTERRA_TRANSPORT=live, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
        DASHBOARD_USER/DASHBOARD_PASSWORD (opsional), VERIFY_CONCURRENCY=${VERIFY_CONCURRENCY}
2) Jalankan sebagai ${APP_USER}:
     sudo -iu ${APP_USER}
     cd ${APP_DIR}
     npx tsx src/cli.ts settings set api_token_expires_at YYYY-MM-DD
     npx tsx src/cli.ts doctor
     exit
3) Aktifkan service:
     sudo systemctl enable --now adsterra-worker adsterra-dashboard
     sudo systemctl status adsterra-worker --no-pager
     journalctl -u adsterra-worker -f
4) Dashboard hanya listen di 127.0.0.1:8787. Dari laptop:
     ssh -N -L 8787:127.0.0.1:8787 ${APP_USER}@<IP_VPS>
   lalu buka http://127.0.0.1:8787
EOF
