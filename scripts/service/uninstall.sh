#!/usr/bin/env bash
# Remove the background service for this platform (npm run service:uninstall).
set -euo pipefail
case "$(uname -s)" in
  Darwin) exec "$(dirname "$0")/uninstall-macos.sh" "$@" ;;
  Linux) exec "$(dirname "$0")/uninstall-linux.sh" "$@" ;;
  *) echo "No service installed by Peregrine on $(uname -s)." >&2; exit 1 ;;
esac
