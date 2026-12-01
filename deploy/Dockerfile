# syntax=docker/dockerfile:1
#
# The API image (OPS-01), built from the repository root:
#   docker build -f deploy/Dockerfile .
# It lives here rather than at the root so no host switches to building it
# on its own before go-live. Three stages:
#   build    installs everything, generates the Prisma client, builds
#   migrate  `--target migrate`: runs `prisma migrate deploy` once per
#            release, before the new API starts
#   runtime  (default) production dependencies and the build only
#
# Configuration comes from the environment at run time: no .env file is
# copied in (.dockerignore), and none is read in production.

FROM node:24-slim AS build
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM build AS migrate
ENV NODE_ENV=production
CMD ["npx", "prisma", "migrate", "deploy"]

FROM node:24-slim AS runtime
WORKDIR /app
# The server runs in UTC; business days are computed in Africa/Lagos
# explicitly (src/common/business-day.ts).
ENV NODE_ENV=production TZ=UTC
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
RUN npm prune --omit=dev --no-audit --no-fund
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma ./prisma
# Uploads are written here until object storage (INF-01).
RUN mkdir -p uploads && chown node:node uploads
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/store/v1/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
