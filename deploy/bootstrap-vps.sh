#!/usr/bin/env bash
# Prepares a fresh Ubuntu LTS server for ConstructOS. Run as root.
#
#   bootstrap-vps.sh --ssh-key-file <public key file>           show the plan only
#   bootstrap-vps.sh --ssh-key-file <public key file> --apply   make the changes
#
# Safe to run again: every step first checks whether it is already done.
# It starts nothing of ConstructOS and needs no secret.
#
#   1. packages: git, curl, jq, ufw, fail2ban, unattended-upgrades
#   2. Docker Engine and Compose plugin from Docker's apt repository
#   3. time zone UTC, time synchronisation on
#   4. a 4 GB swap file if the server has no swap (image builds need the room)
#   5. user "deploy": SSH key only, no password, no sudo, member of "docker"
#   6. SSH: keys only, for every user; root only with a key
#   7. firewall: incoming only SSH, 80/tcp and 443/tcp
#   8. fail2ban for SSH
#   9. automatic security updates, reboot at 00:30 UTC when one is needed
#  10. Docker log rotation defaults
#  11. /etc/constructos (settings, root:deploy) and /opt/constructos (releases)
#
# Members of "docker" can become root on this server. Treat the deploy key like
# a root key.
set -euo pipefail

DEPLOY_USER=deploy
REPO_URL="${REPO_URL:-https://github.com/Max-Mudu/constructos-platform.git}"
APPLY=0
KEY_FILE=""
CHANGES=0

die() { printf 'STOPPED: %s\n' "$*" >&2; exit 1; }
ok()  { printf '  ok      %s\n' "$*"; }

# change <description> <command...>: runs the command with --apply, else shows it.
change() {
  local what="$1"; shift
  CHANGES=$((CHANGES + 1))
  if [ "$APPLY" = 1 ]; then
    printf '  CHANGE  %s\n' "$what"
    "$@"
  else
    printf '  would   %s\n' "$what"
  fi
}

# put <path> <mode> <owner:group>: installs stdin as the file if it differs.
# Returns 1 when nothing had to change.
write_file() {
  { printf '%s\n' "$4" > "$1.new" && chmod "$2" "$1.new" && chown "$3" "$1.new" && mv "$1.new" "$1"; } || die "could not write $1"
}
put() {
  local path="$1" mode="$2" owner="$3" content
  content="$(cat)"
  if [ -f "$path" ] && [ "$(cat "$path")" = "$content" ] && [ "$(stat -c '%a %U:%G' "$path")" = "${mode#0} $owner" ]; then
    ok "$path"
    return 1
  fi
  change "write $path" write_file "$path" "$mode" "$owner" "$content"
}

put_dir() {
  local path="$1" mode="$2" owner="$3"
  if [ -d "$path" ] && [ "$(stat -c '%a %U:%G' "$path")" = "${mode#0} $owner" ]; then ok "$path"; return; fi
  change "directory $path ($owner, $mode)" install -d -m "$mode" -o "${owner%:*}" -g "${owner#*:}" "$path"
}

install_packages() { export DEBIAN_FRONTEND=noninteractive; apt-get update -q; apt-get install -y -q "$@"; }

install_docker() {
  local codename
  # shellcheck source=/dev/null
  codename="$(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")"
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  # The published fingerprint of Docker's release key.
  gpg --show-keys --with-colons /etc/apt/keyrings/docker.asc | grep -q '^fpr:.*:9DC858229FC7DD38854AE2D88D81803C0EBFCD88:' \
    || { rm -f /etc/apt/keyrings/docker.asc; die "Docker's package key does not have the expected fingerprint"; }
  chmod 0644 /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $codename stable" \
    > /etc/apt/sources.list.d/docker.list
  install_packages docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
}

# env_file "format: raw" in compose.yml needs Compose 2.30.
compose_is_recent() {
  local v
  v="$(docker compose version --short 2>/dev/null)" || return 1
  [ "$(printf '%s\n2.30.0\n' "${v#v}" | sort -V | head -n1)" = 2.30.0 ]
}

make_swap() {
  fallocate -l 4G /swapfile
  chmod 0600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
}

add_key() {
  local home
  home="$(getent passwd "$DEPLOY_USER" | cut -d: -f6)"
  install -d -m 0700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$home/.ssh"
  touch "$home/.ssh/authorized_keys"
  grep -qxF "$1" "$home/.ssh/authorized_keys" || printf '%s\n' "$1" >> "$home/.ssh/authorized_keys"
  chown "$DEPLOY_USER:$DEPLOY_USER" "$home/.ssh/authorized_keys"
  chmod 0600 "$home/.ssh/authorized_keys"
}

apply_ssh() {
  if ! sshd -t; then
    rm -f /etc/ssh/sshd_config.d/00-constructos.conf
    die "the SSH configuration was not valid and was removed again"
  fi
  systemctl try-reload-or-restart ssh
}

setup_firewall() {
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  ufw allow "$1/tcp" comment SSH >/dev/null
  ufw allow 80/tcp comment 'HTTP (redirect, certificates)' >/dev/null
  ufw allow 443/tcp comment HTTPS >/dev/null
  ufw --force enable >/dev/null
}

main() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --apply) APPLY=1; shift ;;
      --ssh-key-file) [ $# -ge 2 ] || die "--ssh-key-file needs a file"; KEY_FILE="$2"; shift 2 ;;
      *) sed -n '2,27p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 2 ;;
    esac
  done
  [ "$(id -u)" = 0 ] || die "run this as root"
  # shellcheck source=/dev/null
  [ "$(. /etc/os-release && echo "$ID")" = ubuntu ] || die "this script is written for Ubuntu LTS"
  [ -n "$KEY_FILE" ] && [ -r "$KEY_FILE" ] || die "--ssh-key-file <public key file> is required"
  ssh-keygen -l -f "$KEY_FILE" >/dev/null 2>&1 || die "$KEY_FILE is not an SSH public key"
  if grep -q 'PRIVATE KEY' "$KEY_FILE"; then die "$KEY_FILE is a private key; give the .pub file"; fi
  # Without this, step 6 would leave nobody able to administer the server.
  [ -s /root/.ssh/authorized_keys ] || die "root has no SSH key yet: run 'ssh-copy-id root@<server>' from your computer, check that it works, then run this again"

  local key missing=() p ssh_port
  key="$(grep -m1 -E '^(ssh-|ecdsa-|sk-)' "$KEY_FILE")"
  [ "$APPLY" = 1 ] && echo "Applying." || echo "Plan only: nothing is changed. Add --apply to make the changes."

  echo "1. Packages"
  for p in ca-certificates curl git gnupg jq openssh-server ufw fail2ban unattended-upgrades python3-systemd; do
    [ "$(dpkg-query -W -f='${Status}' "$p" 2>/dev/null)" = "install ok installed" ] || missing+=("$p")
  done
  if [ ${#missing[@]} -eq 0 ]; then ok "all installed"; else change "install ${missing[*]}" install_packages "${missing[@]}"; fi

  echo "2. Docker"
  if compose_is_recent; then ok "Docker Compose $(docker compose version --short)"; else change "install Docker Engine and Compose" install_docker; fi

  echo "3. Time"
  if [ "$(timedatectl show -p Timezone --value)" = Etc/UTC ]; then ok "time zone Etc/UTC"; else change "time zone Etc/UTC" timedatectl set-timezone Etc/UTC; fi
  if [ "$(timedatectl show -p NTP --value)" = yes ]; then ok "time synchronisation on"; else change "time synchronisation on" timedatectl set-ntp true; fi

  echo "4. Swap"
  if [ -n "$(swapon --show --noheadings)" ]; then ok "swap is on"; else change "4 GB swap file" make_swap; fi

  echo "5. User $DEPLOY_USER"
  if id "$DEPLOY_USER" >/dev/null 2>&1; then ok "user exists"; else change "create user $DEPLOY_USER (no password)" useradd --create-home --shell /bin/bash "$DEPLOY_USER"; fi
  if id -nG "$DEPLOY_USER" 2>/dev/null | grep -qw docker; then ok "member of docker"; else change "add $DEPLOY_USER to docker" usermod -aG docker "$DEPLOY_USER"; fi
  if grep -qxF "$key" "$(getent passwd "$DEPLOY_USER" | cut -d: -f6)/.ssh/authorized_keys" 2>/dev/null; then ok "SSH key present"; else change "add the SSH key for $DEPLOY_USER" add_key "$key"; fi

  echo "6. SSH"
  [ "$APPLY" = 0 ] || install -d -m 0755 /run/sshd
  ssh_port="$(sshd -T 2>/dev/null | awk '$1 == "port" && !p { p = $2 } END { print p }' || true)"
  ssh_port="${ssh_port:-22}"
  # 00-: the first value wins, and cloud images ship a 50-cloud-init.conf.
  if put /etc/ssh/sshd_config.d/00-constructos.conf 0644 root:root <<'CONF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
X11Forwarding no
MaxAuthTries 4
CONF
  then [ "$APPLY" = 0 ] || apply_ssh; fi
  if [ "$APPLY" = 1 ]; then
    sshd -T | grep -qx 'passwordauthentication no' || die "password sign-in is still on: check /etc/ssh/sshd_config"
    ok "password sign-in is off"
  fi

  echo "7. Firewall"
  if ufw status 2>/dev/null | grep -q '^Status: active' \
    && ufw status verbose | grep -q 'deny (incoming)' \
    && ufw status | grep -qE "^$ssh_port/tcp +ALLOW" && ufw status | grep -qE '^80/tcp +ALLOW' && ufw status | grep -qE '^443/tcp +ALLOW'; then
    ok "active: $ssh_port, 80, 443"
  else
    change "allow incoming $ssh_port/tcp (SSH), 80/tcp, 443/tcp only" setup_firewall "$ssh_port"
  fi
  # shown so that a rule somebody added by hand is noticed
  if [ "$APPLY" = 1 ]; then ufw status | sed 's/^/          /'; fi

  echo "8. fail2ban"
  if put /etc/fail2ban/jail.d/constructos.local 0644 root:root <<CONF
[sshd]
enabled = true
backend = systemd
port = $ssh_port
banaction = ufw
maxretry = 5
findtime = 10m
bantime = 1h
CONF
  then [ "$APPLY" = 0 ] || { systemctl enable --quiet fail2ban; systemctl restart fail2ban; }; fi

  echo "9. Automatic security updates"
  put /etc/apt/apt.conf.d/20auto-upgrades 0644 root:root <<'CONF' || true
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
CONF
  put /etc/apt/apt.conf.d/52constructos-upgrades 0644 root:root <<'CONF' || true
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "00:30";
CONF

  echo "10. Docker defaults"
  if [ -f /etc/docker/daemon.json ] && ! grep -q '"max-size"' /etc/docker/daemon.json; then
    ok "/etc/docker/daemon.json exists and is left alone (compose.yml sets log rotation itself)"
  elif put /etc/docker/daemon.json 0644 root:root <<'CONF'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "20m", "max-file": "5" }
}
CONF
  then [ "$APPLY" = 0 ] || systemctl restart docker; fi

  echo "11. Directories"
  put_dir /etc/constructos 0750 "root:$DEPLOY_USER"
  put_dir /opt/constructos 0755 "$DEPLOY_USER:$DEPLOY_USER"
  if [ -d /opt/constructos/repo/.git ]; then
    ok "/opt/constructos/repo"
  else
    change "clone the repository to /opt/constructos/repo" runuser -u "$DEPLOY_USER" -- git clone --quiet "$REPO_URL" /opt/constructos/repo
  fi

  echo
  if [ "$CHANGES" = 0 ]; then
    echo "No change was needed."
  elif [ "$APPLY" = 1 ]; then
    echo "$CHANGES change(s) made. Before you close this session, open a second terminal and check"
    echo "that you can still sign in as root and as $DEPLOY_USER with your key."
  else
    echo "$CHANGES change(s) would be made. Nothing was changed."
  fi
}

main "$@"
exit
