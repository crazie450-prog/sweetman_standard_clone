#!/usr/bin/env bash
# Nexus — prepare a fresh Ubuntu 24.04 server. Run as root; safe to run again.
#
#   bash bootstrap.sh [--user deploy] [--ssh-port 22] [--swap-gb 4] [--app-dir /opt/nexus/app]
#
# Does:
#   - system update; base packages
#   - Docker Engine + compose plugin from Docker's repository; log rotation;
#     live-restore so a daemon restart does not stop the containers
#   - a non-root deploy user in the docker group, with root's SSH keys and its own
#     key for pulling the repository (printed at the end: add it as a GitHub deploy key)
#   - SSH: keys only, root by key only (only when root already has a key, to avoid lock-out)
#   - ufw: deny incoming except SSH, 80/tcp, 443/tcp, 443/udp
#   - fail2ban for SSH
#   - unattended security upgrades, with an automatic reboot at 04:00 UTC when one
#     is required; Docker and the containers (restart: unless-stopped) come back
#     on boot; needrestart restarts services itself and leaves Docker alone
#   - swap when the machine has less than 8 GB RAM and none configured
#   - /opt/nexus and /var/backups/nexus owned by the deploy user
#   - the daily backup timer, once the repository is cloned to --app-dir

set -Eeuo pipefail

DEPLOY_USER="deploy"
SSH_PORT="22"
SWAP_GB="4"
APP_DIR="/opt/nexus/app"

while (($#)); do
  case "$1" in
    --user)
      DEPLOY_USER="$2"
      shift
      ;;
    --ssh-port)
      SSH_PORT="$2"
      shift
      ;;
    --swap-gb)
      SWAP_GB="$2"
      shift
      ;;
    --app-dir)
      APP_DIR="$2"
      shift
      ;;
    -h | --help)
      sed -n '2,22p' "$0"
      exit 0
      ;;
    *)
      echo "unknown option $1" >&2
      exit 1
      ;;
  esac
  shift
done

log() { printf '\n==> %s\n' "$*"; }

[[ $EUID -eq 0 ]] || {
  echo "run as root" >&2
  exit 1
}
# shellcheck disable=SC1091
. /etc/os-release
if [[ "${ID:-}" != ubuntu ]]; then
  echo "This script targets Ubuntu (24.04); found ${PRETTY_NAME:-unknown}." >&2
  exit 1
fi
[[ "${VERSION_ID:-}" == 24.04 ]] || echo "Note: written for Ubuntu 24.04, running on ${VERSION_ID:-?}" >&2

export DEBIAN_FRONTEND=noninteractive
export NEEDRESTART_MODE=a
APT_OPTS=(-y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold)

# ---------------------------------------------------------------------------
log "Updating the system"
apt-get update -q
apt-get "${APT_OPTS[@]}" full-upgrade
apt-get "${APT_OPTS[@]}" install ca-certificates curl gnupg git jq ufw fail2ban python3-systemd \
  unattended-upgrades apt-listchanges needrestart util-linux

# ---------------------------------------------------------------------------
log "Docker"
if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${UBUNTU_CODENAME:-$VERSION_CODENAME} stable" \
    >/etc/apt/sources.list.d/docker.list
  apt-get update -q
  apt-get "${APT_OPTS[@]}" install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
mkdir -p /etc/docker
DAEMON_JSON='{
  "log-driver": "json-file",
  "log-opts": { "max-size": "20m", "max-file": "5" },
  "live-restore": true
}'
if [[ "$(cat /etc/docker/daemon.json 2>/dev/null || true)" != "$DAEMON_JSON" ]]; then
  printf '%s\n' "$DAEMON_JSON" >/etc/docker/daemon.json
  systemctl restart docker
fi
systemctl enable --now docker containerd >/dev/null

# ---------------------------------------------------------------------------
log "Deploy user '$DEPLOY_USER'"
if ! id -u "$DEPLOY_USER" >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash "$DEPLOY_USER"
fi
usermod -aG docker "$DEPLOY_USER"
DEPLOY_HOME="$(getent passwd "$DEPLOY_USER" | cut -d: -f6)"
install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$DEPLOY_HOME/.ssh"
if [[ -s /root/.ssh/authorized_keys && ! -s "$DEPLOY_HOME/.ssh/authorized_keys" ]]; then
  install -m 600 -o "$DEPLOY_USER" -g "$DEPLOY_USER" /root/.ssh/authorized_keys "$DEPLOY_HOME/.ssh/authorized_keys"
fi
if [[ ! -f "$DEPLOY_HOME/.ssh/id_ed25519" ]]; then
  sudo -u "$DEPLOY_USER" ssh-keygen -q -t ed25519 -N "" -C "nexus-deploy@$(hostname)" -f "$DEPLOY_HOME/.ssh/id_ed25519"
fi
if ! grep -q '^github.com ' "$DEPLOY_HOME/.ssh/known_hosts" 2>/dev/null; then
  ssh-keyscan -t ed25519 github.com 2>/dev/null >>"$DEPLOY_HOME/.ssh/known_hosts"
  chown "$DEPLOY_USER:$DEPLOY_USER" "$DEPLOY_HOME/.ssh/known_hosts"
  chmod 644 "$DEPLOY_HOME/.ssh/known_hosts"
fi
install -d -m 755 -o "$DEPLOY_USER" -g "$DEPLOY_USER" /opt/nexus
install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" /var/backups/nexus

# ---------------------------------------------------------------------------
log "SSH"
if [[ -s /root/.ssh/authorized_keys ]]; then
  # 10- sorts before cloud-init's 50-cloud-init.conf; sshd keeps the first value it reads
  cat >/etc/ssh/sshd_config.d/10-nexus.conf <<EOF
Port $SSH_PORT
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
MaxAuthTries 4
EOF
  sshd -t
  if [[ "$SSH_PORT" != 22 ]]; then
    # 24.04 starts sshd from ssh.socket, whose port is generated from sshd_config
    systemctl daemon-reload
    systemctl restart ssh.socket 2>/dev/null || true
  fi
  systemctl reload ssh || systemctl reload sshd || true
else
  echo "root has no authorized_keys: password login left as it is. Add a key and run this again." >&2
fi

# ---------------------------------------------------------------------------
log "Firewall"
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow "$SSH_PORT/tcp" comment ssh >/dev/null
ufw allow 80/tcp comment http >/dev/null
ufw allow 443/tcp comment https >/dev/null
ufw allow 443/udp comment http3 >/dev/null
ufw --force enable >/dev/null
ufw status verbose | sed -n '1,20p'
# Docker publishes ports through its own iptables chain, past ufw. Only Caddy
# publishes any (80/443), so nothing else is reachable; keep it that way.

# ---------------------------------------------------------------------------
log "fail2ban"
cat >/etc/fail2ban/jail.d/nexus.local <<EOF
[sshd]
enabled  = true
port     = $SSH_PORT
backend  = systemd
maxretry = 5
findtime = 10m
bantime  = 1h
EOF
systemctl enable fail2ban >/dev/null
systemctl restart fail2ban

# ---------------------------------------------------------------------------
log "Unattended security upgrades"
cat >/etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
EOF
cat >/etc/apt/apt.conf.d/52nexus-unattended-upgrades <<'EOF'
// Security updates only (the Ubuntu default origins). Docker's own packages are
// not in them, so the daemon is upgraded by hand, never unattended.
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
// A kernel or libc update takes effect at 04:00 UTC; Docker starts on boot and
// every container has restart: unless-stopped, so the application comes back.
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:00";
EOF
mkdir -p /etc/needrestart/conf.d
cat >/etc/needrestart/conf.d/50-nexus.conf <<'EOF'
# Restart affected services automatically (no prompt that would leave them stale),
# but never Docker or containerd: live-restore covers them and a reboot picks them up.
$nrconf{restart} = 'a';
$nrconf{override_rc}{qr(^docker)} = 0;
$nrconf{override_rc}{qr(^containerd)} = 0;
EOF
systemctl enable --now unattended-upgrades >/dev/null

# ---------------------------------------------------------------------------
log "Swap"
MEM_GB=$(awk '/MemTotal/ {printf "%d", $2/1024/1024 + 0.5}' /proc/meminfo)
if [[ -z "$(swapon --show --noheadings)" && $MEM_GB -lt 8 ]]; then
  if [[ ! -f /swapfile ]]; then
    fallocate -l "${SWAP_GB}G" /swapfile
    chmod 600 /swapfile
    mkswap /swapfile >/dev/null
  fi
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >>/etc/fstab
  echo "swap: ${SWAP_GB} GB at /swapfile (RAM ${MEM_GB} GB)"
else
  echo "swap: unchanged (RAM ${MEM_GB} GB; $(swapon --show --noheadings | wc -l) swap device(s))"
fi
echo 'vm.swappiness=10' >/etc/sysctl.d/99-nexus.conf
sysctl -q --system

# ---------------------------------------------------------------------------
log "Backup timer"
if [[ -x "$APP_DIR/deploy/vps/backup.sh" ]]; then
  for unit in nexus-backup.service nexus-backup.timer; do
    sed -e "s|@DEPLOY_USER@|$DEPLOY_USER|g" -e "s|@APP_DIR@|$APP_DIR|g" \
      "$APP_DIR/deploy/vps/systemd/$unit" >"/etc/systemd/system/$unit"
  done
  systemctl daemon-reload
  systemctl enable --now nexus-backup.timer >/dev/null
  systemctl list-timers nexus-backup.timer --no-pager | sed -n '1,3p'
else
  echo "repository not at $APP_DIR yet: run this script again after cloning to install the backup timer"
fi

# ---------------------------------------------------------------------------
log "Done"
cat <<EOF
Docker:      $(docker --version)
Compose:     $(docker compose version --short)
Deploy user: $DEPLOY_USER (docker group). SSH in as: ssh -p $SSH_PORT $DEPLOY_USER@<server>

Add this key to GitHub as a read-only deploy key
(repository Settings -> Deploy keys -> Add deploy key):

$(cat "$DEPLOY_HOME/.ssh/id_ed25519.pub")
EOF
