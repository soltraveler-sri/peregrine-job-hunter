#!/usr/bin/env bash
# Stop and remove the Peregrine systemd --user service.
set -euo pipefail
UNIT="peregrine.service"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
systemctl --user disable --now "$UNIT" 2>/dev/null || true
rm -f "$UNIT_DIR/$UNIT"
systemctl --user daemon-reload 2>/dev/null || true
echo "==> Removed $UNIT."
