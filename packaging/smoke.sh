#!/usr/bin/env bash
# Install a packed groundcontrol tarball into a throwaway prefix and check that the bins
# run: `gctl --version` matches the package, and `groundcontrol-mcp` answers an MCP
# initialize + tools/list over stdio. Starts no core and touches no real config.
#
#   packaging/smoke.sh out/selucus-groundcontrol-0.1.0.tgz
set -euo pipefail
TGZ="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
export HOME="$T/home" GROUNDCONTROL_CONFIG_DIR="$T/cfg" GROUNDCONTROL_STATE_DIR="$T/state" npm_config_cache="$T/npm-cache"
mkdir -p "$HOME"

npm install --global --prefix "$T/prefix" --no-fund --no-audit "$TGZ"
want="$(tar -xOzf "$TGZ" package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version')"
for bin in groundcontrol gctl; do
  got="$("$T/prefix/bin/$bin" --version)"
  [ "$got" = "$want" ] || { echo "✗ $bin --version printed '$got', expected $want" >&2; exit 1; }
  echo "✓ $bin --version: $got"
done

# The MCP server needs a token to exist (it never needs core for tools/list).
mkdir -p "$GROUNDCONTROL_CONFIG_DIR" && echo smoke-token > "$GROUNDCONTROL_CONFIG_DIR/token"
out="$(
  {
    printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}'
    printf '%s\n' '{"jsonrpc":"2.0","method":"notifications/initialized"}'
    printf '%s\n' '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
    sleep 2
  } | "$T/prefix/bin/groundcontrol-mcp"
)"
echo "$out" | node -e '
  const msgs = require("fs").readFileSync(0, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const tools = msgs.find((m) => m.id === 2)?.result?.tools ?? [];
  if (!tools.length) { console.error("✗ groundcontrol-mcp returned no tools"); process.exit(1); }
  console.log(`✓ groundcontrol-mcp tools/list: ${tools.length} tools`);
'

# The native dependency loads (catches an install that skipped its build/prebuild step).
node -e '
  const D = require(process.argv[1]);
  new D(":memory:").prepare("select 1").get();
  console.log("✓ better-sqlite3 loads");
' "$T/prefix/lib/node_modules/@selucus/groundcontrol/node_modules/better-sqlite3"
