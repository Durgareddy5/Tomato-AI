#!/usr/bin/env bash
# Deploys the platform on this server (docs/ARCHITECTURE.md §15). The same
# command does the first deploy and every update; each step is idempotent.
#
#   ./scripts/deploy.sh
#
# 1. .env: created from infra/.env.prod.example, secrets generated, required
#    values checked (it stops and says which are missing)
# 2. images built (backend + Caddy with the UIs)
# 3. Postgres and Redis started; migrations, prices, the refund role
# 4. first deploy only: the eval runner's and the refund agent's keys
# 5. demo data: prompts and datasets, refund demo, console test logins
# 6. every service started; waits until they are healthy
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
export TOMATO_ENV_FILE="${TOMATO_ENV_FILE:-$root/.env}"
env_file="$TOMATO_ENV_FILE"
prod() { "$root/scripts/prod.sh" "$@"; }
tools() { prod run --rm --no-deps tools "$@"; }
step() { printf '\n==> %s\n' "$*"; }

# The value of NAME in the env file ('' when absent or empty).
get() { { grep -E "^$1=" "$env_file" || true; } | tail -n 1 | cut -d= -f2-; }

# Sets NAME=VALUE in the env file (replaces the line, or appends it).
set_var() {
  local tmp
  tmp="$(mktemp)"
  awk -v name="$1" -v value="$2" '
    BEGIN { done = 0 }
    index($0, name "=") == 1 { print name "=" value; done = 1; next }
    { print }
    END { if (!done) print name "=" value }
  ' "$env_file" >"$tmp"
  cat "$tmp" >"$env_file" # keeps the file's owner and mode
  rm -f "$tmp"
}

# ------------------------------------------------------------------ 1. .env
step "settings: $env_file"
if [[ ! -f "$env_file" ]]; then
  install -m 600 infra/.env.prod.example "$env_file"
  echo "created from infra/.env.prod.example"
fi
chmod 600 "$env_file"

# Secrets that are still empty get a random value. Never printed.
for name in POSTGRES_PASSWORD REFUND_DB_PASSWORD ADMIN_TOKEN KEY_HASH_PEPPER REFUND_AGENT_SECRET MCP_HTTP_TOKEN; do
  if [[ -z "$(get "$name")" ]]; then
    set_var "$name" "$(openssl rand -hex 32)"
    echo "generated $name"
  fi
done
if [[ -z "$(get PII_VAULT_KEY)" ]]; then
  set_var PII_VAULT_KEY "$(openssl rand -base64 32)" # 32 bytes, as the vault requires
  echo "generated PII_VAULT_KEY"
fi

missing=()
for name in TOMATO_HOST CHAT_HOST GEMINI_API_KEY GROQ_API_KEY CONSOLE_DEMO_PASSWORD REFUND_DEMO_PASSWORD; do
  [[ -n "$(get "$name")" ]] || missing+=("$name")
done
if ((${#missing[@]})); then
  echo "Fill these in $env_file, then run this again: ${missing[*]}" >&2
  exit 1
fi
for name in CONSOLE_DEMO_PASSWORD REFUND_DEMO_PASSWORD; do
  if (($(get "$name" | wc -c) < 9)); then
    echo "$name: at least 8 characters" >&2
    exit 1
  fi
done

# ---------------------------------------------------------------- 2. images
step "building images (the first build takes a few minutes)"
# One after the other: the Caddy image reuses the first build's install layer.
prod build gateway
prod build caddy

# ------------------------------------------------------------ 3. data stores
step "Postgres and Redis"
prod up -d --wait postgres redis

step "schema, prices, refund role"
tools pnpm --silent db:migrate
tools pnpm --silent db:seed
tools pnpm --silent db:roles

# ----------------------------------------------- 4. service keys (first deploy)
step "service keys"
if [[ -z "$(get EVAL_RUNNER_API_KEY)" ]]; then
  tools pnpm --silent eval:team
else
  echo "EVAL_RUNNER_API_KEY: kept"
fi
if [[ -z "$(get REFUND_AGENT_API_KEY)" ]]; then
  tools pnpm --silent refund:key
else
  echo "REFUND_AGENT_API_KEY: kept"
fi

# -------------------------------------------------------------- 5. demo data
step "demo data: prompts and datasets, refund demo, console test logins"
tools pnpm --silent db:seed:evals
tools pnpm --silent db:seed:refund
tools pnpm --silent db:seed:console

# --------------------------------------------------------------- 6. services
step "starting every service"
prod up -d --wait --remove-orphans

prod ps
cat <<EOF

Deployed:
  admin console   https://$(get TOMATO_HOST)/admin/
  gateway         https://$(get TOMATO_HOST)/v1/chat/completions
  refund chat     https://$(get CHAT_HOST)/
  MCP (read-only) https://$(get TOMATO_HOST)/mcp   token: MCP_HTTP_TOKEN in $env_file
Logs: ./scripts/prod.sh logs -f --tail 100 <service>
EOF
