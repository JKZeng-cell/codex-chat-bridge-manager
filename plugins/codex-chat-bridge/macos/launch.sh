#!/bin/sh
# Invoked via /bin/sh so ZIP extraction does not need to preserve executable flags.
set -eu
umask 077
root=$(CDPATH= cd -- "$(/usr/bin/dirname "$0")/.." && pwd -P)
case "${HOME:-}" in
  /*) ;;
  *) printf '%s\n' 'HOME must be an absolute path.' >&2; exit 1 ;;
esac
PATH="${PATH:-/usr/bin:/bin}:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.volta/bin:$HOME/.dws/bin"
export PATH

supported() {
  [ -f "$1" ] && [ -x "$1" ] && "$1" -e 'const [major,minor]=process.versions.node.split(".").map(Number);process.exit(major>22 || (major===22 && minor>=12) ? 0 : 1)' >/dev/null 2>&1
}
node_bin=${CODEX_CHAT_BRIDGE_NODE:-}
if [ -n "$node_bin" ]; then
  case "$node_bin" in
    /*) supported "$node_bin" || node_bin="" ;;
    *) node_bin="" ;;
  esac
else
  for bin in "$(command -v node || true)" /opt/homebrew/bin/node /usr/local/bin/node \
    /opt/homebrew/opt/node@24/bin/node /usr/local/opt/node@24/bin/node \
    /opt/homebrew/opt/node@22/bin/node /usr/local/opt/node@22/bin/node \
    "$HOME/.volta/bin/node" "$HOME/.local/bin/node" "$HOME/.nvm/current/bin/node"; do
    case "$bin" in
      /*) if supported "$bin"; then node_bin=$bin; break; fi ;;
    esac
  done
fi
if [ -z "$node_bin" ]; then
  printf '%s\n' 'Codex Bridge needs Node.js >= 22.12. Install Node.js or set CODEX_CHAT_BRIDGE_NODE to its absolute path.' >&2
  exit 1
fi
PATH="${node_bin%/*}:$PATH"
case "${1:-serve}" in
  serve) exec "$node_bin" "$root/server.mjs" ;;
  status|doctor|release|upgrade) exec "$node_bin" "$root/lifecycle.mjs" "$@" ;;
  install)
    codex_bin=${CODEX_CHAT_BRIDGE_CODEX_BIN:-}
    if [ -z "$codex_bin" ]; then
      for bin in "$(command -v codex || true)" /Applications/Codex.app/Contents/Resources/codex \
        "$HOME/Applications/Codex.app/Contents/Resources/codex"; do
        case "$bin" in
          /*) if [ -f "$bin" ] && [ -x "$bin" ]; then codex_bin=$bin; break; fi ;;
        esac
      done
    fi
    case "$codex_bin" in
      /*) ;;
      *) printf '%s\n' 'Install Codex CLI or set CODEX_CHAT_BRIDGE_CODEX_BIN.' >&2; exit 1 ;;
    esac
    marketplace=$(CDPATH= cd -- "$root/../.." && pwd -P)
    [ -f "$marketplace/.agents/plugins/marketplace.json" ] || exit 1
    "$codex_bin" plugin marketplace add "$marketplace"
    exec "$codex_bin" plugin add codex-chat-bridge@codex-chat-bridge-local ;;
  *) printf '%s\n' 'Usage: launch.sh [install|serve|status|doctor|release|upgrade]' >&2; exit 2 ;;
esac
