# MCP server for a self-hosted DiceCloud. The build context is the docker/ directory, because the
# server reuses the library sync's DDP client:
#   docker build -f docker/mcp/Dockerfile -t dicecloud-mcp docker
FROM node:22-alpine

ENV NODE_ENV=production PORT=8080
WORKDIR /app/mcp

COPY mcp/package.json mcp/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY library-sync/src/ddp.mjs /app/library-sync/src/ddp.mjs
COPY mcp/src ./src

USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1
ENTRYPOINT ["node", "src/server.mjs"]
