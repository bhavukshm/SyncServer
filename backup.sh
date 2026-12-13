#!/usr/bin/env bash
set -euo pipefail

DATA_DIR="${DATA_DIR:-./data}"
BACKUP_DIR="${BACKUP_DIR:-./backups/$(date -u +%Y%m%dT%H%M%SZ)}"
RCLONE_REMOTE="${RCLONE_REMOTE:-}"

mkdir -p "${BACKUP_DIR}"

for service_dir in "${DATA_DIR}"/*/; do
  [[ -d "${service_dir}" ]] || continue
  name="$(basename "${service_dir}")"
  [[ "${name}" == "backups" ]] && continue
  mkdir -p "${BACKUP_DIR}/${name}"

  if [[ -f "${service_dir}db.sqlite" ]]; then
    sqlite3 "${service_dir}db.sqlite" ".timeout 10000" ".backup '${BACKUP_DIR}/${name}/db.sqlite'"
  fi
  if [[ -d "${service_dir}assets" ]]; then
    cp -a "${service_dir}assets" "${BACKUP_DIR}/${name}/assets"
  fi
done

if [[ -n "${RCLONE_REMOTE}" ]]; then
  rclone copy "${BACKUP_DIR}" "${RCLONE_REMOTE}/$(basename "${BACKUP_DIR}")"
fi

echo "Backup saved to ${BACKUP_DIR}"
