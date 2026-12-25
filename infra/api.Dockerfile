# Build from the repository root: docker build -f infra/api.Dockerfile .
FROM node:26-bookworm-slim AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci -w @treasury/api --include=dev --ignore-scripts
COPY apps/api apps/api
RUN npm run generate -w @treasury/api && npm run build -w @treasury/api

FROM node:26-bookworm-slim AS deps
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci -w @treasury/api --omit=dev --ignore-scripts

# One-off job, run before each release. Separate, so the running API holds no migration tooling.
FROM build AS migrate
WORKDIR /repo/apps/api
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/* \
 && node /repo/node_modules/@prisma/engines/scripts/postinstall.js
USER node
CMD ["npx", "prisma", "migrate", "deploy"]

FROM node:26-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /repo/apps/api
COPY --from=deps /repo/node_modules /repo/node_modules
COPY --from=build /repo/apps/api/dist ./dist
COPY apps/api/package.json ./
USER node
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=3s --start-period=15s CMD ["node", "-e", "fetch('http://127.0.0.1:4000/api/v1/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/main.js"]
