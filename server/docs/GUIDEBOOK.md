# Go backend guidebook

## Start

**Active database** `postgresql` · **Enabled features** auth, rbac

Use [GETTING-STARTED](../GETTING-STARTED.md) for the selected provider and install mode. Keep the generated .env private. See the [README](../README.md) and [codebase map](../AGENTS.md#codebase-map).

## PaymentHistory walkthrough

The exercise requires a separate full fixture. Missing features: audit, redis, uploads, notifications, email-worker, otel. Do not mount a route or run the generator in this project. From a separate workspace, choose an unused directory and run

```sh
npx create-ridhuan-backend payment-lab --template golang --database postgresql --preset full
```

Follow docs/GUIDEBOOK.md inside payment-lab using an isolated database and synthetic records.

## Verification

Check /health, /live and /ready. Check the existing roles endpoint with no token (401), a user without the permission (403) and an authorized role (200). Test ownership with two different users in the full fixture. Never use one migration history for both PostgreSQL and MySQL.

## Operations

Stop the application before changing its schema. Keep migrations for the active provider, verify backups and rehearse rollback on a disposable database.
