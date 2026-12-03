# Production image of the web app. Build from the repository root:
#   docker build -f deploy/web.Dockerfile \
#     --build-arg NEXT_PUBLIC_API_URL=https://<api host> \
#     --build-arg API_INTERNAL_URL=http://api:3001 .
# Both addresses are fixed when the image is built (Next.js inlines
# NEXT_PUBLIC_* into the browser code and writes the /api/v1 rewrite target into
# the build), so a change of domain needs a new build. Neither is a secret.
FROM node:24.23.0-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143 AS base
ENV TZ=UTC NEXT_TELEMETRY_DISABLED=1
WORKDIR /app

FROM base AS manifests
COPY package.json package-lock.json ./
COPY packages/api/package.json packages/api/
COPY packages/web/package.json packages/web/
COPY packages/mobile/package.json packages/mobile/

FROM manifests AS deps
RUN npm ci --workspace=packages/web --no-audit --no-fund \
 && mkdir -p packages/web/node_modules

FROM manifests AS prod-deps
RUN npm ci --workspace=packages/web --omit=dev --no-audit --no-fund \
 && mkdir -p packages/web/node_modules

FROM deps AS build
ARG NEXT_PUBLIC_API_URL
ARG API_INTERNAL_URL
# packages/web/.env.production is not copied (see the .dockerignore file), so
# the build arguments are the only source of these addresses.
RUN case "$NEXT_PUBLIC_API_URL" in \
      https://*/|https://*/api/v1) echo "NEXT_PUBLIC_API_URL: no trailing slash and no /api/v1" >&2; exit 1 ;; \
      https://?*) ;; \
      *) echo "NEXT_PUBLIC_API_URL must be the https address of the API" >&2; exit 1 ;; \
    esac
COPY packages/web packages/web
RUN NODE_ENV=production \
    NEXT_PUBLIC_API_URL="$NEXT_PUBLIC_API_URL" API_INTERNAL_URL="$API_INTERNAL_URL" \
    npm run build --workspace=packages/web \
 && rm -rf packages/web/.next/cache

FROM base AS runtime
ENV NODE_ENV=production
# `next start` reads the rewrites from the build, but it loads next.config.js
# again: the same addresses keep the two the same.
ARG NEXT_PUBLIC_API_URL
ARG API_INTERNAL_URL
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL API_INTERNAL_URL=$API_INTERNAL_URL
COPY --from=prod-deps /app/node_modules node_modules
COPY --from=prod-deps /app/packages/web/node_modules packages/web/node_modules
COPY --from=build /app/packages/web/.next packages/web/.next
COPY packages/web/package.json packages/web/next.config.js packages/web/api-proxy-target.js packages/web/
USER node
WORKDIR /app/packages/web
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/login').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "node_modules/next/dist/bin/next", "start", "-p", "3000"]
