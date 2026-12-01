# Dedicated Render Workflow image. The repository root is the build context.
FROM node:22.23.5-bookworm-slim AS build-deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY prisma/schema.prisma ./prisma/schema.prisma
COPY prisma.config.ts ./prisma.config.ts
COPY src/server/migration-target-guard.ts ./src/server/migration-target-guard.ts
COPY src/server/workers/database-identity-guard.ts ./src/server/workers/database-identity-guard.ts
RUN npm ci

FROM build-deps AS builder
COPY . .
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 CLIPFORGE_CONTAINER_BUILD=true
RUN npm run build

FROM node:22.23.5-bookworm-slim AS workflow-runtime-deps
WORKDIR /app
COPY docker/render-workflow-runtime/package.json docker/render-workflow-runtime/package-lock.json ./
RUN npm ci --omit=dev --omit=peer --ignore-scripts

FROM node:22.23.5-bookworm-slim AS runtime-base
ENV NODE_ENV=production \
    CLIPFORGE_DEPLOYMENT_ENV=production \
    CLIPFORGE_STORAGE_PROVIDER=s3 \
    TMPDIR=/tmp/clipforge
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /tmp/clipforge \
    && chown node:node /tmp/clipforge
STOPSIGNAL SIGTERM

# Render Workflow task image. It includes ffprobe but intentionally removes ffmpeg.
FROM runtime-base AS render-workflow-media-verification
COPY --from=workflow-runtime-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=workflow-runtime-deps --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/src ./src
COPY --from=builder --chown=node:node /app/scripts ./scripts
COPY --from=builder --chown=node:node /app/tsconfig.json ./tsconfig.json
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && rm /usr/bin/ffmpeg \
    && command -v ffprobe >/dev/null \
    && ! command -v ffmpeg >/dev/null
USER node
RUN ffprobe -version >/dev/null
CMD ["node", "--import", "tsx", "scripts/render-media-verification-workflow.ts"]
