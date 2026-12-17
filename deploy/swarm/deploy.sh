#!/usr/bin/env bash
# Musyric deploy for a single Docker Swarm node (same pattern as the other stacks on the host).
#
#   deploy.sh deploy <40-hex commit>   pull sha-<12>, roll out, migrate, wait healthy; roll back on failure
#   deploy.sh rollback                 return to the previous recorded release
#   deploy.sh status                   recorded releases and service state
#   deploy.sh create-user <admin|user> create an account (interactive shell only; asks email and password)
#
# CI reaches only `deploy` and `rollback`, through the forced SSH command in ssh-deploy.sh.
# For `deploy`, stdin may carry "<github-user> <token>" for a short GHCR login.
# Nothing here prints secrets: GitHub Actions logs of a public repository are public.
set -euo pipefail

APP_DIR="${MUSYRIC_APP_DIR:-${HOME:?}/musyric}"
STACK="musyric"
IMAGE_REPO="ghcr.io/ridhuandev/musyric-server"
ENV_FILE="${APP_DIR:?}/.env"
STATE_DIR="${APP_DIR:?}/state"
SRC_DIR="${MUSYRIC_SRC_DIR:-${APP_DIR:?}/src}"
SWARM_DIR="${SRC_DIR:?}/deploy/swarm"
RELEASES="${STATE_DIR:?}/releases"

log() { printf '[deploy] %s\n' "$*"; }
die() { printf '[deploy] ERROR: %s\n' "$*" >&2; exit 1; }

[ -d "$APP_DIR" ] || die "missing $APP_DIR"
[ -f "$ENV_FILE" ] || die "missing $ENV_FILE (copy deploy/swarm/.env.example and fill it)"
mkdir -p "$STATE_DIR"
exec 9>"$STATE_DIR/deploy.lock"
flock -n 9 || die "another deploy is running"

load_env() {
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
  local key missing=""
  for key in POSTGRES_PASSWORD JWT_SECRET MUSYRIC_HOST EDGE_NETWORK; do
    [ -n "${!key:-}" ] || missing="$missing $key"
  done
  [ -z "$missing" ] || die "unset in .env:$missing"
  [[ "$POSTGRES_PASSWORD" =~ ^[A-Za-z0-9]{24,}$ ]] || die "POSTGRES_PASSWORD must be 24+ letters/digits (openssl rand -hex 32)"
  [ "${#JWT_SECRET}" -ge 32 ] || die "JWT_SECRET must be at least 32 characters"
  [[ "$MUSYRIC_HOST" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$ ]] || die "MUSYRIC_HOST must be a plain DNS name"
  export DATABASE_URL="postgres://musyric:${POSTGRES_PASSWORD}@postgres:5432/musyric?sslmode=disable"
}

container_of() {
  docker ps -q --filter "label=com.docker.swarm.service.name=${STACK}_$1" --filter status=running | head -n1
}

wait_healthy() { # service image seconds
  local id
  for _ in $(seq 1 "$3"); do
    id="$(container_of "$1")"
    if [ -n "$id" ] && { [ -z "$2" ] || [ "$(docker inspect -f '{{.Config.Image}}' "$id")" = "$2" ]; } \
      && [ "$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}healthy{{end}}' "$id")" = "healthy" ]; then
      return 0
    fi
    sleep 1
  done
  return 1
}

ghcr_login() {
  local user token
  if [ ! -t 0 ] && read -r user token && [ -n "${token:-}" ]; then
    printf '%s' "$token" | docker login ghcr.io -u "$user" --password-stdin >/dev/null 2>&1 \
      && GHCR_LOGGED_IN=1 || log "GHCR login failed; trying an anonymous pull"
  fi
}
ghcr_logout() { [ "${GHCR_LOGGED_IN:-0}" = 1 ] && docker logout ghcr.io >/dev/null 2>&1 || true; }

roll_out() { # tag
  export MUSYRIC_IMAGE="$IMAGE_REPO:$1"
  (cd "$SWARM_DIR" && docker stack deploy --resolve-image never --detach=true -c stack.yml "$STACK" >/dev/null) || return 1
  wait_healthy postgres "" 180 || { log "postgres not healthy"; return 1; }
  # Migrations are additive (expand first), so the new API may already be starting.
  docker run --rm --network "${STACK}_internal" -e DATABASE_URL="$DATABASE_URL" --entrypoint migrate "$MUSYRIC_IMAGE" >/dev/null \
    || { log "migration failed"; return 1; }
  # Roles and permissions (idempotent upserts; no account is created without ADMIN_/USER_ variables).
  # Sign-up needs the "user" role, so this runs on every deploy.
  docker run --rm --network "${STACK}_internal" -e DATABASE_URL="$DATABASE_URL" -e NODE_ENV=production \
    --entrypoint seed "$MUSYRIC_IMAGE" >/dev/null || { log "seeding roles failed"; return 1; }
  wait_healthy api "$MUSYRIC_IMAGE" 240 || { log "api did not become healthy on $1"; return 1; }
}

previous_tag() { tail -n 2 "$RELEASES" 2>/dev/null | head -n 1; }

cmd_deploy() {
  local sha="$1" tag
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "deploy needs a 40-hex commit"
  tag="sha-${sha:0:12}"
  load_env
  ghcr_login
  trap ghcr_logout EXIT
  docker pull --quiet "$IMAGE_REPO:$tag" >/dev/null || die "cannot pull $IMAGE_REPO:$tag"
  ghcr_logout
  log "deploying $tag"
  if roll_out "$tag"; then
    [ "$(tail -n 1 "$RELEASES" 2>/dev/null)" = "$tag" ] || echo "$tag" >>"$RELEASES"
    log "deployed $tag"
    return 0
  fi
  local last
  last="$(tail -n 1 "$RELEASES" 2>/dev/null || true)"
  if [ -n "$last" ] && [ "$last" != "$tag" ]; then
    log "rolling back to $last"
    roll_out "$last" || die "rollback to $last failed too; check: docker service ps ${STACK}_api"
  fi
  die "deploy of $tag failed"
}

cmd_rollback() {
  local prev
  prev="$(previous_tag)"
  [ -n "$prev" ] && [ "$prev" != "$(tail -n 1 "$RELEASES")" ] || die "no previous release recorded"
  load_env
  log "rolling back to $prev"
  roll_out "$prev" || die "rollback failed"
  echo "$prev" >>"$RELEASES"
  log "rolled back to $prev"
}

cmd_status() {
  log "releases (oldest first):"
  tail -n 5 "$RELEASES" 2>/dev/null || echo "none"
  docker stack services "$STACK" 2>/dev/null || true
}

cmd_create_user() {
  local role="$1" email password env_tmp
  [ -t 0 ] || die "create-user is interactive only"
  [[ "$role" =~ ^(admin|user)$ ]] || die "role must be admin or user"
  load_env
  read -r -p "Email: " email
  read -r -s -p "Password (12+ characters): " password; echo
  [ "${#password}" -ge 12 ] || die "password too short"
  env_tmp="$(umask 077 && mktemp "$STATE_DIR/seed.XXXXXX")"
  trap 'rm -f "$env_tmp"' RETURN
  if [ "$role" = admin ]; then
    printf 'DATABASE_URL=%s\nNODE_ENV=production\nADMIN_EMAIL=%s\nADMIN_PASSWORD=%s\n' "$DATABASE_URL" "$email" "$password" >"$env_tmp"
  else
    printf 'DATABASE_URL=%s\nNODE_ENV=production\nUSER_EMAIL=%s\nUSER_PASSWORD=%s\n' "$DATABASE_URL" "$email" "$password" >"$env_tmp"
  fi
  local image
  image="$(docker service inspect "${STACK}_api" --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}' | cut -d@ -f1)"
  docker run --rm --network "${STACK}_internal" --env-file "$env_tmp" --entrypoint seed "$image"
  log "account ready: $email ($role)"
}

case "${1:-}" in
  deploy) cmd_deploy "${2:-}" ;;
  rollback) cmd_rollback ;;
  status) cmd_status ;;
  create-user) cmd_create_user "${2:-user}" ;;
  *) die "usage: deploy.sh deploy <sha> | rollback | status | create-user <admin|user>" ;;
esac
