# Stage 1: Build the House Control web UI (PWA)
FROM node:22-alpine AS web-build
WORKDIR /build/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# Stage 2: Production Node.js bridge + static PWA server
FROM node:22-alpine
WORKDIR /app

ENV NODE_ENV=production \
    PORT=8099 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    STATIC_DIR=/app/public

COPY bridge/package.json bridge/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY bridge/src ./src
COPY --from=web-build /build/web/dist ./public

RUN mkdir -p /data && chown -R node:node /data /app
USER node

EXPOSE 8099
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8099) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/index.js"]
