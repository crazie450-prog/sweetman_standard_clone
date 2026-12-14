#!/usr/bin/env bash
# Daily dump of the production database and an archive of uploaded documents,
# kept for 14 days under /srv/nexus/backups. Run by nexus-backup.timer as root.
set -euo pipefail
DIR=/srv/nexus/backups
KEEP_DAYS=14
umask 077
mkdir -p "$DIR"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
FILE="$DIR/nexus_db_$STAMP.dump"
runuser -u postgres -- pg_dump -Fc nexus >"$FILE.partial"
pg_restore --list "$FILE.partial" >/dev/null
mv "$FILE.partial" "$FILE"
tar -czf "$DIR/nexus_uploads_$STAMP.tar.gz" -C /srv/nexus uploads
find "$DIR" -name 'nexus_*' -mtime +$KEEP_DAYS -delete
echo "backup ok: $FILE ($(stat -c %s "$FILE") bytes)"
