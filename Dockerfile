# GIX Santé : une seule image = API + application web, à héberger sur le serveur de l'entreprise.
# Construire :  docker build -t gix-sante .
# Lancer :      docker compose up -d   (voir docker-compose.yml et .env.example)
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/ai/package.json packages/ai/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && npm run typecheck && npm test

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8787 GIX_WEB_DIR=/app/apps/web/dist \
    GIX_DATA_FILE=/data/gix-store.json GIX_VAULT_FILE=/data/gix-vault.json \
    NODE_OPTIONS=--max-old-space-size=512
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/core ./packages/core
COPY --from=build /app/packages/ai ./packages/ai
COPY --from=build /app/api/_lib ./api/_lib
COPY --from=build /app/apps/api/package.json ./apps/api/
COPY --from=build /app/apps/api/src ./apps/api/src
COPY --from=build /app/apps/web/dist ./apps/web/dist
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8787/api/health >/dev/null || exit 1
CMD ["node", "--import", "tsx", "apps/api/src/server.ts"]
