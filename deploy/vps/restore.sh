#!/usr/bin/env bash
# Nexus — restore a backup made by backup.sh.
#
#   ./restore.sh --check <file.dump>     restore into a scratch database, count rows, drop it.
#                                        Touches nothing in production; backup.sh --verify runs it.
#   ./restore.sh <file.dump> [--uploads <uploads.tar.gz>] [--yes]
#                                        replace the production database (and uploads) with the
#                                        backup. Takes a safety backup first, stops api and web,
#                                        restores, starts them again and waits for healthy.
#   ./restore.sh --latest ...            use the newest file in $BACKUP_DIR/db (and uploads)
#
# A dump fetched from offsite storage works the same: copy it to the server first.

set -Eeuo pipefail

main() {
  # shellcheck source=lib.sh
  source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
  require_env_file

  local check=0 yes=0 latest=0 dump="" uploads=""
  while (($#)); do
    case "$1" in
      --check) check=1 ;;
      --yes) yes=1 ;;
      --latest) latest=1 ;;
      --uploads)
        uploads="$2"
        shift
        ;;
      -h | --help)
        sed -n '2,13p' "${BASH_SOURCE[0]}"
        return 0
        ;;
      -*) die "unknown option $1" ;;
      *) dump="$1" ;;
    esac
    shift
  done

  if ((latest)); then
    dump="$(newest "$BACKUP_DIR/db" '*.dump')"
    if ((check == 0)) && [[ -z "$uploads" ]]; then
      uploads="$(newest "$BACKUP_DIR/uploads" '*.tar.gz')"
    fi
  fi
  [[ -n "$dump" && -f "$dump" ]] || die "no dump file given or found (${dump:-none})"
  [[ -z "$uploads" || -f "$uploads" ]] || die "uploads archive $uploads not found"
  [[ -n "$(container_id postgres)" ]] || die "the postgres container is not running"

  if ((check)); then
    check_restore "$dump"
  else
    full_restore "$dump" "$uploads" "$yes"
  fi
}

newest() {
  find "$1" -maxdepth 1 -type f -name "$2" -print 2>/dev/null | sort | tail -n 1
}

ensure_app_role() {
  local pw
  pw="$(env_get NEXUS_APP_DB_PASSWORD)"
  # Roles live outside the dump; the grants inside it name nexus_app
  printf "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_app') THEN CREATE ROLE nexus_app LOGIN; END IF; END \$\$;\nALTER ROLE nexus_app WITH LOGIN PASSWORD '%s';\n" "$pw" |
    psql_owner -d postgres
}

restore_into() {
  local db="$1" dump="$2"
  psql_owner -d postgres -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE);"
  psql_owner -d postgres -c "CREATE DATABASE \"$db\" OWNER nexus;"
  ensure_app_role
  compose exec -T postgres pg_restore -U nexus -d "$db" --exit-on-error --no-comments <"$dump"
}

check_restore() {
  local dump="$1" scratch="nexus_restore_check" tables migrations users orgs
  log "restore check of $(basename "$dump") into scratch database $scratch"
  restore_into "$scratch" "$dump" || {
    psql_owner -d postgres -c "DROP DATABASE IF EXISTS \"$scratch\" WITH (FORCE);" || true
    die "restore check FAILED for $dump"
  }
  tables="$(psql_owner -d "$scratch" -tA -c "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'")"
  migrations="$(psql_owner -d "$scratch" -tA -c "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL" 2>/dev/null || echo 0)"
  orgs="$(psql_owner -d "$scratch" -tA -c 'SELECT count(*) FROM "Organization"' 2>/dev/null || echo 0)"
  users="$(psql_owner -d "$scratch" -tA -c 'SELECT count(*) FROM "User"' 2>/dev/null || echo 0)"
  psql_owner -d postgres -c "DROP DATABASE \"$scratch\" WITH (FORCE);"
  ((tables > 0)) || die "restore check FAILED: no tables in $dump"
  log "restore check OK: $tables tables, $migrations migrations, $orgs organizations, $users users"
}

full_restore() {
  local dump="$1" uploads="$2" yes="$3" answer safety
  if ((yes == 0)); then
    printf 'This REPLACES the production database%s with\n  %s\nType "restore" to continue: ' \
      "${uploads:+ and uploads}" "$dump" >&2
    read -r answer
    [[ "$answer" == restore ]] || die "aborted"
  fi

  log "safety backup of the current state"
  safety="$("$KIT_DIR/backup.sh" --label pre-restore --print-path)" || die "safety backup failed; nothing was changed"
  log "safety backup: $safety"

  log "stopping api and web"
  compose stop api web

  log "restoring database from $(basename "$dump")"
  restore_into nexus "$dump" || die "restore failed; the database may be partial. Restore the safety backup: $0 $safety --yes"

  if [[ -n "$uploads" ]]; then
    log "restoring uploads from $(basename "$uploads")"
    docker run --rm -i -v "${COMPOSE_PROJECT}_uploads:/data" postgres:17-alpine \
      sh -c 'find /data -mindepth 1 -delete && tar -C /data -xzf - && chown -R 1000:1000 /data' <"$uploads"
  fi

  log "starting api and web"
  compose up -d --no-deps api web
  wait_healthy api 240 || die "the API is not healthy after the restore; see: docker compose logs api"
  wait_healthy web 120 || die "the web app is not healthy after the restore"
  log "restore done. Safety backup of the replaced state: $safety"
}

main "$@"
exit $?
