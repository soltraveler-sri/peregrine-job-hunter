#!/usr/bin/env bash
# Install Peregrine as a systemd --user service: the dashboard and the
# scheduler start with your user session and restart on failure.
# Logs: journalctl --user -u peregrine -f
# Usage: scripts/service/install-linux.sh   (PORT=3100 to use another port)
set -euo pipefail
source "$(dirname "$0")/common.sh"

[ "$(uname -s)" = "Linux" ] || die "this installer is for Linux; on macOS use install-macos.sh"
command -v systemctl >/dev/null || die "systemctl not found; run \`npm run local\` in a terminal or tmux instead"
UNIT="peregrine.service"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

preflight
resolve_node
resolve_claude
build

mkdir -p "$UNIT_DIR"
RENDER_NODE="$NODE" RENDER_REPO="$REPO" RENDER_PATH="$(service_path)" RENDER_PORT="$PORT" \
  "$NODE" "$REPO/scripts/service/render-template.mjs" "$REPO/scripts/service/peregrine.service.template" "$UNIT_DIR/$UNIT"

systemctl --user daemon-reload
systemctl --user enable --now "$UNIT"
systemctl --user restart "$UNIT"

if wait_for_dashboard; then
  say "Installed. Status: systemctl --user status peregrine"
  say "Logs: journalctl --user -u peregrine -f"
  say "To keep it running while you are logged out: loginctl enable-linger $USER"
else
  die "the service started but the dashboard did not answer; check: journalctl --user -u peregrine -n 100"
fi
