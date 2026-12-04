#!/usr/bin/env bash
# Forced command of the GitHub Actions deploy key. In /home/deploy/.ssh/authorized_keys:
#   restrict,command="/opt/constructos/repo/deploy/remote.sh" ssh-ed25519 AAAA... github-deploy
# The key can then run only this script: no shell, no terminal, no forwarding.
#
# It accepts one line from the workflow (SSH_ORIGINAL_COMMAND):
#   preflight|deploy --commit <sha> --confirm-database <host:port/name> [--backup-ref <label>]
#   rollback [--to <sha>]
# checks every word, updates the checkout and runs deploy.sh. The output stays
# on the server, in /opt/constructos/github-deploy.log: the workflow logs of the
# repository are public.
set -euo pipefail

refuse() {
  echo "refused: $1" >&2
  exit 2
}

main() {
  local app_dir="${APP_DIR:-/opt/constructos}" i=1 flag value
  local -a words args
  # read -a splits on spaces and never expands anything.
  read -r -a words <<<"${SSH_ORIGINAL_COMMAND:-}"
  case "${words[0]:-}" in
    preflight|deploy|rollback) args=("${words[0]}") ;;
    *) refuse "unknown action" ;;
  esac
  while [ "$i" -lt "${#words[@]}" ]; do
    flag="${words[$i]}"
    value="${words[$((i + 1))]:-}"
    case "$flag" in
      --commit|--to)      [[ "$value" =~ ^[0-9a-f]{40}$ ]] || refuse "$flag must be a full commit id" ;;
      --confirm-database) [[ "$value" =~ ^[A-Za-z0-9.-]+:[0-9]{1,5}/[A-Za-z0-9_.-]+$ ]] || refuse "--confirm-database must be host:port/name" ;;
      --backup-ref)       [[ "$value" =~ ^[A-Za-z0-9._:,+-]{8,200}$ ]] || refuse "--backup-ref may use letters, digits and . _ : , + - only" ;;
      *) refuse "unknown option" ;;
    esac
    args+=("$flag" "$value")
    i=$((i + 2))
  done

  cd "$app_dir/repo"
  { git pull --quiet --ff-only && ./deploy/deploy.sh "${args[@]}"; } > "$app_dir/github-deploy.log" 2>&1 < /dev/null
}

# Parsed completely before it runs, so the git pull above cannot change it mid-run.
main
exit
