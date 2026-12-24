#!/bin/sh
# Safe launcher for tilori-agy bundled scripts (mcp | hook | cli).
# Resolves its own path, moves to / so a project cwd cannot inject bunfig/.env,
# and runs the bundled JS with Bun (>= 1.2) or Node (>= 22.18).
set -u

case "$0" in
  /*) self=$0 ;;
  *) self="${PWD:-}/$0" ;;
esac
case "$self" in
  /*) ;;
  *) echo "tilori-agy: cannot resolve script path ($0)" >&2; exit 127 ;;
esac

here=$(cd "${self%/*}" 2>/dev/null && pwd -P) || { echo "tilori-agy: cannot resolve bin dir" >&2; exit 127; }
plugin_root=$(cd "$here/.." 2>/dev/null && pwd -P) || { echo "tilori-agy: cannot resolve plugin root" >&2; exit 127; }
cd / || exit 127

export PLUGIN_ROOT="$plugin_root"

mode="${1:-}"
[ -n "$mode" ] && shift

case "$mode" in
  mcp) script="$here/tilori-mcp.js" ;;
  hook) script="$here/tilori-hooks.js" ;;
  cli) script="$here/tilori-agy.js" ;;
  *)
    echo "tilori-agy: usage: run.sh <mcp|hook|cli> [args...]" >&2
    exit 2
    ;;
esac

find_bin() {
  name=$1
  old_ifs=$IFS
  IFS=:
  for d in ${PATH:-}; do
    case "$d" in
      /*)
        if [ -f "$d/$name" ] && [ -x "$d/$name" ]; then
          IFS=$old_ifs
          printf '%s\n' "$d/$name"
          return 0
        fi
        ;;
    esac
  done
  IFS=$old_ifs
  return 1
}

bun_bin=$(find_bin bun || true)
if [ -z "$bun_bin" ] && [ -n "${BUN_INSTALL:-}" ] && [ -x "$BUN_INSTALL/bin/bun" ]; then
  bun_bin="$BUN_INSTALL/bin/bun"
fi
if [ -z "$bun_bin" ] && [ -x "${HOME:-}/.bun/bin/bun" ]; then
  bun_bin="$HOME/.bun/bin/bun"
fi

if [ -n "$bun_bin" ]; then
  exec "$bun_bin" --no-env-file --config=/dev/null "$script" "$@"
fi

node_bin=$(find_bin node || true)
if [ -n "$node_bin" ]; then
  NODE_OPTIONS=
  NODE_PATH=
  export NODE_OPTIONS NODE_PATH
  exec "$node_bin" "$script" "$@"
fi

if [ "$mode" = "hook" ]; then
  echo '{}'
  exit 0
fi
echo "tilori-agy: requires Bun >= 1.2 or Node >= 22.18 on PATH" >&2
exit 127
