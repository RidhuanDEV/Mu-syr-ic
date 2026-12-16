# Deploying the Musyric server

The server runs as its own Docker Swarm stack (`musyric`) behind the Traefik already on the host. GitHub
Actions (`.github/workflows/server.yml`) tests every change; on `main` it builds
`ghcr.io/ridhuandev/musyric-server:sha-<12>` and deploys it over SSH. A weekly run rebuilds the image so yt-dlp
stays current.

## One-time server setup

Run as the `deploy` user (member of the `docker` group). Nothing here goes into the repository.

```sh
# 1. App folder, source checkout and the forced command for the CI key
sudo install -d -o deploy -g deploy /opt/musyric /opt/musyric/state
sudo install -d -o root -g root /opt/musyric/bin
git clone https://github.com/RidhuanDEV/Mu-syr-ic.git /opt/musyric/src
sudo install -o root -g root -m 755 /opt/musyric/src/deploy/swarm/ssh-deploy.sh /opt/musyric/bin/ssh-deploy

# 2. Secrets, generated on the server (never pasted from elsewhere)
umask 077
cat > /opt/musyric/.env <<EOF
POSTGRES_PASSWORD=$(openssl rand -hex 32)
JWT_SECRET=$(openssl rand -hex 48)
MUSYRIC_HOST=music.<your-host-name>
EDGE_NETWORK=slos_public
CERT_RESOLVER=le
EOF

# 3. Let the CI key run only the forced command (one line in ~/.ssh/authorized_keys)
restrict,command="/opt/musyric/bin/ssh-deploy" ssh-ed25519 AAAA... musyric-ci
```

In GitHub, **Settings > Environments > production**, add the secrets `DEPLOY_HOST`, `DEPLOY_USER`
(`deploy`), `DEPLOY_SSH_KEY` (the private CI key) and `DEPLOY_KNOWN_HOSTS` (the server's host key line).

## Accounts

Public sign-up is off. Create accounts on the server (interactive; the password is typed, never logged):

```sh
ssh -t <server> bash /opt/musyric/src/deploy/swarm/deploy.sh create-user admin   # first account
ssh -t <server> bash /opt/musyric/src/deploy/swarm/deploy.sh create-user user    # each friend
```

## Operating

- Status: `bash /opt/musyric/src/deploy/swarm/deploy.sh status`
- Roll back: GitHub > Actions > Server > Run workflow > `rollback`
- Logs: `docker service logs musyric_api --since 1h`
- Data: volumes `musyric_music_data` (songs per user) and `musyric_postgres_data` (accounts, jobs). Back up
  the database volume; songs can be downloaded again.
