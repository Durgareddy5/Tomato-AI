#!/usr/bin/env bash
# docker compose for the deployment (infra/docker-compose.prod.yml), from any folder:
#   ./scripts/prod.sh ps
#   ./scripts/prod.sh logs -f --tail 100 gateway
#   ./scripts/prod.sh restart refund-agent
# Settings come from the repository's .env (or TOMATO_ENV_FILE).
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
export TOMATO_ENV_FILE="${TOMATO_ENV_FILE:-$root/.env}"
exec docker compose --env-file "$TOMATO_ENV_FILE" -f "$root/infra/docker-compose.prod.yml" "$@"
