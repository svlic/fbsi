# syntax=docker/dockerfile:1.7

FROM node:22-slim AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@latest --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json biome.json ./
RUN pnpm install --frozen-lockfile

COPY src ./src
RUN pnpm run build:web && pnpm run build:server
RUN cp src/web/index.html dist/web/index.html

FROM node:22-slim AS deps
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@latest --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile

FROM node:22-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=8787 \
    FBSI_HOME=/data \
    CHART_FONT_PATH=/app/src/assets/fonts/cjk.otf

RUN useradd --create-home --shell /usr/sbin/nologin researcher \
    && install -d -m 700 -o researcher -g researcher /data

COPY LICENSE NOTICE package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/src/assets/fonts/cjk.otf ./src/assets/fonts/cjk.otf

VOLUME ["/data"]
EXPOSE 8787

USER researcher

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server/main.js"]
