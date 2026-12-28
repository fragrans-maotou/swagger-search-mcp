FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    MCP_TRANSPORT=http \
    MCP_HTTP_HOST=0.0.0.0 \
    MCP_HTTP_PORT=3000 \
    SWAGGER_DISABLE_PERSIST=true \
    SWAGGER_CACHE_DIR=/app/cache

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev && npm cache clean --force

COPY run.js ./
COPY src ./src
RUN mkdir -p /app/cache

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

CMD ["node", "run.js", "--http"]
