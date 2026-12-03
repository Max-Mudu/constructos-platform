# Production image of the API. Build from the repository root:
#   docker build -f deploy/api.Dockerfile --target runtime .
# Targets: runtime (the API server) and migrate (Prisma CLI, used only by the
# migration step of deploy/deploy.sh). Nothing secret is needed at build time.
#
# The base image is pinned by version and digest. Node 24 is the version CI uses.
FROM node:24.23.0-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143 AS base
# Prisma's engines load the system OpenSSL.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV TZ=UTC CHECKPOINT_DISABLE=1
WORKDIR /app

FROM base AS manifests
# npm ci checks the lockfile against every workspace manifest.
COPY package.json package-lock.json ./
COPY packages/api/package.json packages/api/
COPY packages/web/package.json packages/web/
COPY packages/mobile/package.json packages/mobile/

FROM manifests AS deps
ENV PRISMA_SKIP_POSTINSTALL_GENERATE=1
RUN npm ci --workspace=packages/api --no-audit --no-fund \
 && mkdir -p packages/api/node_modules

FROM manifests AS prod-deps
ENV PRISMA_SKIP_POSTINSTALL_GENERATE=1
RUN npm ci --workspace=packages/api --omit=dev --no-audit --no-fund \
 && mkdir -p packages/api/node_modules

FROM deps AS build
COPY packages/api packages/api
RUN npm run build --workspace=packages/api

FROM base AS migrate
COPY --from=deps /app/node_modules node_modules
COPY packages/api/package.json packages/api/package.json
COPY packages/api/prisma/schema.prisma packages/api/prisma/schema.prisma
COPY packages/api/prisma/migrations packages/api/prisma/migrations
COPY deploy/migrate.js deploy/migrate.js
COPY deploy/db deploy/db
USER node
WORKDIR /app/packages/api
ENTRYPOINT ["node", "/app/deploy/migrate.js"]

FROM base AS runtime
ENV NODE_ENV=production PORT=3001
COPY --from=prod-deps /app/node_modules node_modules
COPY --from=prod-deps /app/packages/api/node_modules packages/api/node_modules
# The generated Prisma client (and its query engine) is not part of npm ci.
COPY --from=build /app/node_modules/.prisma node_modules/.prisma
COPY --from=build /app/packages/api/dist packages/api/dist
COPY packages/api/package.json packages/api/package.json
# Migration names only, for deploy/check-schema.js.
COPY packages/api/prisma/migrations packages/api/prisma/migrations
COPY deploy/check-schema.js packages/api/check-schema.js
USER node
WORKDIR /app/packages/api
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# Migrations are a separate deploy step: the server never runs them.
CMD ["node", "dist/server.js"]
