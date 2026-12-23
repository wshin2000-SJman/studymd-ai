#!/bin/bash
# PR 6 browser check (2026-12-24 hardening):
#   A  awkward note names (S-M2), the signed plugin index (SEC-M1: install, unsigned, bad
#      signature, downgrade), plugin safe mode (S-L5), and chat/theme kept on the server (S-M4)
#   B  a start on another port shows the same chat and theme; the next start goes home (S-M4)
#   C  presence (S-M7): a frozen page or one without heartbeats keeps the server, a second
#      window takes over, a stopped server shows the notice
#   D  idle exit: a closed window, and a start with no window at all, stop the server
# Reuses the helpers of e2e/note-safety/browser_check.py.
# Usage: e2e/pr6/run.sh            (PHASES=CD e2e/pr6/run.sh runs only some phases; B needs A)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
# Not under /tmp: the app refuses system folders as the notes folder.
WORK="${E2E_WORK:-$HERE/../.work/pr6-$(date +%Y%m%d-%H%M%S)}"
CARGO="${CARGO:-$HOME/.cargo/bin/cargo}"
NM_VOLUME="${NM_VOLUME:-studymd-nm}"
IMAGE="${PLAYWRIGHT_IMAGE:-sj-monolith-test:py312-node}"
FAKE_PORT="${FAKE_PORT:-9201}"
PHASES="${PHASES:-ABCD}"
mkdir -p "$WORK/app/notes" "$WORK/index"
WORK="$(cd "$WORK" && pwd)"
echo "work dir: $WORK"
APP="$WORK/app/MyTinyLibrary"

# 1. Frontend (node in Docker; no node on the Mac), the debug server, the signed test indexes.
docker run --rm -v "$REPO/frontend":/app -v "$NM_VOLUME":/app/node_modules -w /app node:22-alpine \
  sh -c 'npm ci --ignore-scripts >/dev/null 2>&1; npm run build >/dev/null'
"$CARGO" build --manifest-path "$REPO/rust-server/Cargo.toml" >/dev/null
cp "$REPO/rust-server/target/debug/MyTinyLibrary" "$APP"
python3 "$HERE/make_index.py" "$WORK/index" "$FAKE_PORT"
docker run --rm -v "$REPO":/repo:ro -v "$WORK/index":/index node:22-alpine \
  node /repo/e2e/sign_test_index.mjs /index/key /index/good/plugins-index.json /index/old/plugins-index.json \
  /index/loop/plugins-index.json /index/fixed/plugins-index.json /index/bad/plugins-index.json
# `bad`: the list changed after it was signed (a larger size for the same package).
python3 - "$WORK/index/bad/plugins-index.json" <<'PY'
import json, sys
p = sys.argv[1]
d = json.load(open(p))
d["plugins"][0]["size"] += 1
open(p, "w").write(json.dumps(d, indent=2) + "\n")
PY
PUBKEY="$(cat "$WORK/index/key/public.b64")"

N="$WORK/app/notes"
printf 'launch check' > "$N/launch.md"
mkdir -p "$N/Stats" "$N/Search"
printf 'question' > "$N/왜 그럴까?.md"
printf 'stats note' > "$N/Stats/x-in-stats.md"
printf 'colon' > "$N/Q&A: networking.md"
printf 'search folder' > "$N/Search/y.md"

launch_url_in() { grep -o 'http://127.0.0.1:[0-9]*/?launch=[A-Za-z0-9_-]*' "$1" | head -1 || true; }
port_of() { echo "$1" | sed -E 's#http://127.0.0.1:([0-9]+)/.*#\1#'; }
wait_link() { # $1 = log; prints the link
  local l=""
  for _ in $(seq 1 60); do
    l="$(launch_url_in "$1")"
    [ -n "$l" ] && break
    sleep 0.5
  done
  [ -n "$l" ] || { cat "$1" >&2; echo "FAIL: no launch link in $1" >&2; exit 1; }
  echo "$l"
}
PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT
browser() { # $1 = phase, then extra -e flags
  local phase="$1"; shift
  docker run --rm --add-host=host.docker.internal:host-gateway \
    -v "$HERE/..":/e2e:ro -v "$WORK":"$WORK" \
    -e PHASE="$phase" -e NOTES_DIR="$N" -e WORK="$WORK" -e FAKE_PORT="$FAKE_PORT" "$@" \
    "$IMAGE" python3 /e2e/pr6/browser_check.py
}

python3 "$HERE/fake_index.py" --port "$FAKE_PORT" --root "$WORK/index" >"$WORK/fake.log" 2>&1 &
PIDS+=($!)

# ---- A ----------------------------------------------------------------------------------------
if [[ "$PHASES" == *A* ]]; then
MTL_PLUGIN_INDEX_URL="http://127.0.0.1:$FAKE_PORT/idx/plugins-index.json" MTL_PLUGIN_INDEX_PUBKEY="$PUBKEY" \
  "$APP" --no-browser >"$WORK/app-a.log" 2>&1 &
APP_PID=$!; PIDS+=($APP_PID)
LINK="$(wait_link "$WORK/app-a.log")"
HOME_PORT="$(port_of "$LINK")"
echo "A: app on port $HOME_PORT"
browser A -e MTL_PORT="$HOME_PORT" -e MTL_LAUNCH_URL="$LINK"
# The files the browser renamed and deleted, checked on the Mac too.
[ -f "$N/Stats/x-in-stats.md" ] && [ -f "$N/renamed-colon.md" ] && [ ! -e "$N/Q&A: networking.md" ] \
  || { ls -R "$N"; echo "FAIL: rename on disk"; exit 1; }
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d["entries"]["studymd_theme"]["value"]=="everforest", d' \
  "$WORK/app/data/ui-state.json"
echo "ok: ui-state.json holds the theme"
kill "$APP_PID"; wait "$APP_PID" 2>/dev/null || true
fi

# ---- B: the home port is taken: the app starts elsewhere and still shows the chat and theme ----
if [[ "$PHASES" == *B* ]]; then
python3 -c 'import socket,sys,time; s=socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(("127.0.0.1", int(sys.argv[1]))); s.listen(); time.sleep(600)' "$HOME_PORT" &
HOLD_PID=$!; PIDS+=($HOLD_PID)
sleep 0.5
"$APP" --no-browser >"$WORK/app-b.log" 2>&1 &
APP_PID=$!; PIDS+=($APP_PID)
LINK="$(wait_link "$WORK/app-b.log")"
MOVED_PORT="$(port_of "$LINK")"
[ "$MOVED_PORT" != "$HOME_PORT" ] || { echo "FAIL: the held port was used"; exit 1; }
echo "B: home port $HOME_PORT taken, app on $MOVED_PORT"
browser B -e MTL_PORT="$MOVED_PORT" -e MTL_LAUNCH_URL="$LINK"
kill "$APP_PID"; wait "$APP_PID" 2>/dev/null || true
kill "$HOLD_PID"; wait "$HOLD_PID" 2>/dev/null || true
sleep 0.5
"$APP" --no-browser >"$WORK/app-b2.log" 2>&1 &
APP_PID=$!; PIDS+=($APP_PID)
LINK="$(wait_link "$WORK/app-b2.log")"
[ "$(port_of "$LINK")" = "$HOME_PORT" ] || { echo "FAIL: did not go back home: $LINK"; exit 1; }
echo "ok: the next start went back to the home port $HOME_PORT"
kill "$APP_PID"; wait "$APP_PID" 2>/dev/null || true
fi

# ---- C: presence ------------------------------------------------------------------------------
if [[ "$PHASES" == *C* ]]; then
MTL_IDLE_EXIT_SECS=8 "$APP" --no-browser >"$WORK/app-c.log" 2>&1 &
APP_PID=$!; PIDS+=($APP_PID)
LINK="$(wait_link "$WORK/app-c.log")"
SECOND="$("$APP" --no-browser 2>&1 | grep -o 'http://127.0.0.1:[0-9]*/?launch=[A-Za-z0-9_-]*' | head -1)"
[ -n "$SECOND" ] || { echo "FAIL: no second link"; exit 1; }
rm -f "$WORK/kill-now"
( while [ ! -f "$WORK/kill-now" ]; do sleep 0.3; done; kill "$APP_PID" 2>/dev/null || true ) &
PIDS+=($!)
browser C -e MTL_PORT="$(port_of "$LINK")" -e MTL_LAUNCH_URL="$LINK" -e MTL_SECOND_URL="$SECOND"
wait "$APP_PID" 2>/dev/null || true
fi

# ---- D: idle exit -----------------------------------------------------------------------------
if [[ "$PHASES" == *D* ]]; then
MTL_IDLE_EXIT_SECS=6 "$APP" --no-browser >"$WORK/app-d.log" 2>&1 &
APP_PID=$!; PIDS+=($APP_PID)
LINK="$(wait_link "$WORK/app-d.log")"
browser D -e MTL_PORT="$(port_of "$LINK")" -e MTL_LAUNCH_URL="$LINK"
for _ in $(seq 1 40); do kill -0 "$APP_PID" 2>/dev/null || break; sleep 0.5; done
kill -0 "$APP_PID" 2>/dev/null && { echo "FAIL: the server is still running after its window closed"; exit 1; }
grep -q "the window is closed: exiting" "$WORK/app/data/logs/app.log" || { echo "FAIL: no exit line in app.log"; exit 1; }
echo "ok: the server stopped after its window closed"
START=$(date +%s)
MTL_IDLE_EXIT_SECS=4 "$APP" --no-browser >"$WORK/app-d2.log" 2>&1 &
APP_PID=$!; PIDS+=($APP_PID)
for _ in $(seq 1 60); do kill -0 "$APP_PID" 2>/dev/null || break; sleep 0.5; done
kill -0 "$APP_PID" 2>/dev/null && { echo "FAIL: a server with no window never stopped"; exit 1; }
echo "ok: a server with no window stopped after $(( $(date +%s) - START )) s"
fi
# The release-mode rule (no MTL_IDLE_EXIT_SECS, --no-browser) never stops: covered by cargo tests.
echo "ALL OK (pr6)"
