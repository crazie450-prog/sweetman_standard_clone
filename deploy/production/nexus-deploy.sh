#!/usr/bin/env bash
# Forced command for the GitHub Actions deploy key. Installed as
# /usr/local/bin/nexus-deploy; the key is limited in the deploy user's
# authorized_keys:
#   restrict,command="/usr/local/bin/nexus-deploy" ssh-ed25519 AAAA... github-actions
# Whatever the client sends, only deploy.sh with a full commit sha runs.
set -euo pipefail
SHA=${SSH_ORIGINAL_COMMAND:-}
SHA=${SHA##* }
[[ $SHA =~ ^[0-9a-f]{40}$ ]] || { echo 'nexus-deploy: expected a full commit sha' >&2; exit 1; }
if [[ -f /srv/nexus/current/deploy/production/deploy.sh ]]; then
  exec bash /srv/nexus/current/deploy/production/deploy.sh "$SHA"
fi
# First deploy: no release yet, take the script from the commit itself.
TMP=$(mktemp)
git -C /srv/nexus/repo fetch -q origin '+refs/heads/main:refs/remotes/origin/main'
git -C /srv/nexus/repo show "$SHA:deploy/production/deploy.sh" >"$TMP"
exec bash "$TMP" "$SHA"
