#!/usr/bin/env bash
# Production deploy on the client's VPS (Nginx + PM2), run as the deploy user by
# the "Deploy Production" workflow or by hand:
#
#   bash /srv/nexus/current/deploy/production/deploy.sh <full commit sha on main>
#
# Each release is built in its own directory under /srv/nexus/releases while the
# running one keeps serving. Migrations run next; only then does
# /srv/nexus/current switch and PM2 reload. A failure before the switch leaves
# the previous release serving; a release that does not come up healthy is
# rolled back to the previous one (migrations stay applied).
set -euo pipefail

ROOT=/srv/nexus
REPO_DIR=$ROOT/repo
RELEASES_DIR=$ROOT/releases
CURRENT_LINK=$ROOT/current
KEEP_RELEASES=5
API_ENV_FILE=/etc/nexus/api.env
WEB_ENV_FILE=/etc/nexus/web.env
ECOSYSTEM_FILE=deploy/production/ecosystem.config.cjs
DEPLOY_SCRIPT=deploy/production/deploy.sh
LOCK_FILE=$ROOT/deploy.lock
HEALTH_URLS=(http://127.0.0.1:8000/health http://127.0.0.1:3000/login)

log() { printf '[deploy] %s\n' "$*"; }
fail() { log "$*"; exit 1; }

# Runs a command with an env file parsed by Node's --env-file, the same parser
# PM2's node_args use, so a value reads the same in both places.
run_with_env() {
  local env_file=$1
  shift
  node --env-file="$env_file" -e '
    const { error, status } = require("node:child_process").spawnSync(
      process.argv[1], process.argv.slice(2), { stdio: "inherit" });
    if (error) throw error;
    process.exit(status ?? 1);
  ' "$@"
}

wait_until_healthy() {
  local url attempt
  for url in "${HEALTH_URLS[@]}"; do
    for attempt in $(seq 1 30); do
      if curl --connect-timeout 3 --max-time 5 -fsS -o /dev/null "$url"; then
        log "$url healthy after $attempt attempt(s)"
        continue 2
      fi
      sleep 2
    done
    log "$url not healthy"
    return 1
  done
}

reload_release() {
  ln -sfn "$1" "$CURRENT_LINK.next" || return 1
  mv -T "$CURRENT_LINK.next" "$CURRENT_LINK" || return 1
  pm2 startOrReload "$CURRENT_LINK/$ECOSYSTEM_FILE" --update-env 9>&- || return 1
}

[[ $# -eq 1 && $1 =~ ^[0-9a-f]{40}$ ]] || fail 'Usage: deploy.sh <full 40-character commit sha>'
SHA=$1

IS_RERUN=${NEXUS_DEPLOY_RERUN:-}
unset NEXUS_DEPLOY_RERUN
if [[ -n $IS_RERUN ]]; then
  rm -f -- "${BASH_SOURCE[0]}"
else
  exec 9>"$LOCK_FILE"
  log 'Waiting for any other deploy to finish'
  flock 9
fi

log 'Fetching origin/main'
git -C "$REPO_DIR" fetch --prune origin '+refs/heads/main:refs/remotes/origin/main'
git -C "$REPO_DIR" merge-base --is-ancestor "$SHA" refs/remotes/origin/main || fail "$SHA is not on origin/main"

# Run the deployed commit's own copy of this script.
if [[ -z $IS_RERUN ]]; then
  RERUN_SCRIPT=$(mktemp)
  git -C "$REPO_DIR" show "$SHA:$DEPLOY_SCRIPT" >"$RERUN_SCRIPT"
  NEXUS_DEPLOY_RERUN=1 exec bash "$RERUN_SCRIPT" "$SHA"
fi

PREVIOUS_RELEASE=''
if [[ -L $CURRENT_LINK ]]; then
  PREVIOUS_RELEASE=$(readlink -e "$CURRENT_LINK" || true)
  [[ -n $PREVIOUS_RELEASE && -f $PREVIOUS_RELEASE/.release-ready ]] || PREVIOUS_RELEASE=''
fi
if [[ -n $PREVIOUS_RELEASE && -f $PREVIOUS_RELEASE/.release-sha ]]; then
  PREVIOUS_SHA=$(<"$PREVIOUS_RELEASE/.release-sha")
  [[ $PREVIOUS_SHA == "$SHA" ]] && { log "$SHA is already deployed"; exit 0; }
  if git -C "$REPO_DIR" merge-base --is-ancestor "$SHA" "$PREVIOUS_SHA"; then
    log "$SHA is older than the deployed $PREVIOUS_SHA; skipping"
    exit 0
  fi
fi

RELEASE_DIR=$(mktemp -d "$RELEASES_DIR/$(date -u +%Y%m%d%H%M%S)-${SHA:0:12}-XXXXXX")
chmod 755 "$RELEASE_DIR"
log "Unpacking $SHA into $RELEASE_DIR"
git -C "$REPO_DIR" archive "$SHA" | tar -x -C "$RELEASE_DIR"
printf '%s\n' "$SHA" >"$RELEASE_DIR/.release-sha"

log 'API: install and build'
cd "$RELEASE_DIR/backend"
npm ci --no-audit --no-fund
run_with_env "$API_ENV_FILE" npx prisma generate
npm run build

log 'Web: install and build'
cd "$RELEASE_DIR/frontend"
npm ci --no-audit --no-fund
run_with_env "$WEB_ENV_FILE" npm run build
# The standalone server ships neither the static assets nor public/.
cp -r .next/static .next/standalone/.next/static
[[ -d public ]] && cp -r public .next/standalone/public

# Before the switch: a failed migration leaves the previous release serving.
log 'Applying database migrations'
cd "$RELEASE_DIR/backend"
run_with_env "$API_ENV_FILE" npx prisma migrate deploy

log 'Switching to the new release and reloading PM2'
cd "$ROOT"
if ! reload_release "$RELEASE_DIR" || ! wait_until_healthy || ! pm2 save 9>&- ||
   ! touch "$RELEASE_DIR/.release-ready"; then
  log "Release $SHA failed activation"
  if [[ -n $PREVIOUS_RELEASE && -d $PREVIOUS_RELEASE ]]; then
    log "Rolling back to $PREVIOUS_RELEASE"
    reload_release "$PREVIOUS_RELEASE" && wait_until_healthy && pm2 save 9>&- ||
      fail "CRITICAL: rollback to $PREVIOUS_RELEASE failed"
    log 'Rollback completed'
  fi
  fail "Release $SHA failed deployment"
fi

log 'Removing old releases'
CURRENT_RELEASE=$(readlink -f "$CURRENT_LINK")
find "$RELEASES_DIR" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort -r |
  tail -n +"$((KEEP_RELEASES + 1))" | while read -r name; do
    [[ $RELEASES_DIR/$name == "$CURRENT_RELEASE" ]] || rm -rf "${RELEASES_DIR:?}/$name"
  done

log "Deployed $SHA"
