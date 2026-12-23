#!/bin/bash
# Note safety browser check (PR 1 of the 2026-12-24 hardening): builds the frontend and a
# debug app server, seeds a notes folder, then drives Chromium in the Playwright container.
# Usage: e2e/note-safety/run.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
# Not under /tmp: the app refuses system folders as the notes folder.
WORK="${E2E_WORK:-$HERE/../.work/note-safety-$(date +%Y%m%d-%H%M%S)}"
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
printf 'Windows note\r\nline two\r\nline three' > "$N/eol-crlf.md"
printf '\xef\xbb\xbfBOM note\r\nsecond' > "$N/eol-bom.md"
printf 'original keep' > "$N/conflict-keep.md"
printf 'original reload' > "$N/conflict-reload.md"
printf 'original overwrite' > "$N/conflict-over.md"
printf 'focus v1' > "$N/focus.md"
printf 'locked text' > "$N/readonly.md"
chmod 444 "$N/readonly.md"

# 3. The app.
"$WORK/app/MyTinyLibrary" --no-browser >"$WORK/app.log" 2>&1 &
APP_PID=$!
trap 'kill $APP_PID 2>/dev/null || true; chmod -R u+w "$WORK" 2>/dev/null || true' EXIT
LAUNCH=""
for _ in $(seq 1 60); do
  LAUNCH="$(grep -o 'http://127.0.0.1:[0-9]*/?launch=[A-Za-z0-9_-]*' "$WORK/app.log" | head -1 || true)"
  [ -n "$LAUNCH" ] && break
  sleep 0.5
done
[ -n "$LAUNCH" ] || { cat "$WORK/app.log"; exit 1; }
PORT="$(echo "$LAUNCH" | sed -E 's#http://127.0.0.1:([0-9]+)/.*#\1#')"
echo "app on port $PORT"

# 4. The browser, in the Playwright container. The notes folder is mounted at the same path
#    as on the Mac, so settings written by the check point at a real folder for the app.
docker run --rm --add-host=host.docker.internal:host-gateway \
  -v "$HERE":/e2e:ro -v "$WORK":"$WORK" \
  -e MTL_PORT="$PORT" -e MTL_LAUNCH_URL="$LAUNCH" -e NOTES_DIR="$N" -e WORK="$WORK" \
  "$IMAGE" python3 /e2e/browser_check.py
