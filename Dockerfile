# syntax=docker/dockerfile:1
#
# The deployment's two images (docs/ARCHITECTURE.md §15), built on the
# server by scripts/deploy.sh:
#   app    every backend service and the setup scripts: TypeScript run by
#          tsx, as in development, so what runs is the reviewed source
#   caddy  Caddy with the two UIs built into it (static files)

# ---------------------------------------------------------------- source
FROM node:24-slim AS source
ENV CI=true
RUN npm install --global pnpm@11.9.0
WORKDIR /app
# .dockerignore keeps out node_modules, .env files, git and build output.
COPY . .
RUN pnpm install --frozen-lockfile

# -------------------------------------------------------------------- ui
FROM source AS ui
RUN pnpm --filter @tomato/admin-ui build && pnpm --filter @tomato/refund-chat build

# ------------------------------------------------------------------- app
FROM source AS app
ENV NODE_ENV=production
# The source stays root-owned and read-only to the services, which run as
# the unprivileged `node` user (tsx writes its cache to /tmp).
USER node
# Each service in infra/docker-compose.prod.yml sets its own command.
CMD ["node", "--version"]

# ----------------------------------------------------------------- caddy
FROM caddy:2-alpine AS caddy
COPY infra/Caddyfile /etc/caddy/Caddyfile
COPY --from=ui /app/apps/frontend/admin-ui/dist /srv/admin
COPY --from=ui /app/apps/frontend/refund-chat/dist /srv/chat
