#!/usr/bin/env bash
# Nexus — back up the database (and locally stored uploads).
#
#   ./backup.sh                    one backup now
#   ./backup.sh --verify           ... then restore it into a scratch database to prove it reads
#   ./backup.sh --label pre-x      add a label to the file names (deploy.sh uses pre-<sha>)
#   ./backup.sh --print-path       print the database dump's path on stdout
#
# Writes to $BACKUP_DIR (default /var/backups/nexus):
#   db/nexus-<UTC time>[-label].dump          pg_dump custom format (pg_restore reads it)
#   uploads/uploads-<UTC time>[-label].tar.gz the uploads volume, when STORAGE_PROVIDER is local
# Files older than BACKUP_RETENTION_DAYS (default 14) are deleted.
# With BACKUP_S3_URI and its keys in .env, each new file is also copied there
# (set a lifecycle rule on the bucket for offsite retention).
# With BACKUP_PING_URL in .env, a successful run pings it (healthchecks.io or similar).

set -Eeuo pipefail

main() {
  # shellcheck source=lib.sh
  source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
  require_env_file

  local label="" verify=0 print_path=0
  while (($#)); do
    case "$1" in
      --label)
        label="-${2//[^A-Za-z0-9_.-]/}"
        shift
        ;;
      --verify) verify=1 ;;
      --print-path) print_path=1 ;;
      -h | --help)
        sed -n '2,17p' "${BASH_SOURCE[0]}"
        return 0
        ;;
      *) die "unknown option $1" ;;
    esac
    shift
  done

  umask 077
  mkdir -p "$BACKUP_DIR/db" "$BACKUP_DIR/uploads"

  [[ -n "$(container_id postgres)" ]] || die "the postgres container is not running"

  local stamp db_file tmp storage uploads_file="" retention
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  db_file="$BACKUP_DIR/db/nexus-$stamp$label.dump"
  tmp="$db_file.partial"

  log "dumping database to $db_file"
  compose exec -T postgres pg_dump -U nexus -d nexus --format=custom --compress=6 >"$tmp" ||
    {
      rm -f "$tmp"
      die "pg_dump failed"
    }
  # A dump pg_restore cannot list is not a backup
  compose exec -T postgres pg_restore --list <"$tmp" >/dev/null ||
    {
      rm -f "$tmp"
      die "the dump is unreadable"
    }
  mv "$tmp" "$db_file"

  storage="$(env_get STORAGE_PROVIDER)"
  # Same default as the API: local unless STORAGE_PROVIDER says otherwise or a bucket is set
  if [[ "$storage" == local || (-z "$storage" && -z "$(env_get S3_BUCKET)") ]]; then
    uploads_file="$BACKUP_DIR/uploads/uploads-$stamp$label.tar.gz"
    log "archiving uploads to $uploads_file"
    docker run --rm -v "${COMPOSE_PROJECT}_uploads:/data:ro" postgres:17-alpine \
      tar -C /data -czf - . >"$uploads_file.partial" ||
      {
        rm -f "$uploads_file.partial"
        die "archiving uploads failed"
      }
    mv "$uploads_file.partial" "$uploads_file"
  fi

  if ((verify)); then
    "$KIT_DIR/restore.sh" --check "$db_file"
  fi

  offsite "$db_file" db
  [[ -z "$uploads_file" ]] || offsite "$uploads_file" uploads

  retention="$(env_get BACKUP_RETENTION_DAYS)"
  retention="${retention:-14}"
  find "$BACKUP_DIR/db" "$BACKUP_DIR/uploads" -type f -mtime "+$retention" -print -delete |
    sed 's/^/removed old backup: /' >&2 || true

  local ping
  ping="$(env_get BACKUP_PING_URL)"
  [[ -z "$ping" ]] || curl -fsS --max-time 10 --retry 3 -o /dev/null "$ping" || warn "backup ping failed"

  log "backup done ($(du -h "$db_file" | cut -f1) database)"
  ((print_path == 0)) || printf '%s\n' "$db_file"
}

offsite() {
  local file="$1" kind="$2" uri endpoint
  uri="$(env_get BACKUP_S3_URI)"
  [[ -n "$uri" ]] || return 0
  if [[ -z "$(env_get BACKUP_AWS_ACCESS_KEY_ID)" || -z "$(env_get BACKUP_AWS_SECRET_ACCESS_KEY)" ]]; then
    warn "BACKUP_S3_URI is set without BACKUP_AWS_ACCESS_KEY_ID/BACKUP_AWS_SECRET_ACCESS_KEY; offsite copy skipped"
    return 0
  fi
  endpoint="$(env_get BACKUP_S3_ENDPOINT)"
  local args=(s3 cp --only-show-errors "/backup/$kind/$(basename "$file")" "${uri%/}/$kind/")
  [[ -z "$endpoint" ]] || args+=(--endpoint-url "$endpoint")
  log "copying $(basename "$file") to ${uri%/}/$kind/"
  # Keys passed by name through the environment, never on the command line
  AWS_ACCESS_KEY_ID="$(env_get BACKUP_AWS_ACCESS_KEY_ID)" \
    AWS_SECRET_ACCESS_KEY="$(env_get BACKUP_AWS_SECRET_ACCESS_KEY)" \
    AWS_DEFAULT_REGION="$(env_get BACKUP_AWS_REGION)" \
    docker run --rm -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION \
    -v "$BACKUP_DIR:/backup:ro" amazon/aws-cli "${args[@]}" ||
    warn "offsite copy of $(basename "$file") failed; the local copy is kept"
}

main "$@"
exit $?
