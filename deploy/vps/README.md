# Production on one Linux server (VPS)

Everything needed to run Nexus on a single Ubuntu 24.04 server: the API and the web app built
from this repository, PostgreSQL 17, Redis 7 and Caddy in front with automatic HTTPS, under
Docker Compose. The document worker runs inside the API process, so there is no separate worker.
[`DEPLOYMENT.md`](../../DEPLOYMENT.md) explains the images and the order of operations;
[`ENVIRONMENT.md`](../../ENVIRONMENT.md) every variable; [`PROVIDERS.md`](../../PROVIDERS.md) the
outside services. This page is the runbook: from "we have root access" to "live", and the
day-to-day after that.

```
Internet ─▶ :80/:443 Caddy ─┬─▶ web:3000   (APP_DOMAIN)
                            └─▶ api:8000   (API_DOMAIN) ─┬─▶ postgres:5432  ┐ network with
                                                         └─▶ redis:6379     ┘ no route out
```

| File | What it is |
|---|---|
| `docker-compose.yml` | The stack: `postgres`, `redis`, `api`, `web`, `caddy`, and `tools` (one-off, profile `tools`). Healthchecks, `restart: unless-stopped`, volumes `pgdata`, `redisdata`, `uploads`, `caddy_data`. Only Caddy publishes ports. |
| `caddy/Caddyfile` | HTTPS for both domains (Let's Encrypt, renewed by Caddy), compression, JSON access log. Requests are held for up to 30 s while a container is replaced instead of failing. |
| `.env.production.example` | Every variable, with the required ones marked. Copied to `.env` on the server (git-ignored, mode 600). |
| `bootstrap.sh` | Server preparation, run once as root (idempotent). |
| `deploy.sh` | Build → back up → migrate → switch → health check → roll back on failure. Also `--rollback`, `--status`, `--check-env`. |
| `backup.sh`, `restore.sh` | Daily `pg_dump` + uploads archive, 14-day retention, optional offsite copy; restore and restore check. |
| `healthcheck.sh` | One-screen health report; non-zero exit when something needs attention. |
| `systemd/` | The daily backup timer (installed by `bootstrap.sh`). |
| [`../../.github/workflows/deploy-vps.yml`](../../.github/workflows/deploy-vps.yml) | Optional deploy on push to `main`; off until enabled. |

## What we need from the client

1. **A server**: Ubuntu 24.04 LTS, x86_64, public IPv4, root SSH by key (send them our public key).
   - Recommended: **4 vCPU, 8 GB RAM, 80 GB SSD** (Hetzner CPX31/CCX23, DigitalOcean 8 GB, or similar).
     The images are built on the server; Next.js and Nest builds want 3–4 GB while they run.
   - Minimum: 2 vCPU, 4 GB RAM, 40 GB SSD. Works (bootstrap adds 4 GB swap), deploys are slower.
   - Provider snapshots/backups enabled if offered (a second line of defence beside `backup.sh`).
2. **A domain and DNS access** (or someone who will add records on request): two host names,
   e.g. `app.<domain>` and `api.<domain>` on the same parent domain (the session cookie is
   *SameSite=Lax*, which needs the two to be the same site).
3. **Keys, through a secure channel** (never e-mail or chat):
   - Gemini API key (or Anthropic key) for document reading — **required** in production.
   - Stripe **live** secret key and the three price ids (Starter $29, Professional $79,
     Enterprise $199); we register the webhook and give them nothing back to store.
   - Resend API key, with the sending domain verified (we send the DNS records, below).
   - Optional: BugSnag project key(s); an S3 bucket + access keys for documents and/or offsite backups.
4. **Who receives** Let's Encrypt notices (`ACME_EMAIL`) and uptime alerts.
5. **The first platform administrator's e-mail address.**

## From root access to live

Budget: 45–60 minutes, most of it waiting for builds and DNS. Commands run **on the server**
unless marked *(laptop)*.

### 1. DNS (do this first: propagation runs while you work)

| Type | Name | Value | Why |
|---|---|---|---|
| A | `app` | server IPv4 | web app |
| A | `api` | server IPv4 | API |
| AAAA | `app`, `api` | server IPv6 | only if the server has IPv6 **and** port 443 is open on it |

Mail (Resend → *Domains → Add domain*, then copy the exact values it shows; typical shape):

| Type | Name | Value |
|---|---|---|
| TXT | `resend._domainkey` | `p=MIGfMA0…` (DKIM key from Resend) |
| MX | `send` | `feedback-smtp.<region>.amazonses.com`, priority 10 |
| TXT | `send` | `v=spf1 include:amazonses.com ~all` |
| TXT | `_dmarc` | `v=DMARC1; p=none; rua=mailto:dmarc@<domain>` (tighten to `quarantine` after a few clean weeks) |

If the domain already has a DMARC record, keep theirs. Check: `dig +short A app.<domain>` answers the
server's address; Resend shows the domain *Verified*.

### 2. Prepare the server

*(laptop)* copy the bootstrap script up and run it:

```bash
scp deploy/vps/bootstrap.sh root@<server>:/root/
ssh root@<server> 'bash /root/bootstrap.sh'
```

It updates the system, installs Docker, creates the `deploy` user (with root's SSH keys), turns
password SSH off, enables ufw (22, 80, 443) and fail2ban, sets up unattended security upgrades,
adds swap below 8 GB RAM, and prints a **deploy key**. Add that key in GitHub: repository
*Settings → Deploy keys → Add deploy key*, read-only.

### 3. Get the code and configure

```bash
ssh deploy@<server>
git clone git@github.com:Arctic-Web-Agency/Nexus-Restaurant-Management.git /opt/nexus/app
cd /opt/nexus/app/deploy/vps
cp .env.production.example .env && chmod 600 .env
for k in POSTGRES_PASSWORD NEXUS_APP_DB_PASSWORD REDIS_PASSWORD JWT_ACCESS_SECRET JWT_REFRESH_SECRET; do
  sed -i "s|^$k=.*|$k=$(openssl rand -hex 32)|" .env
done
nano .env          # domains, ACME_EMAIL, provider keys
./deploy.sh --check-env
```

Then, as root, run the bootstrap again so it installs the backup timer now that the code is there:
`ssh root@<server> 'bash /opt/nexus/app/deploy/vps/bootstrap.sh'`.

Keep a copy of the finished `.env` in the agency/client password manager: without
`POSTGRES_PASSWORD` and the JWT secrets a backup is much harder to bring back.

The Stripe webhook secret does not exist yet; for the first deploy either register the webhook
first (step 5 only needs the URL) or start with `BILLING_PROVIDER=stripe` and a placeholder,
then put the real `whsec_…` in and run `./deploy.sh` again.

### 4. First deploy

```bash
./deploy.sh            # deploys origin/main; or ./deploy.sh <branch|tag|sha>
```

It builds both images (5–10 minutes the first time), starts PostgreSQL and Redis, applies every
migration with `prisma migrate deploy`, gives the `nexus_app` role the password from `.env` (the
migration creates it with a development password), starts the API, waits for `/health`, starts
the web app, waits for it, and starts Caddy, which fetches the certificates. It ends with a
public check of `https://<API_DOMAIN>/health` and `https://<APP_DOMAIN>/login`.

If the certificates are not there yet: `docker compose logs caddy` (DNS not pointing here, or
port 80 closed at the provider's firewall, are the usual causes).

### 5. Stripe

Live mode in the client's dashboard (details in [`PROVIDERS.md`](../../PROVIDERS.md#subscription-billing--stripe)):

- *Developers → Webhooks → Add endpoint*: `https://<API_DOMAIN>/api/billing/webhook`, events
  `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`,
  `invoice.paid`, `invoice.payment_failed`; API version as pinned by the `stripe` package.
  Copy the signing secret into `STRIPE_WEBHOOK_SECRET`.
- Customer portal on (payment method, invoices, cancellation; plan switching and quantity off);
  Checkout *Limit customers to one subscription* on; receipts and failed-payment e-mails on.
- `./deploy.sh` again so the API reads the secret (builds are cached; about a minute).

### 6. First platform administrator

```bash
API=https://<API_DOMAIN>
curl -s -X POST $API/api/auth/register -H 'Content-Type: application/json' \
  -d '{"organizationName":"<organization>","fullName":"<name>","email":"<email>","password":"<password>"}'
docker compose exec -T postgres psql -U nexus -d nexus \
  -c "UPDATE \"User\" SET \"isPlatformAdmin\" = true WHERE email = '<email>';"   # UPDATE 1
```

(`docker compose` here and below runs from `/opt/nexus/app/deploy/vps`.) Type the password in
the browser's *Sign up* page instead of curl if you prefer to keep it out of shell history.

### 7. Smoke checklist

```bash
./healthcheck.sh                                            # everything "ok"
docker compose --profile tools run --rm tools npm run check:providers
docker compose --profile tools run --rm tools npm run check:providers -- --mail-to=<your address> --notify
```

`check:providers` (see [`PROVIDERS.md`](../../PROVIDERS.md#the-check)) sends one request to each
real provider: one invoice read by the model, one Stripe price read (it must say *live mode*),
one e-mail, one storage object, one BugSnag event. It runs in the API's build stage, which has
`ts-node`; the first run builds that image (a few minutes).

```bash
API=https://<API_DOMAIN>
curl -s $API/health                                         # {"status":"ok","database":"up"}
for p in units menus vendor-products purchasing/drafts billing/subscription admin/queue/state; do
  printf '%-28s %s\n' "$p" "$(curl -s -o /dev/null -w '%{http_code}' $API/api/$p)"
done                                                        # all 401
```

In the browser:

- [ ] `https://<APP_DOMAIN>` loads with a valid certificate; sign in as the administrator.
- [ ] *Platform Admin → Services*: environment *production*; document reading Gemini/Claude,
      billing Stripe, mail Resend, storage as chosen, error monitoring as chosen. No stand-in.
- [ ] Upload a PDF invoice on *Documents*; it reaches *Requires review* with its own lines
      (proves Redis, the worker, storage and the model).
- [ ] Invite a teammate; the e-mail arrives from `MAIL_FROM`.
- [ ] *Subscription → Upgrade* opens Stripe Checkout in live mode (cancel it, or buy and refund).
- [ ] `/admin/queue` opens for the administrator, 404 for another account.
- [ ] `ssh root@<server>` with a password is refused; `sudo ufw status` shows 22/80/443 only.
- [ ] `systemctl list-timers nexus-backup.timer` shows the next run; run one now:
      `sudo systemctl start nexus-backup.service && journalctl -u nexus-backup -n 20`.

## Day to day

### Deploying

```bash
cd /opt/nexus/app/deploy/vps
./deploy.sh                    # DEPLOY_REF from .env, default origin/main
./deploy.sh v1.4.0             # a tag, branch or commit
./deploy.sh --status           # running release, previous release, container health
```

Each deploy backs the database up first (`/var/backups/nexus/db/nexus-<time>-pre-<sha>.dump`),
then migrates with the **new** image while the old containers still serve. A failed migration
stops there with the old release untouched. Then the API is replaced (a few seconds during which
Caddy holds requests), then the web app. If either does not become healthy, the previous release's
images are started again automatically and the script exits non-zero, saying whether migrations
had been applied.

Images are tagged with the commit (`nexus-api:<sha>`, `nexus-web:<sha>`); the current, previous
and one older release are kept.

### Rolling back

```bash
./deploy.sh --rollback          # previous release's images
```

Refused when migrations were added between the two releases, because the older image may not read
the newer schema ([`DEPLOYMENT.md`](../../DEPLOYMENT.md#migrations-and-rollback)). Then either roll
forward with a fix (preferred), or, after checking the migrations are additive, `--rollback --force`.
Going back to the data before a bad migration means restoring the pre-deploy backup (below):
everything written since is lost.

### Backups

- **Daily** at 02:30 UTC (`nexus-backup.timer`): `pg_dump` (custom format) to
  `/var/backups/nexus/db/`, the uploads volume to `/var/backups/nexus/uploads/` when files are
  stored locally, then **a restore check**: the dump is restored into a scratch database, rows are
  counted, and the scratch database dropped. Kept 14 days (`BACKUP_RETENTION_DAYS`).
- **Offsite** (recommended): set `BACKUP_S3_URI=s3://<bucket>/nexus` and `BACKUP_AWS_*` keys (any
  S3-compatible store: AWS, Backblaze B2, Cloudflare R2 with `BACKUP_S3_ENDPOINT`). Use a key that
  can only write to that bucket and set a lifecycle rule (e.g. delete after 30 days) on the bucket.
- **Alert on a missed backup**: set `BACKUP_PING_URL` to a healthchecks.io (or Better Stack
  heartbeat) URL with a 1-day period; it is pinged after each successful backup.
- By hand: `./backup.sh`, `./backup.sh --verify`; logs in `journalctl -u nexus-backup`.

### Restoring

```bash
./restore.sh --check --latest                   # prove the newest dump restores (touches nothing)
./restore.sh --latest                           # replace production DB + uploads with the newest backup
./restore.sh /var/backups/nexus/db/nexus-20270101T023000Z.dump \
  --uploads /var/backups/nexus/uploads/uploads-20270101T023000Z.tar.gz
```

A full restore asks you to type `restore`, takes a safety backup of the current state first,
stops `api` and `web`, recreates the database, restores, and starts them again. A dump from
offsite storage: copy it to the server and pass its path. On a **new server**: bootstrap, clone,
put the saved `.env` in place, `./deploy.sh`, then `./restore.sh <dump> --uploads <tar>`.

### Logs

```bash
docker compose logs -f --tail 100 api           # one JSON object per line (request id, organizationId…)
docker compose logs -f web caddy
docker compose logs api | grep '"level":50'      # errors only
journalctl -u nexus-backup                       # backups
```

Container logs rotate at 5 × 20 MB per container.

### Health and monitoring

- `GET https://<API_DOMAIN>/health`: 200 `{"status":"ok","database":"up"}`, 503 when the database is
  unreachable. Docker polls it every 15 s inside the container; the web app's healthcheck loads `/login`.
- **Redis is not in `/health`.** A stopped Redis shows as documents that never leave *Processing*;
  `./healthcheck.sh` checks the container, the real check is an upload.
- Suggested external monitoring (free tiers are enough): **UptimeRobot** or **Better Stack** polling
  `https://<API_DOMAIN>/health` and `https://<APP_DOMAIN>/login` every minute, alerting the client's
  and the agency's on-call address; plus the backup heartbeat above; plus BugSnag for errors.
- `./healthcheck.sh --quiet` from cron prints only problems (disk above 85 %, a container not
  healthy, a backup older than 26 h), for a simple e-mail alert via cron's `MAILTO` if a mail
  relay is configured.

### Rotating secrets

- `NEXUS_APP_DB_PASSWORD`, `REDIS_PASSWORD`, JWT secrets, provider keys: change in `.env`, then
  `./deploy.sh` (or `docker compose up -d` for Redis/API without a rebuild). New JWT secrets sign
  everyone out.
- `POSTGRES_PASSWORD`: first `docker compose exec -T postgres psql -U nexus -d nexus -c "ALTER ROLE nexus PASSWORD '<new>';"`,
  then change `.env`, then `docker compose up -d api`.

### Server maintenance

- Security updates install themselves nightly; when one needs a reboot the server reboots at
  04:00 UTC and every container comes back (`restart: unless-stopped`, Docker enabled at boot).
  `needrestart` restarts other services without asking and leaves Docker alone.
- Docker itself is not upgraded unattended: `sudo apt-get update && sudo apt-get install --only-upgrade docker-ce docker-ce-cli containerd.io docker-compose-plugin`
  in a quiet hour (`live-restore` keeps the containers running through it).
- Disk: `docker system df`; `docker builder prune -af` frees build cache.

## Deploy on push (optional)

[`.github/workflows/deploy-vps.yml`](../../.github/workflows/deploy-vps.yml) runs `deploy.sh` over
SSH after CI has passed on a push to `main`, or by hand (*Actions → Deploy to VPS → Run workflow*).
Every run is skipped until it is switched on:

1. On the server, as `deploy`: `ssh-keygen -t ed25519 -N '' -f ~/gh-actions -C gh-actions`,
   `cat ~/gh-actions.pub >> ~/.ssh/authorized_keys`, then print `~/gh-actions` once, store it as
   below, and delete both files.
2. GitHub → *Settings → Secrets and variables → Actions* → secrets `VPS_HOST`, `VPS_USER`
   (`deploy`), `VPS_SSH_KEY` (that private key), `VPS_KNOWN_HOSTS` (output of
   `ssh-keyscan -t ed25519 <server>`); optional variable `VPS_SSH_PORT`.
3. Variable `VPS_DEPLOY_ENABLED` = `true`. Optionally add required reviewers to the
   `production` environment so each deployment waits for an approval.

Set it back to anything else to stop automatic deployments.

## Troubleshooting

| Symptom | Look at |
|---|---|
| `deploy.sh` stops at *env is incomplete* | It lists each missing variable. |
| API unhealthy after a deploy | `docker compose logs api`: an *Invalid environment* block names the variable. |
| Browser shows CORS errors at sign-in | `APP_DOMAIN` in `.env` must be exactly the address in the browser; the web image bakes `https://<API_DOMAIN>` in at build, so a changed domain needs `./deploy.sh`. |
| Certificate errors | `docker compose logs caddy`; A records, ports 80/443 open at the provider. Let's Encrypt rate-limits repeated failures for an hour. |
| Documents stuck in *Processing* | `docker compose ps redis`, then `docker compose logs api | grep -i queue`. |
| Disk full | `docker builder prune -af`, `docker image prune -a` (keeps running images), old dumps in `/var/backups/nexus`. |
