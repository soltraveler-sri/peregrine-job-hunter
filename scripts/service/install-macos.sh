#!/usr/bin/env bash
# Install Peregrine as a macOS LaunchAgent: the dashboard and the scheduler
# start at login and restart if they stop. Logs: ~/Library/Logs/peregrine*.log
# Usage: scripts/service/install-macos.sh   (PORT=3100 to use another port)
set -euo pipefail
source "$(dirname "$0")/common.sh"

[ "$(uname -s)" = "Darwin" ] || die "this installer is for macOS; on Linux use install-linux.sh"
LABEL="com.peregrine.app"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

# macOS privacy protection (TCC) can stop a LaunchAgent from reading these
# folders, and grants can reset on OS or app updates; the service then fails
# to start or loses access later. Warn, do not refuse.
case "$REPO/" in
  "$HOME/Documents/"*|"$HOME/Desktop/"*|"$HOME/Downloads/"*|"$HOME/Library/Mobile Documents/"*)
    echo "warning: $REPO is inside a folder macOS privacy protection guards (Documents, Desktop, Downloads or iCloud Drive)." >&2
    echo "warning: a background service may be blocked from reading it. If the service fails to start, move the repo to e.g. ~/code and reinstall." >&2
    ;;
esac

preflight
resolve_node
resolve_claude
build

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
RENDER_LABEL="$LABEL" RENDER_NODE="$NODE" RENDER_REPO="$REPO" RENDER_PATH="$(service_path)" \
RENDER_HOME="$HOME" RENDER_PORT="$PORT" \
  "$NODE" "$REPO/scripts/service/render-template.mjs" "$REPO/scripts/service/com.peregrine.app.plist.template" "$PLIST"
plutil -lint "$PLIST" >/dev/null || die "the rendered plist is invalid: $PLIST"

say "Loading $LABEL"
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
launchctl bootstrap "$DOMAIN" "$PLIST"
launchctl enable "$DOMAIN/$LABEL"
launchctl kickstart -k "$DOMAIN/$LABEL" >/dev/null 2>&1 || true

if wait_for_dashboard; then
  say "Installed. Status: launchctl print $DOMAIN/$LABEL | head"
  say "Logs: tail -f ~/Library/Logs/peregrine.log ~/Library/Logs/peregrine.err.log"
else
  die "the service is loaded but the dashboard did not answer; check ~/Library/Logs/peregrine.err.log"
fi
