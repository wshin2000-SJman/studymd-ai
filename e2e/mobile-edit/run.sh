#!/bin/bash
# Phone edit screen and file actions, in a phone-size browser (Task 11 of the Android reader).
# Builds the frontend and the phone host server (`mtl-mobile-host`, mobile feature), seeds a
# notes folder, then drives Chromium in the Playwright container.
# Usage: e2e/mobile-edit/run.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
# Not under /tmp: the notes folder policy refuses system folders.
WORK="${E2E_WORK:-$HERE/../.work/mobile-edit-$(date +%Y%m%d-%H%M%S)}"
CARGO="${CARGO:-$HOME/.cargo/bin/cargo}"
NM_VOLUME="${NM_VOLUME:-studymd-nm}"
IMAGE="${PLAYWRIGHT_IMAGE:-sj-monolith-test:py312-node}"
mkdir -p "$WORK/notes" "$WORK/data"
WORK="$(cd "$WORK" && pwd)"
echo "work dir: $WORK"

# 1. Frontend (node runs in Docker), then the phone host (embeds frontend/dist).
if [ -z "${SKIP_BUILD:-}" ]; then
  docker run --rm -v "$REPO/frontend":/app -v "$NM_VOLUME":/app/node_modules -w /app node:22-alpine \
    sh -c 'npm ci --ignore-scripts >/dev/null 2>&1; npm run build >/dev/null'
  "$CARGO" build --release --no-default-features --features mobile --bin mtl-mobile-host \
    --manifest-path "$REPO/rust-server/Cargo.toml" >/dev/null
fi
HOST_BIN="$REPO/rust-server/target/release/mtl-mobile-host"

# 2. Seed notes.
N="$WORK/notes"
printf 'Windows note\r\nline two\r\nline three' > "$N/crlf.md"
printf 'hello' > "$N/edit-me.md"
printf 'original' > "$N/conflict.md"
printf 'tools' > "$N/tools.md"
printf 'base' > "$N/landed.md"
printf '<!doctype html><title>p</title><p>page</p>' > "$N/page.html"

# 3. The phone host.
"$HOST_BIN" --data-dir "$WORK/data" --notes-dir "$N" >"$WORK/host.log" 2>&1 &
HOST_PID=$!
trap 'kill $HOST_PID 2>/dev/null || true' EXIT
LAUNCH=""
for _ in $(seq 1 60); do
  LAUNCH="$(grep -o 'http://127.0.0.1:[0-9]*/?launch=[A-Za-z0-9_-]*' "$WORK/host.log" | head -1 || true)"
  [ -n "$LAUNCH" ] && break
  sleep 0.5
done
[ -n "$LAUNCH" ] || { cat "$WORK/host.log"; exit 1; }
PORT="$(echo "$LAUNCH" | sed -E 's#http://127.0.0.1:([0-9]+)/.*#\1#')"
echo "host on port $PORT"

# 4. The browser (notes folder mounted at the same path, so the check reads the real files).
docker run --rm --add-host=host.docker.internal:host-gateway \
  -v "$HERE":/e2e:ro -v "$WORK":"$WORK" \
  -e MTL_PORT="$PORT" -e MTL_LAUNCH_URL="$LAUNCH" -e NOTES_DIR="$N" -e WORK="$WORK" \
  "$IMAGE" python3 /e2e/browser_check.py
