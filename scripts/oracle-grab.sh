#!/usr/bin/env bash
# Oracle Always Free capacity grabber — retries launching VM.Standard.A1.Flex until a slot is available.
#
# Designed to run either from GitHub Actions (.github/workflows/oracle-grab.yml, every 10 minutes)
# or manually on any machine with OCI CLI configured and OCI_REGION matching your home region
# (for Batam: set OCI_REGION to the exact region identifier shown in the OCI console).
#
# Required environment:
#   OCI_COMPARTMENT_ID     compartment OCID for the instance (tenancy OCID works too)
#   OCI_SUBNET_ID          subnet OCID in the Batam region
#   OCI_SSH_PUBLIC_KEY     contents of your id_ed25519.pub
# Optional:
#   OCI_SHAPE_CONFIGS      "ocpus:memoryGBs" candidates, default "1:6,2:12"
#   OCI_IMAGE_ID           Ubuntu 24.04 image OCID (auto-discovered when empty)
#   OCI_DISPLAY_PREFIX     name prefix, default "adsterra-a1" (used to avoid duplicates)
#   OCI_BOOT_VOLUME_GB     boot volume size, default 50 (Always Free allows 200 GB total)
#   OCI_MAX_ATTEMPTS       attempts per run, default 1; 0 = loop until found
#   OCI_SLEEP_SECONDS      sleep between attempts when OCI_MAX_ATTEMPTS=0, default 60
#   OCI_TRY_FAULT_DOMAINS  default 1: discover fault domains per AD and try each one
#   OCI_FAULT_DOMAINS      optional comma list overriding discovery, e.g. "FAULT-DOMAIN-1,FAULT-DOMAIN-2,FAULT-DOMAIN-3"
#   TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID   optional success/error notifications
set -euo pipefail

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }
squash() { printf '%s' "${1:-}" | tr '\n' ' ' | sed -E 's/[[:space:]]+/ /g' | cut -c1-"${2:-300}"; }

notify() {
  if [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${TELEGRAM_CHAT_ID:-}" ]; then
    curl -fsS -m 20 "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
      --data-urlencode "chat_id=${TELEGRAM_CHAT_ID}" \
      --data-urlencode "text=$1" >/dev/null 2>&1 || log "WARN: gagal mengirim notifikasi Telegram"
  fi
}

fail() {
  log "ERROR: $*"
  notify "❌ Oracle grabber error: $*"
  exit 2
}

command -v oci >/dev/null 2>&1 || fail "OCI CLI tidak ditemukan (pip install oci-cli)"
command -v jq >/dev/null 2>&1 || fail "jq tidak ditemukan"
command -v curl >/dev/null 2>&1 || fail "curl tidak ditemukan"

: "${OCI_COMPARTMENT_ID:?OCI_COMPARTMENT_ID wajib diisi}"
: "${OCI_SUBNET_ID:?OCI_SUBNET_ID wajib diisi}"
: "${OCI_SSH_PUBLIC_KEY:?OCI_SSH_PUBLIC_KEY wajib diisi (isi file .pub)}"

SHAPE="${OCI_SHAPE:-VM.Standard.A1.Flex}"
SHAPE_CONFIGS="${OCI_SHAPE_CONFIGS:-1:6,2:12}"
DISPLAY_PREFIX="${OCI_DISPLAY_PREFIX:-adsterra-a1}"
BOOT_VOLUME_GB="${OCI_BOOT_VOLUME_GB:-50}"
MAX_ATTEMPTS="${OCI_MAX_ATTEMPTS:-1}"
SLEEP_SECONDS="${OCI_SLEEP_SECONDS:-60}"

# 1) Stop creating duplicates once an adsterra-a1* instance already exists.
existing="$(oci compute instance list --compartment-id "$OCI_COMPARTMENT_ID" --all --output json 2>/dev/null \
  | jq --arg prefix "$DISPLAY_PREFIX" '[.data[] | select(."display-name" | startswith($prefix)) | {id, name: ."display-name", state: ."lifecycle-state"}]' 2>/dev/null || echo '[]')"
existing_count="$(printf '%s' "$existing" | jq 'length' 2>/dev/null || echo 0)"
if [ "${existing_count}" -gt 0 ]; then
  log "Instance dengan prefix '${DISPLAY_PREFIX}' sudah ada (${existing_count}); tidak membuat instance baru."
  printf '%s\n' "$existing"
  exit 0
fi

# 2) Availability domains in the home region.
ads_raw="$(oci iam availability-domain list --compartment-id "$OCI_COMPARTMENT_ID" --query 'data[].name' --output json 2>/dev/null)" \
  || fail "Gagal membaca availability domain (cek kredensial/region OCI)"
mapfile -t ADS < <(printf '%s' "$ads_raw" | jq -r '.[]' 2>/dev/null || true)
[ "${#ADS[@]}" -gt 0 ] || fail "Tidak ada availability domain ditemukan"
log "Shape: ${SHAPE} | kandidat: ${SHAPE_CONFIGS} | AD: ${ADS[*]}"

# 3) Image: explicit OCI_IMAGE_ID, or discover Canonical Ubuntu 24.04 for this shape.
discover_image() {
  local compartment="$1"
  oci compute image list --compartment-id "$compartment" \
    --operating-system "Canonical Ubuntu" \
    --operating-system-version "24.04" \
    --shape "$SHAPE" \
    --sort-by TIMECREATED --sort-order DESC \
    --query 'data[0].id' --raw-output 2>/dev/null || true
}

IMAGE_ID="${OCI_IMAGE_ID:-}"
if [ -z "$IMAGE_ID" ] || [ "$IMAGE_ID" = "null" ]; then
  IMAGE_ID="$(discover_image "$OCI_COMPARTMENT_ID")"
  if { [ -z "$IMAGE_ID" ] || [ "$IMAGE_ID" = "null" ]; } && [ -n "${OCI_TENANCY_OCID:-}" ]; then
    IMAGE_ID="$(discover_image "$OCI_TENANCY_OCID")"
  fi
fi
if [ -z "$IMAGE_ID" ] || [ "$IMAGE_ID" = "null" ]; then
  fail "Image Ubuntu 24.04 untuk ${SHAPE} tidak ditemukan; set OCI_IMAGE_ID (lihat docs/oracle-always-free.md)"
fi
log "Image: ${IMAGE_ID}"

# 4) Fault domain discovery (Oracle troubleshooting guide: "Change the shape. Change the fault domain.").
list_fault_domains() {
  local ad="$1"
  if [ -n "${OCI_FAULT_DOMAINS:-}" ]; then
    printf '%s\n' "$OCI_FAULT_DOMAINS" | tr ',' '\n' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | sed '/^$/d'
    return 0
  fi
  case "${OCI_TRY_FAULT_DOMAINS:-1}" in
    0|false|FALSE|no) return 0 ;;
  esac
  # IAM fault-domain list requires the tenancy OCID as compartment scope.
  local scope="${OCI_TENANCY_OCID:-$OCI_COMPARTMENT_ID}"
  oci iam fault-domain list --compartment-id "$scope" --availability-domain "$ad" \
    --query 'data[].name' --output json 2>/dev/null | jq -r '.[]?' 2>/dev/null || true
}

# 5) Retry loop: smallest shape first, across ADs and fault domains.
attempt=1
while [ "$MAX_ATTEMPTS" -eq 0 ] || [ "$attempt" -le "$MAX_ATTEMPTS" ]; do
  IFS=',' read -ra CONFIGS <<< "$SHAPE_CONFIGS"
  for cfg in "${CONFIGS[@]}"; do
    ocpus="${cfg%%:*}"
    mem="${cfg##*:}"
    case "$ocpus" in ''|*[!0-9]*) fail "OCI_SHAPE_CONFIGS tidak valid: ${SHAPE_CONFIGS}" ;; esac
    case "$mem" in ''|*[!0-9]*) fail "OCI_SHAPE_CONFIGS tidak valid: ${SHAPE_CONFIGS}" ;; esac
    shape_config="$(jq -nc --argjson ocpus "$ocpus" --argjson mem "$mem" '{ocpus:$ocpus,memoryInGBs:$mem}')"
    metadata="$(jq -nc --arg key "$OCI_SSH_PUBLIC_KEY" '{ssh_authorized_keys:$key}')"

    for ad in "${ADS[@]}"; do
      mapfile -t FDS < <(list_fault_domains "$ad")
      if [ "${#FDS[@]}" -eq 0 ]; then
        FDS=("")
      fi

      for fd in "${FDS[@]}"; do
        name="${DISPLAY_PREFIX}-$(date -u +%Y%m%d%H%M%S)"
        log "Percobaan ${attempt}: ${SHAPE} ${ocpus} OCPU/${mem} GB di ${ad}${fd:+ / ${fd}}"

        # --no-retry: OCI SDK retries 5xx (including "Out of host capacity") for ~100s per call.
        launch_args=(
          --no-retry
          --connection-timeout 10
          --read-timeout 45
          compute instance launch
          --compartment-id "$OCI_COMPARTMENT_ID"
          --availability-domain "$ad"
          --shape "$SHAPE"
          --shape-config "$shape_config"
          --subnet-id "$OCI_SUBNET_ID"
          --image-id "$IMAGE_ID"
          --display-name "$name"
          --boot-volume-size-in-gbs "$BOOT_VOLUME_GB"
          --metadata "$metadata"
          --output json
        )
        if [ -n "$fd" ]; then
          launch_args+=(--fault-domain "$fd")
        fi

        set +e
        out="$(oci "${launch_args[@]}" 2>&1)"
        rc=$?
        set -e

        if [ "$rc" -eq 0 ]; then
          instance_id="$(printf '%s' "$out" | jq -r '.data.id // .id // empty' 2>/dev/null || true)"
          log "SUCCESS: ${name} dibuat (${ocpus} OCPU/${mem} GB, ${ad}${fd:+ / ${fd}}) instance=${instance_id:-tidak terbaca}"
          printf '%s\n' "$out"
          notify "✅ Oracle A1 slot didapat! ${name} (${ocpus} OCPU/${mem} GB, ${ad}${fd:+ / ${fd}}) instance OCID: ${instance_id:-?}. Cek OCI Console untuk IP publik lalu jalankan deploy/setup-vps.sh."
          exit 0
        fi

        if printf '%s' "$out" | grep -qiE 'OutOfHostCapacity|out of host capacity|out of capacity'; then
          log "  penuh (Out of host capacity)"
          continue
        fi
        if printf '%s' "$out" | grep -qiE 'TooManyRequests|Too many requests'; then
          log "  terkena rate limit (429) — berhenti untuk run ini"
          exit 0
        fi
        if printf '%s' "$out" | grep -qiE 'ServiceUnavailable|InternalError|InternalServerError|RequestTimeout|timed out|timeout|connection reset|connection refused|connection aborted'; then
          log "  error sementara: $(squash "$out" 300)"
          continue
        fi

        log "  HARD ERROR: $(squash "$out" 400)"
        notify "❌ Oracle grabber error (bukan kapasitas): $(squash "$out" 280)"
        exit 2
      done
    done
  done

  attempt=$((attempt + 1))
  if [ "$MAX_ATTEMPTS" -eq 0 ] || [ "$attempt" -le "$MAX_ATTEMPTS" ]; then
    log "Semua kandidat penuh; menunggu ${SLEEP_SECONDS}s ..."
    sleep "$SLEEP_SECONDS"
  fi
done

log "Belum ada slot pada run ini."
exit 0
