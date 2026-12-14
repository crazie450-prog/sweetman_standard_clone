# shellcheck shell=bash
# Helpers shared by deploy.sh, backup.sh, restore.sh and healthcheck.sh.
# Sourced, never run.

# shellcheck disable=SC2034 # used by the scripts that source this file
KIT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$KIT_DIR/../.." && pwd)"
ENV_FILE="${NEXUS_ENV_FILE:-$KIT_DIR/.env}"
STATE_DIR="$KIT_DIR/.state"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/nexus}"
COMPOSE_PROJECT="nexus"

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
warn() { printf '%s WARNING: %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() {
  printf '%s ERROR: %s\n' "$(date -u +%H:%M:%S)" "$*" >&2
  exit 1
}

# Read one key from .env without sourcing it: values such as
# MAIL_FROM=Nexus <no-reply@example.com> are valid for compose but not for bash.
env_get() {
  local key="$1" line value
  [[ -f "$ENV_FILE" ]] || return 0
  line="$(grep -E "^[[:space:]]*${key}=" "$ENV_FILE" | tail -n 1 || true)"
  value="${line#*=}"
  # Strip one pair of surrounding quotes, as compose does
  if [[ "$value" =~ ^\"(.*)\"$ || "$value" =~ ^\'(.*)\'$ ]]; then
    value="${BASH_REMATCH[1]}"
  fi
  printf '%s' "$value"
}

# Write KEY=value into .env, replacing an existing line or appending one.
env_set() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp "$ENV_FILE.XXXXXX")"
  if grep -qE "^${key}=" "$ENV_FILE"; then
    awk -v k="$key" -v v="$value" 'BEGIN{FS=OFS="="} $1==k {print k "=" v; next} {print}' "$ENV_FILE" >"$tmp"
  else
    cat "$ENV_FILE" >"$tmp"
    printf '%s=%s\n' "$key" "$value" >>"$tmp"
  fi
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

compose() {
  docker compose \
    --project-name "$COMPOSE_PROJECT" \
    --project-directory "$KIT_DIR" \
    --file "$KIT_DIR/docker-compose.yml" \
    --env-file "$ENV_FILE" \
    "$@"
}

# psql as the owner inside the postgres container; SQL on stdin
psql_owner() {
  compose exec -T -e PGOPTIONS=--client-min-messages=warning postgres psql -X -q -v ON_ERROR_STOP=1 -U nexus "$@"
}

container_id() {
  compose ps -q "$1" 2>/dev/null | head -n 1
}

# Wait until a service's container reports healthy. Returns 1 on unhealthy or timeout.
wait_healthy() {
  local service="$1" timeout="${2:-180}" waited=0 cid status
  while ((waited < timeout)); do
    cid="$(container_id "$service")"
    if [[ -n "$cid" ]]; then
      status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || echo missing)"
      case "$status" in
        healthy) return 0 ;;
        unhealthy)
          warn "$service is unhealthy"
          return 1
          ;;
      esac
    fi
    sleep 3
    waited=$((waited + 3))
  done
  warn "$service did not become healthy within ${timeout}s (last status: ${status:-no container})"
  return 1
}

require_env_file() {
  [[ -f "$ENV_FILE" ]] || die "$ENV_FILE is missing: cp $KIT_DIR/.env.production.example $KIT_DIR/.env and fill it in"
}
