#!/usr/bin/env bash
# Nexus — build, migrate, switch, verify; roll back the containers on failure.
#
#   ./deploy.sh                 deploy DEPLOY_REF from .env (default origin/main)
#   ./deploy.sh <ref|sha>       deploy that branch, tag or commit
#   ./deploy.sh --here          deploy the commit checked out now, without fetching
#   ./deploy.sh --rollback      go back to the previous release's images
#   ./deploy.sh --rollback --force   ... even if migrations were added since
#   ./deploy.sh --check-env     validate .env and exit
#   ./deploy.sh --status        show the running release and container health
#
# Order: check .env → fetch and check out → build both images → start
# PostgreSQL and Redis → backup → `prisma migrate deploy` with the new image →
# set the nexus_app password → replace the API, wait for healthy → replace the
# web app, wait for healthy → Caddy → public check. If the API or the web app
# does not become healthy, the previous images are started again.
#
# Everything lives in main(), so `git checkout` replacing this file mid-run
# cannot change what bash executes.

set -Eeuo pipefail

main() {
  # shellcheck source=lib.sh
  source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

  local mode="deploy" ref="" force=0 skip_backup=0
  while (($#)); do
    case "$1" in
      --here) mode="here" ;;
      --rollback) mode="rollback" ;;
      --force) force=1 ;;
      --check-env) mode="check-env" ;;
      --status) mode="status" ;;
      --skip-backup) skip_backup=1 ;;
      -h | --help)
        sed -n '2,20p' "${BASH_SOURCE[0]}"
        return 0
        ;;
      -*) die "unknown option $1" ;;
      *) ref="$1" ;;
    esac
    shift
  done

  require_env_file
  mkdir -p "$STATE_DIR"

  case "$mode" in
    check-env)
      check_env
      log "env OK"
      return 0
      ;;
    status)
      status
      return 0
      ;;
  esac

  # One deployment at a time
  exec 9>"$STATE_DIR/deploy.lock"
  flock -n 9 || die "another deployment is running"

  check_env

  if [[ "$mode" == "rollback" ]]; then
    rollback "$force"
    return
  fi

  deploy "$mode" "$ref" "$skip_backup"
}

check_env() {
  local errors=() key value
  for key in APP_DOMAIN API_DOMAIN ACME_EMAIL POSTGRES_PASSWORD NEXUS_APP_DB_PASSWORD \
    REDIS_PASSWORD JWT_ACCESS_SECRET JWT_REFRESH_SECRET; do
    [[ -n "$(env_get "$key")" ]] || errors+=("$key is required")
  done
  for key in POSTGRES_PASSWORD NEXUS_APP_DB_PASSWORD REDIS_PASSWORD; do
    value="$(env_get "$key")"
    [[ -z "$value" || "$value" =~ ^[A-Za-z0-9_-]{16,}$ ]] ||
      errors+=("$key must be 16+ characters of A-Z a-z 0-9 _ - (it goes into a URL); use: openssl rand -hex 32")
  done
  for key in JWT_ACCESS_SECRET JWT_REFRESH_SECRET; do
    value="$(env_get "$key")"
    [[ -z "$value" || ${#value} -ge 32 ]] || errors+=("$key must be at least 32 characters")
  done
  [[ -z "$(env_get JWT_ACCESS_SECRET)" || "$(env_get JWT_ACCESS_SECRET)" != "$(env_get JWT_REFRESH_SECRET)" ]] ||
    errors+=("JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must differ")
  for key in APP_DOMAIN API_DOMAIN; do
    value="$(env_get "$key")"
    [[ "$value" != *example.com* && "$value" != *://* && "$value" != */* ]] ||
      errors+=("$key must be a bare host name of your own (got '$value')")
  done

  local app_env extractor billing mail storage reporter
  app_env="$(env_get APP_ENV)"
  app_env="${app_env:-production}"
  extractor="$(env_get DOCUMENT_EXTRACTOR)"
  extractor="${extractor:-gemini}"
  billing="$(env_get BILLING_PROVIDER)"
  billing="${billing:-stripe}"
  mail="$(env_get MAIL_PROVIDER)"
  storage="$(env_get STORAGE_PROVIDER)"
  reporter="$(env_get ERROR_REPORTER)"

  case "$extractor" in
    gemini | ai) [[ -n "$(env_get GEMINI_API_KEY)" ]] || errors+=("GEMINI_API_KEY is required with DOCUMENT_EXTRACTOR=$extractor") ;;
    claude) [[ -n "$(env_get ANTHROPIC_API_KEY)" ]] || errors+=("ANTHROPIC_API_KEY is required with DOCUMENT_EXTRACTOR=claude") ;;
    stub) [[ "$app_env" != production ]] || errors+=("DOCUMENT_EXTRACTOR=stub is refused with APP_ENV=production") ;;
    *) errors+=("DOCUMENT_EXTRACTOR must be gemini, claude or stub") ;;
  esac
  case "$billing" in
    stripe)
      for key in STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET; do
        [[ -n "$(env_get "$key")" ]] || errors+=("$key is required with BILLING_PROVIDER=stripe")
      done
      for key in STRIPE_PRICE_STARTER STRIPE_PRICE_PROFESSIONAL STRIPE_PRICE_ENTERPRISE; do
        [[ -n "$(env_get "$key")" ]] || warn "$key is empty: that plan cannot be bought"
      done
      if [[ "$app_env" != production && "$(env_get STRIPE_SECRET_KEY)" == [rs]k_live_* ]]; then
        errors+=("a live Stripe key is refused unless APP_ENV=production")
      fi
      ;;
    stub) [[ "$app_env" != production ]] || errors+=("BILLING_PROVIDER=stub is refused with APP_ENV=production") ;;
    *) errors+=("BILLING_PROVIDER must be stripe or stub") ;;
  esac
  if [[ "$mail" == resend ]]; then
    [[ -n "$(env_get RESEND_API_KEY)" ]] || errors+=("RESEND_API_KEY is required with MAIL_PROVIDER=resend")
    [[ -n "$(env_get MAIL_FROM)" ]] || errors+=("MAIL_FROM is required with MAIL_PROVIDER=resend")
  elif [[ "$app_env" == production ]]; then
    warn "MAIL_PROVIDER is not resend: invitations and resets are not mailed"
  fi
  if [[ "$storage" == s3 || (-z "$storage" && -n "$(env_get S3_BUCKET)") ]]; then
    [[ -n "$(env_get S3_BUCKET)" ]] || errors+=("S3_BUCKET is required with STORAGE_PROVIDER=s3")
  fi
  if [[ "$reporter" == bugsnag ]]; then
    [[ -n "$(env_get BUGSNAG_API_KEY)" ]] || errors+=("BUGSNAG_API_KEY is required with ERROR_REPORTER=bugsnag")
  fi

  if ((${#errors[@]})); then
    printf '  - %s\n' "${errors[@]}" >&2
    die "$ENV_FILE is incomplete (${#errors[@]} problem(s))"
  fi
}

status() {
  log "release: $(env_get RELEASE) (previous: $(cat "$STATE_DIR/previous" 2>/dev/null || echo none))"
  compose ps --format 'table {{.Service}}\t{{.Image}}\t{{.Status}}'
}

migration_count() {
  psql_owner -d nexus -tA -c \
    "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL" 2>/dev/null | tr -d '[:space:]' || true
}

image_exists() {
  docker image inspect "$1" >/dev/null 2>&1
}

# Start api then web with the given release; return 1 if either is unhealthy.
switch_to() {
  local release="$1"
  log "starting api $release"
  RELEASE="$release" compose up -d --no-deps api
  if ! wait_healthy api 240; then
    compose logs --no-color --tail 80 api >&2 || true
    return 1
  fi
  log "starting web $release"
  RELEASE="$release" compose up -d --no-deps web
  if ! wait_healthy web 120; then
    compose logs --no-color --tail 80 web >&2 || true
    return 1
  fi
  RELEASE="$release" compose up -d --no-deps caddy
  # Pick up Caddyfile changes without dropping connections
  compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 || true
}

set_app_role_password() {
  local pw
  pw="$(env_get NEXUS_APP_DB_PASSWORD)"
  # The password is restricted to [A-Za-z0-9_-] by check_env, so quoting is safe.
  # Sent on stdin so it never appears in a process list.
  printf "ALTER ROLE nexus_app WITH LOGIN PASSWORD '%s';\n" "$pw" | psql_owner -d nexus
}

public_check() {
  local api app
  api="$(env_get API_DOMAIN)"
  app="$(env_get APP_DOMAIN)"
  for _ in $(seq 1 12); do
    if curl -fsS --max-time 10 "https://$api/health" >/dev/null 2>&1 &&
      curl -fsS --max-time 10 -o /dev/null "https://$app/login" 2>/dev/null; then
      log "public check OK: https://$app and https://$api/health"
      return 0
    fi
    sleep 5
  done
  warn "https://$api/health or https://$app/login is not answering from here."
  warn "If this is the first deploy, check DNS and 'docker compose logs caddy' (certificate issuance)."
  return 0
}

deploy() {
  local mode="$1" ref="$2" skip_backup="$3" sha previous before after backup_file=""

  if [[ "$mode" == "here" ]]; then
    # NEXUS_RELEASE names the tag when the files did not come from git (a copied tree, a test run)
    sha="${NEXUS_RELEASE:-$(git -C "$REPO_DIR" rev-parse --short=12 HEAD)}"
    [[ "$sha" =~ ^[A-Za-z0-9._-]+$ ]] || die "invalid release tag '$sha'"
  else
    ref="${ref:-$(env_get DEPLOY_REF)}"
    ref="${ref:-origin/main}"
    log "fetching $ref"
    git -C "$REPO_DIR" fetch --prune --quiet origin
    sha="$(git -C "$REPO_DIR" rev-parse --short=12 "$ref^{commit}" 2>/dev/null ||
      git -C "$REPO_DIR" rev-parse --short=12 "origin/$ref^{commit}")" || die "unknown ref $ref"
    if [[ -n "$(git -C "$REPO_DIR" status --porcelain --untracked-files=no)" ]]; then
      die "the checkout in $REPO_DIR has local changes; commit or discard them first"
    fi
    git -C "$REPO_DIR" checkout --quiet --detach "$sha"
  fi

  previous="$(env_get RELEASE)"
  log "deploying $sha (running now: ${previous:-nothing})"

  log "building images"
  RELEASE="$sha" compose build --pull api web

  log "starting postgres and redis"
  compose up -d --no-deps postgres redis
  wait_healthy postgres 120 || die "postgres is not healthy"
  wait_healthy redis 60 || die "redis is not healthy"

  if ((skip_backup == 0)) && [[ -n "$previous" ]]; then
    log "backup before migrating"
    backup_file="$("$KIT_DIR/backup.sh" --label "pre-$sha" --print-path)" ||
      die "pre-deploy backup failed; nothing was changed (use --skip-backup to override)"
  fi

  before="$(migration_count)"
  log "applying migrations with $sha"
  if ! RELEASE="$sha" compose run --rm --no-deps -T api npx prisma migrate deploy; then
    die "migrations failed; the running release ${previous:-none} was left untouched. Backup: ${backup_file:-none}"
  fi
  after="$(migration_count)"
  set_app_role_password

  if ! switch_to "$sha"; then
    if [[ -n "$previous" && "$previous" != "$sha" ]] && image_exists "nexus-api:$previous"; then
      warn "release $sha is unhealthy; going back to $previous"
      if [[ "${before:-0}" != "${after:-0}" ]]; then
        warn "$((${after:-0} - ${before:-0})) migration(s) were applied by $sha. The previous image may not"
        warn "understand the new schema (DEPLOYMENT.md, 'Migrations and rollback')."
        warn "Pre-deploy backup: ${backup_file:-none}. Prefer rolling forward with a fix."
      fi
      switch_to "$previous" || die "the previous release $previous is not healthy either; see 'docker compose logs'"
      die "deployment of $sha failed; $previous is running again"
    fi
    die "deployment of $sha failed and there is no previous release to return to"
  fi

  env_set RELEASE "$sha"
  if [[ -n "$previous" && "$previous" != "$sha" ]]; then
    printf '%s\n' "$previous" >"$STATE_DIR/previous"
  fi
  printf '%s %s %s\n' "$(date -u +%FT%TZ)" "$sha" "${ref:-HEAD}" >>"$STATE_DIR/releases.log"
  log "release $sha is live"

  prune_images "$sha" "$previous"
  public_check
}

rollback() {
  local force="$1" current target added
  current="$(env_get RELEASE)"
  target="$(cat "$STATE_DIR/previous" 2>/dev/null || true)"
  [[ -n "$target" ]] || die "no previous release recorded in $STATE_DIR/previous"
  image_exists "nexus-api:$target" || die "image nexus-api:$target is gone; deploy that commit instead: ./deploy.sh $target"

  added="$(git -C "$REPO_DIR" diff --name-only --diff-filter=A "$target" "$current" -- backend/prisma/migrations 2>/dev/null |
    grep -c 'migration.sql' || true)"
  if [[ "${added:-0}" != 0 ]] && ((force == 0)); then
    die "$added migration(s) were added between $target and $current; the old image may not read the new schema. Roll forward with a fix, or use --rollback --force after checking DEPLOYMENT.md"
  fi

  log "rolling back $current -> $target"
  switch_to "$target" || die "$target is not healthy either; see 'docker compose logs'"
  env_set RELEASE "$target"
  printf '%s\n' "$current" >"$STATE_DIR/previous"
  printf '%s %s rollback\n' "$(date -u +%FT%TZ)" "$target" >>"$STATE_DIR/releases.log"
  log "release $target is live (the checkout in $REPO_DIR still holds $current's files)"
}

# Keep the images of the current, the previous and one more release
prune_images() {
  local keep_current="$1" keep_previous="$2" repo tag kept
  for repo in nexus-api nexus-web nexus-api-tools; do
    kept=0
    while read -r tag; do
      [[ -z "$tag" || "$tag" == "<none>" ]] && continue
      if [[ "$tag" == "$keep_current" || "$tag" == "$keep_previous" ]]; then continue; fi
      kept=$((kept + 1))
      ((kept <= 1)) && continue
      docker image rm "$repo:$tag" >/dev/null 2>&1 || true
    done < <(docker image ls "$repo" --format '{{.Tag}}')
  done
  docker image prune -f >/dev/null 2>&1 || true
}

main "$@"
exit $?
