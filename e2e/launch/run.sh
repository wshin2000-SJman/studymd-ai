#!/bin/bash
# Launch link browser check (PR 5 of the 2026-12-24 hardening, SEC-L1…L3): a launch link works
# once and for 120 s, reuse shows the "already used or expired" page, the cookie alone is not API
# auth, a second start of the app gets a fresh link from the running copy, and an instance.json
# from an older version starts a new copy instead of failing.
# Reuses the helpers of e2e/note-safety/browser_check.py.
# Usage: e2e/launch/run.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
# Not under /tmp: the app refuses system folders as the notes folder.
WORK="${E2E_WORK:-$HERE/../.work/launch-$(date +%Y%m%d-%H%M%S)}"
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
printf 'launch check' > "$WORK/app/notes/launch.md"
mkdir -p "$WORK/app/notes/sub"
printf 'see [the target](sub/target.md) and [outside](https://example.org/)\n' > "$WORK/app/notes/links.md"
printf '# target\n\nhere' > "$WORK/app/notes/sub/target.md"

launch_url_in() { grep -o 'http://127.0.0.1:[0-9]*/?launch=[A-Za-z0-9_-]*' "$1" | head -1 || true; }

# 2. The app.
"$WORK/app/MyTinyLibrary" --no-browser >"$WORK/app-1.log" 2>&1 &
APP_PID=$!
OTHER_PID=""
trap 'kill $APP_PID 2>/dev/null || true; [ -n "$OTHER_PID" ] && kill $OTHER_PID 2>/dev/null || true' EXIT
LAUNCH=""
for _ in $(seq 1 60); do
  LAUNCH="$(launch_url_in "$WORK/app-1.log")"
  [ -n "$LAUNCH" ] && break
  sleep 0.5
done
[ -n "$LAUNCH" ] || { cat "$WORK/app-1.log"; exit 1; }
PORT="$(echo "$LAUNCH" | sed -E 's#http://127.0.0.1:([0-9]+)/.*#\1#')"
echo "app on port $PORT"

# 3. Two more starts while it runs: each must get a fresh link from the running copy and exit
#    (no second server). One link is used by the check, the other is left to expire.
second_start() { # $1 = log name; prints the link
  "$WORK/app/MyTinyLibrary" --no-browser >"$WORK/$1" 2>&1 # returns: it does not serve
  grep -q "already running" "$WORK/$1" || { cat "$WORK/$1"; echo "FAIL: second start did not use the running copy" >&2; exit 1; }
  launch_url_in "$WORK/$1"
}
SECOND="$(second_start app-2.log)"
TO_EXPIRE="$(second_start app-3.log)"
THIRD="$(second_start app-3b.log)"
for u in "$SECOND" "$TO_EXPIRE" "$THIRD"; do
  [ -n "$u" ] && [ "$u" != "$LAUNCH" ] || { echo "FAIL: second start printed no fresh link"; exit 1; }
  case "$u" in "http://127.0.0.1:$PORT/"*) ;; *) echo "FAIL: second start opened another port: $u"; exit 1 ;; esac
done
echo "ok: second starts got fresh links from the running copy and exited"

# The instance secret stays in instance.json: never in a printed link or any output.
SECRET="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["instance_secret"])' "$WORK/app/data/instance.json")"
[ ${#SECRET} -eq 64 ] || { echo "FAIL: no instance secret in instance.json"; exit 1; }
if grep -qF -- "$SECRET" "$WORK"/app-*.log "$WORK/app/data/logs/app.log"; then
  echo "FAIL: the instance secret appears in output or app.log"; exit 1
fi
MODE="$(stat -f '%Lp' "$WORK/app/data/instance.json")"
[ "$MODE" = "600" ] || { echo "FAIL: instance.json mode $MODE"; exit 1; }
echo "ok: instance secret only in instance.json (mode 600)"

# 4. The browser, in the Playwright container.
docker run --rm --add-host=host.docker.internal:host-gateway \
  -v "$HERE/..":/e2e:ro -v "$WORK":"$WORK" \
  -e MTL_PORT="$PORT" -e MTL_LAUNCH_URL="$LAUNCH" -e MTL_SECOND_URL="$SECOND" -e MTL_EXPIRE_URL="$TO_EXPIRE" -e MTL_THIRD_URL="$THIRD" \
  -e NOTES_DIR="$WORK/app/notes" -e WORK="$WORK" \
  "$IMAGE" python3 /e2e/launch/browser_check.py

# 5. Upgrade path: an instance.json written by v1.0.6 ({port, launch_secret}) while a copy runs on
#    that port. The new start must not trust it and not fail: it starts its own server elsewhere.
printf '{"port": %s, "launch_secret": "old-version-secret-value"}' "$PORT" > "$WORK/app/data/instance.json"
"$WORK/app/MyTinyLibrary" --no-browser >"$WORK/app-4.log" 2>&1 &
OTHER_PID=$!
NEW=""
for _ in $(seq 1 60); do
  NEW="$(launch_url_in "$WORK/app-4.log")"
  [ -n "$NEW" ] && break
  sleep 0.5
done
[ -n "$NEW" ] || { cat "$WORK/app-4.log"; echo "FAIL: no new server after an old instance.json"; exit 1; }
case "$NEW" in "http://127.0.0.1:$PORT/"*) echo "FAIL: reused the old port"; exit 1 ;; esac
grep -q "did not pass the instance check" "$WORK/app/data/logs/app.log" || { echo "FAIL: no log line for the old instance.json"; exit 1; }
echo "ok: old instance.json -> new server on $(echo "$NEW" | sed -E 's#/\?launch=.*##'), with a log line"
echo "ALL OK (launch)"
