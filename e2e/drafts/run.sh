#!/bin/bash
# Unsaved text survives crashes, browser check (PR 3 of the 2026-12-24 hardening): builds the
# frontend and a debug app server, seeds a notes folder, then drives Chromium in the Playwright
# container. The check asks for the server to be killed and started again by writing
# $WORK/req-restart; this script does it and writes the new launch URL to $WORK/relaunch.txt.
# Reuses the helpers of e2e/note-safety/browser_check.py.
# Usage: e2e/drafts/run.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
# Not under /tmp: the app refuses system folders as the notes folder.
WORK="${E2E_WORK:-$HERE/../.work/drafts-$(date +%Y%m%d-%H%M%S)}"
CARGO="${CARGO:-$HOME/.cargo/bin/cargo}"
NM_VOLUME="${NM_VOLUME:-studymd-nm}"
IMAGE="${PLAYWRIGHT_IMAGE:-sj-monolith-test:py312-node}"
mkdir -p "$WORK/app/notes"
WORK="$(cd "$WORK" && pwd)"
echo "work dir: $WORK"

# 1. Frontend (node runs in Docker; there is no node on the Mac), then the debug server.
docker run --rm -v "$REPO/frontend":/app -v "$NM_VOLUME":/app/node_modules -w /app node:22-alpine \
  sh -c 'npm ci --ignore-scripts >/dev/null 2>&1; npm run build >/dev/null'
"$CARGO" build --manifest-path "$REPO/rust-server/Cargo.toml" >/dev/null
cp "$REPO/rust-server/target/debug/MyTinyLibrary" "$WORK/app/"

# 2. Seed notes (a non-empty folder gets no welcome note).
N="$WORK/app/notes"
printf 'crash base' > "$N/crash.md"
printf 'idb base' > "$N/idb.md"
printf 'gone base' > "$N/gone.md"
printf 'changed base' > "$N/changed.md"
printf '\xef\xbb\xbfBOM line\r\nsecond' > "$N/eol.md"
printf 'twotab base' > "$N/twotab.md"

# 3. The app (started again on request).
APP_PID=""
start_app() {
  local log="$WORK/app-$1.log"
  "$WORK/app/MyTinyLibrary" --no-browser >"$log" 2>&1 &
  APP_PID=$!
  LAUNCH=""
  for _ in $(seq 1 60); do
    LAUNCH="$(grep -o 'http://127.0.0.1:[0-9]*/?launch=[A-Za-z0-9_-]*' "$log" | head -1 || true)"
    [ -n "$LAUNCH" ] && break
    sleep 0.5
  done
  [ -n "$LAUNCH" ] || { cat "$log"; exit 1; }
}
start_app 1
trap 'kill $APP_PID 2>/dev/null || true; [ -n "${CHECK_PID:-}" ] && kill $CHECK_PID 2>/dev/null || true' EXIT
PORT="$(echo "$LAUNCH" | sed -E 's#http://127.0.0.1:([0-9]+)/.*#\1#')"
echo "app on port $PORT"

# 4. The browser, in the Playwright container (in the background, so this script can kill
#    and restart the app when the check asks).
rm -f "$WORK/req-restart" "$WORK/relaunch.txt"
docker run --rm --add-host=host.docker.internal:host-gateway \
  -v "$HERE/..":/e2e:ro -v "$WORK":"$WORK" \
  -e MTL_PORT="$PORT" -e MTL_LAUNCH_URL="$LAUNCH" -e NOTES_DIR="$N" -e WORK="$WORK" \
  "$IMAGE" python3 /e2e/drafts/browser_check.py &
CHECK_PID=$!
RUN=1
while kill -0 "$CHECK_PID" 2>/dev/null; do
  if [ -f "$WORK/req-restart" ]; then
    rm -f "$WORK/req-restart"
    kill -9 "$APP_PID" 2>/dev/null || true # a crash: no clean stop
    wait "$APP_PID" 2>/dev/null || true
    RUN=$((RUN + 1))
    start_app "$RUN"
    echo "app restarted: $(echo "$LAUNCH" | sed -E 's#\?launch=.*##')"
    echo "$LAUNCH" > "$WORK/relaunch.txt"
  fi
  if [ -f "$WORK/req-link" ]; then
    # A second start: it gets a fresh link from the running copy, prints it and exits.
    rm -f "$WORK/req-link"
    "$WORK/app/MyTinyLibrary" --no-browser >"$WORK/second-start.log" 2>&1 || true
    grep -o 'http://127.0.0.1:[0-9]*/?launch=[A-Za-z0-9_-]*' "$WORK/second-start.log" | head -1 > "$WORK/link.tmp" || true
    mv "$WORK/link.tmp" "$WORK/link.txt"
  fi
  sleep 0.3
done
wait "$CHECK_PID"
