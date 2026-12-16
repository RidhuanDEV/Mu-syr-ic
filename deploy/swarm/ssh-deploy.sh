#!/usr/bin/env bash
# Forced command for the CI deploy key:
#   authorized_keys: restrict,command="/home/deploy/musyric/bin/ssh-deploy" ssh-ed25519 AAAA... musyric-ci
# Installed as ~/musyric/bin/ssh-deploy of the deploy user; this copy documents it. It accepts only
#   deploy <40-hex commit on origin/main>   |   rollback
# and runs the deploy script from that exact commit. stdin is passed through for the GHCR login.
set -euo pipefail
SRC_DIR="${HOME:?}/musyric/src"
request="${SSH_ORIGINAL_COMMAND:-}"
case "$request" in
  "deploy "*)
    sha="${request#deploy }"
    [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "denied: bad commit" >&2; exit 2; }
    git -C "$SRC_DIR" fetch --quiet origin main
    git -C "$SRC_DIR" merge-base --is-ancestor "$sha" origin/main || { echo "denied: commit is not on main" >&2; exit 2; }
    git -C "$SRC_DIR" -c advice.detachedHead=false checkout --quiet --detach "$sha"
    exec bash "$SRC_DIR/deploy/swarm/deploy.sh" deploy "$sha"
    ;;
  rollback)
    exec bash "$SRC_DIR/deploy/swarm/deploy.sh" rollback
    ;;
  *)
    echo "denied" >&2
    exit 2
    ;;
esac
