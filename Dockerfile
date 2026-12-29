# syntax=docker/dockerfile:1

FROM node:20-alpine AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.33.0 --activate

# Install dependencies using workspace manifests for optimal layer caching
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/cli/package.json ./packages/cli/
COPY apps/api/package.json ./apps/api/
COPY apps/web/package.json ./apps/web/

RUN pnpm install --frozen-lockfile

# Copy workspace source and build CLI (workspace dep), API, and Web dashboard
COPY packages/cli ./packages/cli
COPY apps/api ./apps/api
COPY apps/web ./apps/web

RUN pnpm --filter testpulse run build \
  && pnpm --filter @testpulse/api run build \
  && pnpm --filter @testpulse/web run build

# Strip devDependencies before copying into the runtime image
RUN pnpm prune --prod

FROM node:20-alpine AS runner
WORKDIR /app

RUN apk add --no-cache git ca-certificates

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3001
ENV STATIC_DIR=/app/apps/web/dist

COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages/cli/package.json ./packages/cli/package.json
COPY --from=builder --chown=node:node /app/packages/cli/dist ./packages/cli/dist
COPY --from=builder --chown=node:node /app/packages/cli/node_modules ./packages/cli/node_modules
COPY --from=builder --chown=node:node /app/apps/api/package.json ./apps/api/package.json
COPY --from=builder --chown=node:node /app/apps/api/dist ./apps/api/dist
COPY --from=builder --chown=node:node /app/apps/api/drizzle ./apps/api/drizzle
COPY --from=builder --chown=node:node /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=builder --chown=node:node /app/apps/web/dist ./apps/web/dist

USER node
WORKDIR /app/apps/api

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
