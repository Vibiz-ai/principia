# The long-running relay (HTTP + WebSocket tunnel) as a container, for Cloud Run. It also serves the web client at `/`
# (packages/web/dist, RELAY_WEB_DIR), so a browser with no Tailscale reaches principiad through the E2E tunnel.
# Build context: the repository root (the relay needs @principia/protocol; the web client needs @principia/link).
#   gcloud builds submit --config packages/relay/deploy/cloudbuild.yaml --ignore-file packages/relay/deploy/.gcloudignore .
# No secrets in the image: DATABASE_URL (and EXPO_ACCESS_TOKEN, CRON_SECRET when used) come from Secret Manager at run time.
FROM node:22-slim AS build
WORKDIR /src
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter @principia/relay... --filter @principia/web... \
 && pnpm --filter @principia/relay build

FROM node:22-slim
ENV NODE_ENV=production NODE_NO_WARNINGS=1 HOST=0.0.0.0 PORT=8080 RELAY_TRUST_PROXY=1 RELAY_WEB_DIR=/app/web
WORKDIR /app
COPY --from=build /src/packages/relay/.container/relay.mjs ./relay.mjs
COPY --from=build /src/packages/relay/.container/web ./web
USER node
EXPOSE 8080
CMD ["node", "relay.mjs"]
