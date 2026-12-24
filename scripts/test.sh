#!/bin/sh
# Runs the tests under a fresh temp HOME and TMPDIR with TILORI_* unset, so
# nothing can reach the real ~/.config/tilori or override test config.
# tests/setup.ts refuses to run otherwise.
set -eu
cd "$(dirname "$0")/.."
BUN="${BUN:-$(command -v bun || echo "$HOME/.bun/bin/bun")}"
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
chmod 700 "$t"
mkdir "$t/home"
env \
  -u TILORI_AGENT \
  -u TILORI_AGY_BIN \
  -u TILORI_ALLOW_LOCALHOST \
  -u TILORI_HOME \
  -u TILORI_MARKET_URL \
  -u TILORI_MCP_URL \
  -u TILORI_PLUGIN_KEY \
  -u TILORI_PLUGIN_MANIFEST \
  -u TILORI_PLUGIN_VERSION \
  -u TILORI_ROUTER_CHECK_MS \
  -u TILORI_SOCKET \
  -u TILORI_URL \
  HOME="$t/home" TMPDIR="$t" PATH="$(dirname "$BUN"):$PATH" "$BUN" test tests/ "$@"
