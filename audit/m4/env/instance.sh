#!/usr/bin/env bash
# One isolated copy of the Nexus API for a reviewer: its own database, queue, uploads folder and port.
#   instance.sh up <key> <api_port>     create database nexus_<key>, migrate, seed, start the API on <api_port>
#   instance.sh down <key>              stop that API (the database is kept for inspection)
#   instance.sh env <key>               print the env file path (source it to run prisma, jest or scripts against it)
# Needs the local PostgreSQL (127.0.0.1:5432, roles nexus / nexus_app) and Redis (6379) started for the audit.
# Extractor, billing and mail run on the project's own stand-ins (stub / stub / none): no outside service is called.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
RUN="${NEXUS_AUDIT_RUN:-/tmp/nexus-audit-run}"
cmd="${1:?up|down|env}"; key="${2:?key}"; dir="$RUN/$key"; db="nexus_${key}"
case "$cmd" in
  env) echo "$dir/api.env" ;;
  down) [ -f "$dir/api.pid" ] && kill "$(cat "$dir/api.pid")" 2>/dev/null || true; echo "stopped $key" ;;
  up)
    port="${3:?api port}"
    mkdir -p "$dir/storage"
    [ -f "$dir/api.pid" ] && kill "$(cat "$dir/api.pid")" 2>/dev/null || true
    psql -h 127.0.0.1 -U postgres -q -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE);" -c "CREATE DATABASE \"$db\" OWNER nexus;"
    cat > "$dir/api.env" <<ENV
NODE_ENV=development
APP_ENV=development
PORT=$port
DATABASE_URL=postgresql://nexus_app:nexus_app_dev@127.0.0.1:5432/$db
DATABASE_SYSTEM_URL=postgresql://nexus:nexus_dev@127.0.0.1:5432/$db
DATABASE_POOL_MAX=10
REDIS_URL=redis://127.0.0.1:6379/$(( port - 8000 ))
JWT_ACCESS_SECRET=audit-access-secret-$key-0123456789abcdef
JWT_REFRESH_SECRET=audit-refresh-secret-$key-fedcba9876543210
JWT_ACCESS_TTL=15m
JWT_REFRESH_TTL=7d
FRONTEND_ORIGIN=${NEXUS_AUDIT_WEB_ORIGIN:-http://localhost:3000}
TRUST_PROXY=1
STORAGE_PROVIDER=local
STORAGE_LOCAL_DIR=$dir/storage
DOCUMENT_EXTRACTOR=stub
MAIL_PROVIDER=none
BILLING_PROVIDER=stub
BILLING_WEBHOOK_SECRET=audit-webhook-secret-$key
BILLING_PER_LOCATION=false
BILLING_GRACE_DAYS=7
ERROR_REPORTER=none
ENV
    cd "$ROOT/backend"
    set -a; . "$dir/api.env"; set +a
    npx prisma migrate deploy > "$dir/migrate.log" 2>&1 || { tail -20 "$dir/migrate.log"; exit 1; }
    npx prisma db seed > "$dir/seed.log" 2>&1 || { tail -20 "$dir/seed.log"; exit 1; }
    nohup node dist/main > "$dir/api.log" 2>&1 &
    echo $! > "$dir/api.pid"
    for i in $(seq 1 40); do curl -sf "http://127.0.0.1:$port/health" >/dev/null && break; sleep 1; done
    curl -s "http://127.0.0.1:$port/health"; echo
    echo "API $key: http://127.0.0.1:$port   database $db   env $dir/api.env   log $dir/api.log"
    ;;
esac
