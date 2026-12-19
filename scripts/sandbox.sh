#!/usr/bin/env bash
# Run an isolated Ground Control (own config, state, process table, Caddy and API port)
# against a fake ~/projects folder built from fixtures/. Never touches your real
# install, and never installs a login service: GROUNDCONTROL_STATE_DIR makes
# `gctl core start` use pidfile mode.
#
#   scripts/sandbox.sh up      # build the fake projects and start core on :7790
#   scripts/sandbox.sh env     # print exports so `groundcontrol`/`groundcontrol-mcp` talk to the sandbox
#   scripts/sandbox.sh restart # restart the sandbox core (dev servers keep running)
#   scripts/sandbox.sh down    # stop core, every dev server and Caddy; delete the sandbox
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
SB="${GROUNDCONTROL_SANDBOX:-/tmp/gcs}"
API_PORT="${GROUNDCONTROL_SANDBOX_PORT:-7790}"
N=$((API_PORT - 7790))                       # offset so several sandboxes can run side by side
HTTP_PORT=$((8190 + N)); HTTPS_PORT=$((8543 + N)); ADMIN="localhost:$((2090 + N))"
RANGE_LO=$((4400 + N * 100)); RANGE_HI=$((RANGE_LO + 99))
export GROUNDCONTROL_CONFIG_DIR="$SB/cfg" GROUNDCONTROL_STATE_DIR="$SB/state" GROUNDCONTROL_SERVICE=pidfile \
  GROUNDCONTROL_CADDY_ADMIN="$ADMIN" GROUNDCONTROL_API_PORT="$API_PORT"
GROUNDCONTROL=(node "$REPO/packages/cli/dist/index.js")

mkpkg() { # dir name script [deps-json]
  mkdir -p "$1"
  printf '{\n  "name": "%s",\n  "private": true,\n  "scripts": { "dev": "%s" }%s\n}\n' "$2" "$3" "${4:+,
  \"dependencies\": $4}" > "$1/package.json"
}

up() {
  [ -d "$REPO/fixtures/e2e/vite-app/node_modules" ] || (cd "$REPO/fixtures/e2e/vite-app" && npm install --silent)
  [ -d "$REPO/fixtures/e2e/next-app/node_modules" ] || (cd "$REPO/fixtures/e2e/next-app" && npm install --silent)
  mkdir -p "$SB/cfg" "$SB/state"
  P="$SB/projects"
  if [ ! -d "$P" ]; then
    mkdir -p "$P"
    cp -R "$REPO/fixtures/e2e/vite-app" "$P/blog" && sed -i '' 's/"vite-app"/"blog"/' "$P/blog/package.json"
    mkdir -p "$P/shop" && cp -R "$REPO/fixtures/e2e/next-app/app" "$REPO/fixtures/e2e/next-app/package.json" "$P/shop/" \
      && mv "$P/shop" "$P/shop-tmp" && mkdir -p "$P/shop" && mv "$P/shop-tmp" "$P/shop/web" \
      && ln -s "$REPO/fixtures/e2e/next-app/node_modules" "$P/shop/web/node_modules" \
      && sed -i '' 's/"next-app"/"web"/' "$P/shop/web/package.json"
    for f in simple-server:api crasher:legacy-crm noisy-logger:analytics port-ignorer:old-portfolio host-checker:intranet; do
      src="${f%%:*}"; dst="${f##*:}"
      cp -R "$REPO/fixtures/$src" "$P/$dst" && sed -i '' "s/\"$src\"/\"$dst\"/" "$P/$dst/package.json"
    done
    # A monorepo with two apps (one slow to start).
    mkdir -p "$P/acme"
    printf '{ "name": "acme", "private": true, "workspaces": ["apps/*"] }\n' > "$P/acme/package.json"
    cp -R "$REPO/fixtures/slow-starter" "$P/acme/apps-web-tmp"; mkdir -p "$P/acme/apps"; mv "$P/acme/apps-web-tmp" "$P/acme/apps/web"
    sed -i '' 's/"slow-starter"/"@acme\/web"/' "$P/acme/apps/web/package.json"
    cp -R "$REPO/fixtures/simple-server" "$P/acme/apps/docs" && sed -i '' 's/"simple-server"/"@acme\/docs"/' "$P/acme/apps/docs/package.json"
    # Needs `npm install` before it can run.
    mkpkg "$P/marketing-site" "marketing-site" "vite" '{ "vite": "8.4.4" }'
    # Not runnable: a library.
    mkdir -p "$P/utils" && printf '{ "name": "utils", "scripts": { "build": "tsc" } }\n' > "$P/utils/package.json"
  fi
  [ -f "$SB/cfg/config.yaml" ] || cat > "$SB/cfg/config.yaml" <<YAML
settings:
  scanRoots: ["$P"]
  apiPort: $API_PORT
  https: false
  proxyHttpPort: $HTTP_PORT
  proxyHttpsPort: $HTTPS_PORT
  portRange: [$RANGE_LO, $RANGE_HI]
  idle: { thresholdHours: 24, defaultPolicy: notify }
projects:
  intranet:
    groups: [work]
  api:
    groups: [work]
profiles:
  work:
    groups: [work]
    exclusive: true
YAML
  "${GROUNDCONTROL[@]}" core start
  echo "Sandbox dashboard: http://127.0.0.1:$API_PORT/   (projects via http://<id>.localhost:$HTTP_PORT)"
  echo "Projects folder:   $P"
  echo "CLI/MCP:           eval \"\$($0 env)\"   then: gctl ls --all"
}

restart() {
  "${GROUNDCONTROL[@]}" core restart
}

down() {
  [ -d "$SB/state" ] && "${GROUNDCONTROL[@]}" core stop --all || true
  rm -rf "$SB"
  echo "sandbox removed"
}

env_() {
  echo "export GROUNDCONTROL_CONFIG_DIR='$SB/cfg' GROUNDCONTROL_STATE_DIR='$SB/state' GROUNDCONTROL_SERVICE=pidfile GROUNDCONTROL_CADDY_ADMIN='$ADMIN' GROUNDCONTROL_API_PORT='$API_PORT'"
}

case "${1:-}" in
  up) up ;;
  restart) restart ;;
  down) down ;;
  env) env_ ;;
  *) echo "usage: $0 up|restart|down|env" >&2; exit 1 ;;
esac
