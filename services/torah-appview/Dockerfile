FROM node:24.22.2-alpine3.24

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

WORKDIR /app
COPY . .
RUN corepack enable && corepack install

ENV PUPPETEER_SKIP_DOWNLOAD=true
RUN pnpm install --frozen-lockfile
RUN pnpm run build:tooling --force
RUN pnpm --recursive --stream --workspace-concurrency=1 --config.include-workspace-root=false --filter 'torah-appview-service...' run build

WORKDIR /app/services/torah-appview
ENV NODE_ENV=production
EXPOSE 2584
CMD ["node", "--enable-source-maps", "dist/index.js"]
