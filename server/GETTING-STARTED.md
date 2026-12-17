# server

Golang; postgresql; features: `auth, rbac`; template source revision `121608c36fde43c7169d7e40309fbc3f80fb431d`.

Runtime requirements: go 1.27.5.

Setup choices are in the ignored .env. Restart/redeploy after changing them. Bootstrap passwords were generated; inspect .env locally.

See the [developer guide](docs/GUIDEBOOK.md) for the PaymentHistory exercise and the [codebase map](AGENTS.md#codebase-map) for reusable helpers. Check the exercise prerequisites against the features listed above.

## Manual

Provide postgresql and the enabled Redis/S3 services first. Use an empty database owned by this application.

```sh
go mod download
# Provide postgresql 127.0.0.1:5432 and create database server first.
$env:GOWORK = "off"
go run ./cmd/migrate
go run ./cmd/seed
go run ./cmd/api
# API: http://localhost:8080; readiness: /ready; API docs: /docs
# Fresh bootstrap credentials are in .env; never commit this file.
```

On Windows use pwsh -File scripts/run.ps1 for .NET; on Linux/macOS use python3 scripts/run.py. Go projects inside an unrelated workspace can run with GOWORK=off set in the current terminal.

## Docker Compose

Docker Engine and Compose v2 are required; host Node/Go/.NET/Python/Java/PHP build tools are optional. Redis/S3 development profiles follow COMPOSE_PROFILES.

```sh
docker compose up --build -d --wait
docker compose run --rm --entrypoint seed app
# API: http://localhost:8080; readiness: /ready; API docs: /docs
# Fresh bootstrap credentials are in .env; never commit this file.
```

For a host API with container dependencies, run docker compose up -d postgres. Host connection settings are separate from container URLs.

Migrations run once before new replicas; seed stays explicit. This selection omits the email worker.

Cleanup is a separate scheduled command, dry-run by default. Read docs/HARDENING-UPGRADE.md for cleanup commands, retention, refresh session idle/absolute lifetimes, SSE cursors, worker lease/retry configuration and optional telemetry. No cleanup runs during HTTP startup.

Local/S3 upload, Redis rate limiting/cache and SMTP configuration follow README.md and .env.example. /live checks HTTP; /ready checks required dependencies.
