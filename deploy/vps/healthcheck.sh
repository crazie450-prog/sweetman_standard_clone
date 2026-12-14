#!/usr/bin/env bash
# Nexus — one-screen health report; exits non-zero when something needs attention.
#
#   ./healthcheck.sh            containers, /health inside and outside, disk, memory, last backup
#   ./healthcheck.sh --quiet    print problems only (for cron / a monitoring ping)
#
# What it cannot see: Redis being reachable from the API is not part of /health.
# The real Redis check is an uploaded document reaching "Requires review".

set -Eeuo pipefail

main() {
  # shellcheck source=lib.sh
  source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
  require_env_file

  local quiet=0 problems=0 service cid status api app newest age disk mem
  [[ "${1:-}" == --quiet ]] && quiet=1
  say() { ((quiet)) || printf '%s\n' "$*"; }
  bad() {
    printf 'PROBLEM: %s\n' "$*"
    problems=$((problems + 1))
  }

  say "release $(env_get RELEASE)"
  for service in postgres redis api web caddy; do
    cid="$(container_id "$service")"
    if [[ -z "$cid" ]]; then
      bad "$service has no container"
      continue
    fi
    status="$(docker inspect -f '{{.State.Status}}{{if .State.Health}}/{{.State.Health.Status}}{{end}} restarts={{.RestartCount}}' "$cid")"
    case "$status" in
      running/healthy* | running\ *) say "ok   $service $status" ;;
      *) bad "$service $status" ;;
    esac
  done

  api="$(env_get API_DOMAIN)"
  app="$(env_get APP_DOMAIN)"
  if out="$(curl -fsS --max-time 10 "https://$api/health" 2>&1)"; then
    say "ok   https://$api/health $out"
  else
    bad "https://$api/health: $out"
  fi
  if curl -fsS --max-time 10 -o /dev/null "https://$app/login" 2>/dev/null; then
    say "ok   https://$app/login"
  else
    bad "https://$app/login does not answer"
  fi

  disk="$(df -P / | awk 'NR==2 {gsub("%","",$5); print $5}')"
  if ((disk >= 85)); then bad "disk / is ${disk}% full (docker system prune, old backups)"; else say "ok   disk / ${disk}% used"; fi
  mem="$(free -m | awk '/^Mem:/ {printf "%d", $7*100/$2}')"
  if ((mem < 10)); then bad "only ${mem}% memory available"; else say "ok   memory ${mem}% available"; fi

  newest="$(find "$BACKUP_DIR/db" -maxdepth 1 -name '*.dump' -type f -printf '%T@ %p\n' 2>/dev/null | sort -n | tail -n 1 || true)"
  if [[ -z "$newest" ]]; then
    bad "no database backup in $BACKUP_DIR/db"
  else
    age=$((($(date +%s) - ${newest%%.*}) / 3600))
    if ((age > 26)); then bad "newest backup is ${age}h old: ${newest#* }"; else say "ok   newest backup ${age}h old: ${newest#* }"; fi
  fi

  if ((problems)); then
    return 1
  fi
  say "all good"
}

main "$@"
exit $?
