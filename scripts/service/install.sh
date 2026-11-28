#!/usr/bin/env bash
# Install the background service for this platform (npm run service:install).
set -euo pipefail
case "$(uname -s)" in
  Darwin) exec "$(dirname "$0")/install-macos.sh" "$@" ;;
  Linux) exec "$(dirname "$0")/install-linux.sh" "$@" ;;
  *) echo "No service installer for $(uname -s). Run \`npm run local\` in a terminal or tmux instead." >&2; exit 1 ;;
esac
