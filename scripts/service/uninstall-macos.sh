#!/usr/bin/env bash
# Stop and remove the Peregrine LaunchAgent. Logs in ~/Library/Logs are kept.
set -euo pipefail
LABEL="com.peregrine.app"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$PLIST"
echo "==> Removed $LABEL. Logs remain in ~/Library/Logs/peregrine*.log (delete them if you like)."
