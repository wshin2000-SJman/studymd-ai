#!/bin/bash
# Diagnosis browser check (PR 4 of the 2026-12-24 hardening): builds the frontend WITH the test
# hooks (MTL_TEST_HOOKS=1, so a panel can be made to crash) and a debug app server, seeds a notes
# folder, then drives Chromium in the Playwright container. On exit the frontend is built again
# without the hooks, so dist/ never keeps a hooked build.
# Reuses the helpers of e2e/note-safety/browser_check.py.
# Usage: e2e/diagnosis/run.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
# Not under /tmp: the app refuses system folders as the notes folder.
WORK="${E2E_WORK:-$HERE/../.work/diagnosis-$(date +%Y%m%d-%H%M%S)}"
CARGO="${CARGO:-$HOME/.cargo/bin/cargo}"
NM_VOLUME="${NM_VOLUME:-studymd-nm}"
IMAGE="${PLAYWRIGHT_IMAGE:-sj-monolith-test:py312-node}"
mkdir -p "$WORK/app/notes"
WORK="$(cd "$WORK" && pwd)"
echo "work dir: $WORK"

build_frontend() { # $1 = 1 for the test hooks
  docker run --rm -e MTL_TEST_HOOKS="$1" -v "$REPO/frontend":/app -v "$NM_VOLUME":/app/node_modules -w /app node:22-alpine \
    sh -c 'npm ci --ignore-scripts >/dev/null 2>&1; npm run build >/dev/null'
}
APP_PID=""
cleanup() {
  [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null || true
  echo "rebuilding the frontend without test hooks"
  build_frontend 0 || echo "WARNING: frontend/dist still has the test hooks: run npm run build again"
}
trap cleanup EXIT

# 1. Frontend with hooks, then the debug server (it embeds frontend/dist).
build_frontend 1
"$CARGO" build --manifest-path "$REPO/rust-server/Cargo.toml" >/dev/null
cp "$REPO/rust-server/target/debug/MyTinyLibrary" "$WORK/app/"

# 2. Seed notes (a non-empty folder gets no welcome note).
printf 'diag base' > "$WORK/app/notes/diag.md"
printf 'other base' > "$WORK/app/notes/other.md"

# 3. The app.
LOG="$WORK/app-stdout.log"
"$WORK/app/MyTinyLibrary" --no-browser >"$LOG" 2>&1 &
APP_PID=$!
LAUNCH=""
for _ in $(seq 1 60); do
  LAUNCH="$(grep -o 'http://127.0.0.1:[0-9]*/?launch=[A-Za-z0-9_-]*' "$LOG" | head -1 || true)"
  [ -n "$LAUNCH" ] && break
  sleep 0.5
done
[ -n "$LAUNCH" ] || { cat "$LOG"; exit 1; }
PORT="$(echo "$LAUNCH" | sed -E 's#http://127.0.0.1:([0-9]+)/.*#\1#')"
echo "app on port $PORT"

# 4. The browser, in the Playwright container.
docker run --rm --add-host=host.docker.internal:host-gateway \
  -v "$HERE/..":/e2e:ro -v "$WORK":"$WORK" \
  -e MTL_PORT="$PORT" -e MTL_LAUNCH_URL="$LAUNCH" -e NOTES_DIR="$WORK/app/notes" -e WORK="$WORK" \
  "$IMAGE" python3 /e2e/diagnosis/browser_check.py

# 5. The raw log file (read on the Mac): the panic and page lines are there, and none of the
#    secrets or note text the check wrote down.
APP_LOG="$WORK/app/data/logs/app.log"
grep -q "ERROR panic: the app hit an internal error (panic) at src/diag.rs:" "$APP_LOG" || { echo "FAIL: no panic line in app.log"; exit 1; }
grep -q 'ERROR ui: screen part workspace crashed' "$APP_LOG" || { echo "FAIL: no boundary line in app.log"; exit 1; }
# Also the instance secret (SEC-L2), which only instance.json holds.
python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["instance_secret"])' "$WORK/app/data/instance.json" >> "$WORK/must-not-be-logged.txt"
while IFS= read -r secret; do
  [ -z "$secret" ] && continue
  if grep -qF -- "$secret" "$APP_LOG"; then echo "FAIL: app.log contains something it must not"; exit 1; fi
done < "$WORK/must-not-be-logged.txt"
echo "ok: raw app.log has the panic and page lines, and no token, launch code, instance secret, key or note text"
echo "ALL OK (diagnosis)"
