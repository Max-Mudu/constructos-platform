#!/usr/bin/env bash
# Applies bootstrap-vps.sh to the machine it runs on. Throwaway CI machine only.
set -euo pipefail
[ "${CI:-}" = true ] || { echo "bootstrap-test.sh only runs on a CI machine" >&2; exit 1; }
BOOTSTRAP="$(git rev-parse --show-toplevel)/deploy/bootstrap-vps.sh"
cd "$(mktemp -d)"
ssh-keygen -q -t ed25519 -N '' -f key

# The runner image is not a fresh server: take away what it already has, so that
# the Docker, swap and time zone steps really run.
sudo systemctl stop docker docker.socket containerd
# shellcheck disable=SC2046 # one argument per package
sudo apt-get purge -y -q $(dpkg-query -W -f='${Package}
' 'docker*' 'moby*' 'containerd*' | sort -u) | tail -n 2
sudo rm -rf /etc/docker /etc/apt/sources.list.d/*docker* /etc/apt/keyrings/docker* /usr/local/lib/docker /usr/libexec/docker
rm -rf ~/.docker; sudo rm -rf /root/.docker
sudo groupdel docker 2>/dev/null || true
sudo swapoff -a
sudo timedatectl set-timezone Africa/Nairobi
if command -v docker; then echo "note: a docker command is still on the PATH"; fi

snapshot() { sudo sh -c 'ls -la /etc/ssh/sshd_config.d /etc/fail2ban/jail.d /etc/apt/apt.conf.d /opt; cat /etc/passwd /etc/group; ufw status 2>&1; swapon --show=NAME; dpkg -l | grep ^ii' 2>&1 | sed 's/^total .*//'; }
run() { sudo "$BOOTSTRAP" --ssh-key-file key.pub "$@"; }

sudo rm -f /root/.ssh/authorized_keys
if run > out 2>&1; then cat out; echo "FAIL: accepted a server without a root key"; exit 1; fi
grep -q 'root has no SSH key' out
echo "PASS refuses while root has no key"
sudo install -D -m 0600 key.pub /root/.ssh/authorized_keys

snapshot > before
run | tee plan
snapshot > after
diff before after
grep -q 'would   ' plan
echo "PASS the plan changes nothing"

run --apply | tee first
grep -q 'CHANGE  install Docker' first; grep -q 'CHANGE  4 GB swap' first; grep -q 'CHANGE  time zone' first
run --apply | tee second
grep -q 'No change was needed' second
echo "PASS the second run changes nothing"

# The result, read from the system and not from the script's output.
sudo sshd -T | tee sshd >/dev/null
grep -qx 'passwordauthentication no' sshd
grep -qx 'kbdinteractiveauthentication no' sshd
grep -qxE 'permitrootlogin (prohibit-password|without-password)' sshd
sudo ufw status verbose | tee ufw
grep -q 'deny (incoming)' ufw
[ "$(sudo ufw status | grep -E 'ALLOW' | grep -cvE "^(22|80|443)/tcp")" = 0 ]
[ "$(timedatectl show -p Timezone --value)" = Etc/UTC ]
sudo fail2ban-client status sshd
[ "$(sudo passwd --status deploy | cut -d' ' -f2)" = L ]
if sudo -u deploy sudo -n true 2>/dev/null; then echo "FAIL: deploy has sudo"; exit 1; fi
sudo -u deploy docker version --format '{{.Server.Version}}'
sudo -u deploy docker compose version
[ "$(stat -c '%a %U:%G' /etc/constructos)" = '750 root:deploy' ]
sudo unattended-upgrades --dry-run
ssh -i key -o StrictHostKeyChecking=no -o BatchMode=yes deploy@127.0.0.1 'ls /opt/constructos/repo/package.json'
if ssh -i key -o StrictHostKeyChecking=no -o PubkeyAuthentication=no -o BatchMode=yes deploy@127.0.0.1 true 2>/dev/null; then exit 1; fi
echo "ALL BOOTSTRAP CHECKS PASSED"
