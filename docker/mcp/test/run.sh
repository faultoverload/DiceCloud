#!/usr/bin/env bash
# End-to-end test of the MCP server: starts a DiceCloud image next to a throwaway MongoDB, two
# MCP containers (one read-only) on a private network, and runs e2e.mjs against them.
# Everything it starts is removed on exit. It never touches an existing DiceCloud instance.
#
#   docker/mcp/test/run.sh <dicecloud image> <mcp image>
#
# Needs docker and Node 22+, with `npm ci` done in docker/mcp. The DiceCloud image has to contain
# the actions.runHeadless and libraryNodes.searchHeadless methods (this branch or later).
set -euo pipefail

APP_IMAGE=${1:?usage: run.sh <dicecloud image> <mcp image>}
MCP_IMAGE=${2:?usage: run.sh <dicecloud image> <mcp image>}
HERE=$(cd "$(dirname "$0")" && pwd)
ID=dc-mcp-e2e-$$
NET=$ID
DB=$ID-db
APP=$ID-app
MCP=$ID-mcp
MCP_RO=$ID-mcp-ro
STATE=$(mktemp)
TOKEN=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    for c in "$APP" "$MCP" "$MCP_RO"; do
      echo "---- $c log (last 40 lines)"
      docker logs --tail 40 "$c" 2>&1 || true
    done
  fi
  docker rm -f "$MCP" "$MCP_RO" "$APP" "$DB" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -f "$STATE"
  exit "$status"
}
trap cleanup EXIT

wait_for() {  # url, what, seconds
  for i in $(seq 1 "$3"); do
    if [ "$(curl -s -o /dev/null -w '%{http_code}' "$1" || true)" = "200" ]; then return 0; fi
    sleep 2
  done
  echo "$2 did not answer HTTP 200 within $(( $3 * 2 ))s" >&2
  return 1
}

docker network create "$NET" >/dev/null
docker run -d --name "$DB" --network "$NET" mongo:7 >/dev/null
docker run -d --name "$APP" --network "$NET" -p 127.0.0.1::3000 \
  -e ROOT_URL=http://localhost:3000 \
  -e PORT=3000 \
  -e MONGO_URL="mongodb://$DB:27017/meteor" \
  -e METEOR_SETTINGS='{"public":{"environment":"production","disablePatreon":true}}' \
  "$APP_IMAGE" >/dev/null
APP_PORT=$(docker port "$APP" 3000/tcp | head -1 | sed 's/.*://')
echo "waiting for DiceCloud on port $APP_PORT"
wait_for "http://127.0.0.1:$APP_PORT/" DiceCloud 90

node "$HERE/e2e.mjs" prepare "ws://127.0.0.1:$APP_PORT/websocket" "$STATE"
BOT_USER=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).bot.username)' "$STATE")
BOT_PASS=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).bot.password)' "$STATE")

start_mcp() {  # name, extra env...
  local name=$1; shift
  docker run -d --name "$name" --network "$NET" -p 127.0.0.1::8080 \
    -e DICECLOUD_URL="http://$APP:3000" \
    -e DICECLOUD_USERNAME="$BOT_USER" \
    -e DICECLOUD_PASSWORD="$BOT_PASS" \
    -e MCP_TOKEN="$TOKEN" \
    "$@" "$MCP_IMAGE" >/dev/null
}
start_mcp "$MCP"
start_mcp "$MCP_RO" -e MCP_READ_ONLY=true
MCP_PORT=$(docker port "$MCP" 8080/tcp | head -1 | sed 's/.*://')
MCP_RO_PORT=$(docker port "$MCP_RO" 8080/tcp | head -1 | sed 's/.*://')
echo "waiting for the MCP servers on ports $MCP_PORT and $MCP_RO_PORT"
wait_for "http://127.0.0.1:$MCP_PORT/healthz" "MCP server" 30
wait_for "http://127.0.0.1:$MCP_RO_PORT/healthz" "read-only MCP server" 30

# The image's own health check uses the same endpoint
for i in $(seq 1 30); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' "$MCP")" = healthy ] && break
  [ "$i" = 30 ] && { echo "the MCP container never reported healthy" >&2; exit 1; }
  sleep 2
done
echo "PASS the MCP container reports healthy"

# Secrets must never reach the log
if docker logs "$MCP" 2>&1 | grep -qF -e "$BOT_PASS" -e "$TOKEN"; then
  echo "FAIL a secret appears in the MCP log" >&2
  exit 1
fi

MCP_URL="http://127.0.0.1:$MCP_PORT" MCP_READONLY_URL="http://127.0.0.1:$MCP_RO_PORT" MCP_TOKEN="$TOKEN" \
  node "$HERE/e2e.mjs" check "$STATE"

if docker logs "$MCP" 2>&1 | grep -qF -e "$BOT_PASS" -e "$TOKEN"; then
  echo "FAIL a secret appears in the MCP log" >&2
  exit 1
fi
echo "PASS no secret in the MCP log"
