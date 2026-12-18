# The long-running relay (HTTP + WebSocket tunnel) as a container, for Cloud Run.
# Build context: the repository root (the relay needs the workspace package @principia/protocol).
#   gcloud builds submit --config packages/relay/deploy/cloudbuild.yaml --ignore-file packages/relay/deploy/.gcloudignore .
# No secrets in the image: DATABASE_URL (and EXPO_ACCESS_TOKEN, CRON_SECRET when used) come from Secret Manager at run time.
FROM node:22-slim AS build
WORKDIR /src
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter @principia/relay... \
 && pnpm --filter @principia/relay bundle:server

FROM node:22-slim
ENV NODE_ENV=production NODE_NO_WARNINGS=1 HOST=0.0.0.0 PORT=8080 RELAY_TRUST_PROXY=1
WORKDIR /app
COPY --from=build /src/packages/relay/.container/relay.mjs ./relay.mjs
USER node
EXPOSE 8080
CMD ["node", "relay.mjs"]
