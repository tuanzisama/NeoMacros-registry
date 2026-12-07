# syntax=docker/dockerfile:1
# Multi-stage build (docs/registry-design.md §12). Runtime floor: node >=22.12
# (native require(esm)); jest's node>=24.9 requirement is CI-only.

FROM node:22-alpine AS builder
WORKDIR /app
RUN npm install -g pnpm@12.25.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY tsconfig.json tsconfig.build.json eslint.config.mjs ./
COPY src ./src
COPY test ./test
RUN pnpm install --frozen-lockfile
RUN pnpm build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
RUN npm install -g pnpm@12.25.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod
COPY --from=builder /app/dist ./dist
COPY docker-entrypoint.sh ./
RUN chmod +x docker-entrypoint.sh
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/health" || exit 1
ENTRYPOINT ["./docker-entrypoint.sh"]
