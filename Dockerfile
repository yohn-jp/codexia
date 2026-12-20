# syntax=docker/dockerfile:1.7
ARG NODE_IMAGE=docker.io/library/node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
ARG PROFILE=core

FROM ${NODE_IMAGE} AS pnpm-base
ENV CI=true \
    CODEXIA_PNPM_STORE_DIR=/pnpm/store
WORKDIR /opt/codexia
COPY package.json ./
RUN npm install --global --no-audit --no-fund "$(node -p 'require("./package.json").packageManager')" \
 && pnpm --version

FROM pnpm-base AS source
ARG PROFILE
COPY . ./
# pnpm selects the transitive closure of this profile, rather than fetching
# every importer in the monorepo. The shared local store is disposable;
# frozen install retrieves any missing packages after cache eviction.
RUN --mount=type=cache,id=codexia-pnpm-store,target=/pnpm/store,sharing=locked \
    pnpm --filter "@codexia/profile-${PROFILE}..." --filter '@codexia/app...' --fail-if-no-match install \
      --prefer-offline --frozen-lockfile --store-dir=/pnpm/store --package-import-method=copy

FROM source AS build
ARG PROFILE
ENV CODEXIA_PROFILE=${PROFILE}
RUN --mount=type=cache,id=codexia-pnpm-store,target=/pnpm/store,sharing=locked \
    node scripts/build/packaging/profile-package.mjs --profile "${PROFILE}" --out /runtime

FROM ${NODE_IMAGE} AS runtime
ARG PROFILE
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    CODEXIA_BUILD_PROFILE=${PROFILE} \
    CODEXIA_BUILD_MODULE_PROFILE_PATH=/app/generated/server.mjs \
    CODEXIA_BUILD_DATA_DIR=/data \
    HOME=/data \
    TMPDIR=/tmp
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates tini \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data \
 && chown node:node /data
WORKDIR /app
COPY --chown=node:node --from=build /runtime/ ./
COPY --chown=node:node deploy/backend/start.sh /app/start.sh

USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/health/ready', {signal: AbortSignal.timeout(3000)}).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/bin/sh", "/app/start.sh"]
