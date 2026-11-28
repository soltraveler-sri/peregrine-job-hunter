# Shared by the install scripts. Sourced, not run.

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# The value of KEY in .env.local, else .env (the order the app's dotenv loads
# them in), without quotes; empty when unset. Never prints anything else.
env_file_value() {
  local key="$1" file line value
  for file in "$REPO/.env.local" "$REPO/.env"; do
    [ -f "$file" ] || continue
    line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$key=" "$file" | tail -n 1 || true)"
    [ -n "$line" ] || continue
    value="${line#*=}"
    value="${value%%#*}"
    value="$(printf '%s' "$value" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/")"
    printf '%s' "$value"
    return 0
  done
}

# The dashboard port, resolved as the app and the doctor resolve it
# (src/cli/service.ts localPort): the shell's PORT, else PORT in .env.local,
# else 3000. The service unit is written with this value, so all three agree.
PORT="${PORT:-$(env_file_value PORT)}"
case "$PORT" in
  ''|*[!0-9]*) PORT=3000 ;;
esac
if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then PORT=3000; fi

die() { echo "error: $*" >&2; exit 1; }
say() { echo "==> $*"; }

resolve_node() {
  NODE="$(command -v node || true)"
  [ -n "$NODE" ] || die "node is not on PATH. Install Node.js 20.9+ first."
  NODE="$(cd "$(dirname "$NODE")" && pwd -P)/$(basename "$NODE")"
  "$NODE" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>20||(a===20&&b>=9)?0:1)' \
    || die "Node $("$NODE" --version) is too old; 20.9 or newer is required."
}

# The scorer spawns the `claude` CLI, and a service does not inherit your
# shell's PATH, so its directory is added explicitly.
resolve_claude() {
  CLAUDE="${CLAUDE_BIN:-$(command -v claude || true)}"
  if [ -z "$CLAUDE" ]; then
    echo "warning: the claude CLI was not found; scoring will be deferred until it is installed and on PATH (or CLAUDE_BIN is set in .env.local)." >&2
    CLAUDE_DIR=""
  else
    CLAUDE_DIR="$(cd "$(dirname "$CLAUDE")" && pwd -P)"
  fi
}

service_path() {
  local parts="$(dirname "$NODE")"
  [ -n "$CLAUDE_DIR" ] && parts="$parts:$CLAUDE_DIR"
  echo "$parts:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
}

preflight() {
  [ -f "$REPO/.env.local" ] || die "$REPO/.env.local is missing. Run setup first (cp .env.example .env.local and fill it)."
  [ -d "$REPO/node_modules" ] || die "dependencies are not installed. Run: npm ci"
  [ -f "$REPO/node_modules/tsx/dist/cli.mjs" ] || die "tsx is missing from node_modules. Run: npm ci"
}

build() {
  say "Building the dashboard (production build)"
  (cd "$REPO" && "$NODE" node_modules/next/dist/bin/next build --webpack) || die "the build failed"
}

wait_for_dashboard() {
  say "Waiting for http://localhost:$PORT"
  for _ in $(seq 1 90); do
    code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/health" || true)"
    if [ -n "$code" ] && [ "$code" != "000" ]; then
      say "Dashboard is up: http://localhost:$PORT/login (password: DASHBOARD_PASSWORD in .env.local)"
      return 0
    fi
    sleep 2
  done
  return 1
}
