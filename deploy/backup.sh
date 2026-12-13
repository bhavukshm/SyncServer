#!/usr/bin/env bash
# Safe SQLite hot-backup + rclone off-site sync script for Sync Gateway.
# Designed for cron, e.g. every hour:
#   0 * * * * /opt/sync-gateway/deploy/backup.sh >> /var/log/sync-gateway-backup.log 2>&1

set -euo pipefail

APP_DIR="${APP_DIR:-/opt/sync-gateway}"
DATA_DIR="${DATA_DIR:-${APP_DIR}/data}"
BACKUP_ROOT="${BACKUP_ROOT:-/var/backups/sync-gateway}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
RCLONE_REMOTE="${RCLONE_REMOTE:-}" # e.g. "b2:my-sync-backups/sync-gateway" or "s3:bucket/sync-gateway"
LOCK_FILE="${LOCK_FILE:-/tmp/sync-gateway-backup.lock}"

# Load optional overrides from .env if present
if [[ -f "${APP_DIR}/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "${APP_DIR}/.env"
  set +a
fi

if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "[ERROR] sqlite3 CLI not found. Install with: sudo apt-get install -y sqlite3" >&2
  exit 1
fi

# Prevent overlapping cron runs
exec 9>"${LOCK_FILE}"
if ! flock -n 9; then
  echo "[WARN] Backup already running; skipping."
  exit 0
fi

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
STAGE_DIR="${BACKUP_ROOT}/snapshots/${TIMESTAMP}"
mkdir -p "${STAGE_DIR}"

echo "[INFO] Starting SQLite hot-backup at ${TIMESTAMP} (data_dir=${DATA_DIR})"

# Discover every service directory under DATA_DIR (logseq, notes, future services...)
shopt -s nullglob
for service_dir in "${DATA_DIR}"/*/; do
  service_name="$(basename "${service_dir}")"
  [[ "${service_name}" == "backups" ]] && continue

  db_file="${service_dir}db.sqlite"
  service_stage="${STAGE_DIR}/${service_name}"
  mkdir -p "${service_stage}"

  if [[ -f "${db_file}" ]]; then
    # SQLite online backup API (.backup) safely snapshots WAL-mode DBs without stopping the server
    sqlite3 "${db_file}" ".timeout 10000" ".backup '${service_stage}/db.sqlite'"
    # Quick integrity check on the snapshot (does not lock live DB)
    integrity="$(sqlite3 "${service_stage}/db.sqlite" "PRAGMA integrity_check;")"
    if [[ "${integrity}" != "ok" ]]; then
      echo "[ERROR] Integrity check failed for ${service_name}: ${integrity}" >&2
      exit 1
    fi
    gzip -f "${service_stage}/db.sqlite"
    echo "[INFO] Backed up & verified ${service_name}/db.sqlite"
  fi

  # Sync binary assets if present (e.g. logseq/assets)
  if [[ -d "${service_dir}assets" ]]; then
    mkdir -p "${BACKUP_ROOT}/assets/${service_name}"
    if command -v rsync >/dev/null 2>&1; then
      rsync -a --delete "${service_dir}assets/" "${BACKUP_ROOT}/assets/${service_name}/"
    else
      cp -a "${service_dir}assets/." "${BACKUP_ROOT}/assets/${service_name}/"
    fi
    echo "[INFO] Synced ${service_name}/assets"
  fi
done
shopt -u nullglob

# Prune old local snapshots beyond RETENTION_DAYS
find "${BACKUP_ROOT}/snapshots" -mindepth 1 -maxdepth 1 -type d -mtime "+${RETENTION_DAYS}" -exec rm -rf {} +

# Push to off-site storage via rclone if configured
if [[ -n "${RCLONE_REMOTE}" ]]; then
  if ! command -v rclone >/dev/null 2>&1; then
    echo "[ERROR] RCLONE_REMOTE is set (${RCLONE_REMOTE}) but rclone is not installed." >&2
    exit 1
  fi
  echo "[INFO] Syncing backups to ${RCLONE_REMOTE}"
  rclone sync "${BACKUP_ROOT}/snapshots" "${RCLONE_REMOTE}/snapshots" --fast-list --transfers 4
  if [[ -d "${BACKUP_ROOT}/assets" ]]; then
    rclone sync "${BACKUP_ROOT}/assets" "${RCLONE_REMOTE}/assets" --fast-list --transfers 8
  fi
  echo "[INFO] rclone sync completed"
else
  echo "[INFO] RCLONE_REMOTE not set; local snapshot stored at ${STAGE_DIR}"
fi

echo "[INFO] Backup finished successfully at $(date -u +%Y%m%dT%H%M%SZ)"
