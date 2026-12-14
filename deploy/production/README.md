# Production: the client's VPS (Nginx + PM2)

Hostinger KVM 2 (2 vCPU, 8 GB, Ubuntu 24.04), `2.24.121.145`. The web app serves
`https://thesweetmanstandard.com`, the API `https://api.thesweetmanstandard.com`.
Mail goes out from `no-reply@contact.thesweetmanstandard.com` (Resend).

```
Internet :80/:443 ─ Nginx ─┬─ 127.0.0.1:3000  nexus-web (Next.js standalone, PM2)
                           └─ 127.0.0.1:8000  nexus-api (NestJS + document worker, PM2)
                                                ├─ PostgreSQL 17 (localhost)
                                                └─ Redis 7 (localhost, password)
```

| Path | What |
|---|---|
| `/srv/nexus/repo` | bare clone of this repository (read-only deploy key `~deploy/.ssh/github_ro`) |
| `/srv/nexus/releases/<time>-<sha>` | one directory per release, the last 5 kept |
| `/srv/nexus/current` | symlink to the running release |
| `/srv/nexus/uploads` | uploaded documents (`STORAGE_PROVIDER=local`) |
| `/srv/nexus/backups` | daily database dump + uploads archive, 14 days (`nexus-backup.timer`, 03:30 UTC) |
| `/etc/nexus/api.env`, `/etc/nexus/web.env` | configuration and keys, `root:deploy 640`, never in git |

Firewall (ufw): 22, 80, 443 only. SSH by key only; fail2ban; unattended security upgrades.
PM2 runs as `deploy` and starts on boot (`pm2-deploy.service`).

## Deploy flow

Push to `main` → **CI** → **Deploy Production** (`.github/workflows/deploy-production.yml`)
connects as `deploy` with a key that can only run `/usr/local/bin/nexus-deploy <sha>`, which
runs `deploy.sh <sha>`: build in a new release directory → `prisma migrate deploy` → switch
the symlink → `pm2 startOrReload` → health checks (`/health`, `/login`) → roll back to the
previous release if they fail. By hand, as `deploy`:

```bash
bash /srv/nexus/current/deploy/production/deploy.sh <full sha on main>
pm2 status; pm2 logs nexus-api --lines 100
```

## TLS

After the A records for `thesweetmanstandard.com`, `www` and `api` point here:

```bash
certbot --nginx --redirect -d thesweetmanstandard.com -d www.thesweetmanstandard.com -d api.thesweetmanstandard.com
```

certbot renews on its own timer.

## Keys still to switch

`BILLING_PROVIDER=stripe` needs `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and the three
price ids in `/etc/nexus/api.env` (webhook URL `https://api.thesweetmanstandard.com/api/billing/webhook`).
After changing an env file: `pm2 reload /srv/nexus/current/deploy/production/ecosystem.config.cjs --update-env`.
