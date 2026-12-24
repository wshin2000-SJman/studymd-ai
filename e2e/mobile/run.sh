#!/bin/bash
# Phone UI in a phone-size browser (Tasks 11 and 12 of the Android reader): the edit screen and
# file actions (edit_check.py) and the library, reader, html sandbox and review mode
# (browser_check.py). Builds the frontend and the phone host server (`mtl-mobile-host`, mobile
# feature), then for each check starts a fresh host (a launch link works once) with its own
# notes folder and drives Chromium in the Playwright container.
# Usage: e2e/mobile/run.sh      (SKIP_BUILD=1 to reuse the last build, ONLY=edit|browser)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
STAMP="$(date +%Y%m%d-%H%M%S)"
CARGO="${CARGO:-$HOME/.cargo/bin/cargo}"
NM_VOLUME="${NM_VOLUME:-studymd-nm}"
IMAGE="${PLAYWRIGHT_IMAGE:-sj-monolith-test:py312-node}"

# 1. Frontend (node runs in Docker), then the phone host (embeds frontend/dist).
if [ -z "${SKIP_BUILD:-}" ]; then
  docker run --rm -v "$REPO/frontend":/app -v "$NM_VOLUME":/app/node_modules -w /app node:22-alpine \
    sh -c 'npm ci --ignore-scripts >/tmp/npm-ci.log 2>&1 || { cat /tmp/npm-ci.log; exit 1; }; npm run build >/dev/null'
  "$CARGO" build --release --no-default-features --features mobile --bin mtl-mobile-host \
    --manifest-path "$REPO/rust-server/Cargo.toml" >/dev/null
fi
HOST_BIN="$REPO/rust-server/target/release/mtl-mobile-host"

seed_edit() {
  local N="$1"
  printf 'Windows note\r\nline two\r\nline three' > "$N/crlf.md"
  printf 'hello' > "$N/edit-me.md"
  printf 'original' > "$N/conflict.md"
  printf 'tools' > "$N/tools.md"
  printf 'base' > "$N/landed.md"
  printf '<!doctype html><title>p</title><p>page</p>' > "$N/page.html"
  printf 'journal base' > "$N/journal.md"
}
seed_browser() { :; } # browser_check.py writes its own fixture library

run_check() {
  local name="$1" script="$2" seed="$3"
  # Not under /tmp: the notes folder policy refuses system folders.
  local WORK="$HERE/../.work/mobile-$name-$STAMP"
  mkdir -p "$WORK/notes" "$WORK/data"
  WORK="$(cd "$WORK" && pwd)"
  local N="$WORK/notes"
  echo "== $name check, work dir: $WORK"
  "$seed" "$N"
  # A check asks for a second tab's link by creating $WORK/req-link (lib.fresh_link).
  "$HOST_BIN" --data-dir "$WORK/data" --notes-dir "$N" --link-request-file "$WORK/req-link" >"$WORK/host.log" 2>&1 &
  local HOST_PID=$!
  local LAUNCH=""
  for _ in $(seq 1 60); do
    LAUNCH="$(grep -o 'http://127.0.0.1:[0-9]*/?launch=[A-Za-z0-9_-]*' "$WORK/host.log" | head -1 || true)"
    [ -n "$LAUNCH" ] && break
    sleep 0.5
  done
  if [ -z "$LAUNCH" ]; then cat "$WORK/host.log"; kill "$HOST_PID" 2>/dev/null || true; return 1; fi
  local PORT
  PORT="$(echo "$LAUNCH" | sed -E 's#http://127.0.0.1:([0-9]+)/.*#\1#')"
  echo "host on port $PORT"
  # The notes folder is mounted at the same path, so the check reads the real files.
  local RC=0
  docker run --rm --add-host=host.docker.internal:host-gateway \
    -v "$HERE":/e2e:ro -v "$WORK":"$WORK" -w /e2e \
    -e MTL_PORT="$PORT" -e MTL_LAUNCH_URL="$LAUNCH" -e NOTES_DIR="$N" -e WORK="$WORK" \
    "$IMAGE" python3 "/e2e/$script" || RC=$?
  kill "$HOST_PID" 2>/dev/null || true
  wait "$HOST_PID" 2>/dev/null || true
  return "$RC"
}

STATUS=0
if [ "${ONLY:-edit}" = "edit" ]; then run_check edit edit_check.py seed_edit || STATUS=1; fi
if [ "${ONLY:-browser}" = "browser" ]; then run_check browser browser_check.py seed_browser || STATUS=1; fi
exit "$STATUS"
