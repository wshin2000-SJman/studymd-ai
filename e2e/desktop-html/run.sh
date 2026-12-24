#!/bin/bash
# Desktop HTML files browser check (PR B of the Android reader): an .html file in the sidebar
# (globe icon) opens read-only in the sandboxed viewer; rename keeps .html; delete moves it to
# the trash and closes the viewer; restore brings it back; deleting the folder of an open HTML
# file closes the viewer too. Builds the frontend and a debug app server, seeds a notes folder,
# then drives Chromium in the Playwright container (helpers from e2e/note-safety).
# Usage: e2e/desktop-html/run.sh      (SKIP_BUILD=1 to reuse the last build)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
# Not under /tmp: the app refuses system folders as the notes folder.
WORK="${E2E_WORK:-$HERE/../.work/desktop-html-$(date +%Y%m%d-%H%M%S)}"
CARGO="${CARGO:-$HOME/.cargo/bin/cargo}"
NM_VOLUME="${NM_VOLUME:-studymd-nm}"
IMAGE="${PLAYWRIGHT_IMAGE:-sj-monolith-test:py312-node}"
mkdir -p "$WORK/app/notes/sub"
WORK="$(cd "$WORK" && pwd)"
echo "work dir: $WORK"

# 1. Frontend (node runs in Docker; there is no node on the Mac), then the debug server.
if [ -z "${SKIP_BUILD:-}" ]; then
  docker run --rm -v "$REPO/frontend":/app -v "$NM_VOLUME":/app/node_modules -w /app node:22-alpine \
    sh -c 'npm ci --ignore-scripts >/tmp/npm-ci.log 2>&1 || { cat /tmp/npm-ci.log; exit 1; }; npm run build >/dev/null'
  "$CARGO" build --manifest-path "$REPO/rust-server/Cargo.toml" >/dev/null
fi
cp "$REPO/rust-server/target/debug/MyTinyLibrary" "$WORK/app/"

# 2. Seed notes (a non-empty folder gets no welcome note).
N="$WORK/app/notes"
printf 'a note' > "$N/plain.md"
printf '<!doctype html><title>p</title><p id="t">hello html</p>' > "$N/page.html"
printf '<!doctype html><title>i</title><p id="t">inner html</p>' > "$N/sub/inner.html"

# 3. The app.
"$WORK/app/MyTinyLibrary" --no-browser >"$WORK/app.log" 2>&1 &
APP_PID=$!
trap 'kill $APP_PID 2>/dev/null || true' EXIT
LAUNCH=""
for _ in $(seq 1 60); do
  LAUNCH="$(grep -o 'http://127.0.0.1:[0-9]*/?launch=[A-Za-z0-9_-]*' "$WORK/app.log" | head -1 || true)"
  [ -n "$LAUNCH" ] && break
  sleep 0.5
done
[ -n "$LAUNCH" ] || { cat "$WORK/app.log"; exit 1; }
PORT="$(echo "$LAUNCH" | sed -E 's#http://127.0.0.1:([0-9]+)/.*#\1#')"
echo "app on port $PORT"

# 4. The browser, in the Playwright container (notes folder mounted at the same path).
docker run --rm --add-host=host.docker.internal:host-gateway \
  -v "$HERE/..":/e2e:ro -v "$WORK":"$WORK" \
  -e MTL_PORT="$PORT" -e MTL_LAUNCH_URL="$LAUNCH" -e NOTES_DIR="$N" -e WORK="$WORK" \
  "$IMAGE" python3 /e2e/desktop-html/browser_check.py
