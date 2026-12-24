#!/bin/bash
# Drop pin browser check (v1.0.8): the pin is shown (virtual) without touching the file, it can be
# dragged in the preview and in the editor, "back to the end" removes the marker line, and the
# chat answer buttons stay visible while a long answer is scrolled.
# Builds the frontend and a debug server, seeds a note and a chat history (ui-state.json, no AI),
# then drives Chromium in the Playwright container. Reuses e2e/note-safety helpers.
# Usage: e2e/drop-pin/run.sh      (screenshots go to the work dir)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
# Not under /tmp: the app refuses system folders as the notes folder.
WORK="${E2E_WORK:-$HERE/../.work/drop-pin-$(date +%Y%m%d-%H%M%S)}"
CARGO="${CARGO:-$HOME/.cargo/bin/cargo}"
NM_VOLUME="${NM_VOLUME:-studymd-nm}"
IMAGE="${PLAYWRIGHT_IMAGE:-sj-monolith-test:py312-node}"
mkdir -p "$WORK/app/notes" "$WORK/app/data"
WORK="$(cd "$WORK" && pwd)"
echo "work dir: $WORK"

# 1. Frontend (node runs in Docker; there is no node on the Mac), then the debug server.
docker run --rm -v "$REPO/frontend":/app -v "$NM_VOLUME":/app/node_modules -w /app node:22-alpine \
  sh -c 'npm ci --ignore-scripts >/dev/null 2>&1 && npm run build >/dev/null'
"$CARGO" build --manifest-path "$REPO/rust-server/Cargo.toml" >/dev/null
cp "$REPO/rust-server/target/debug/MyTinyLibrary" "$WORK/app/"

# 2. Seed a note without a marker and a chat history with two long answers for it.
N="$WORK/app/notes"
printf '# Pin note\n\nFirst paragraph line.\n\nSecond paragraph.\n\n- list a\n- list b\n\nLast paragraph.\n' > "$N/dp.md"
python3 - "$WORK/app/data/ui-state.json" <<'PY'
import json, sys, time
now = int(time.time() * 1000)
def answer(tag):
    return "\n\n".join(f"{tag} paragraph {i}: " + "a long answer line that fills the chat. " * 3 for i in range(1, 41))
msgs = [
    {"id": "u1", "role": "user", "content": "first question", "timestamp": "2026-12-24T10:00:00Z"},
    {"id": "a1", "role": "assistant", "content": answer("ONE"), "timestamp": "2026-12-24T10:00:01Z"},
    {"id": "u2", "role": "user", "content": "second question", "timestamp": "2026-12-24T10:01:00Z"},
    {"id": "a2", "role": "assistant", "content": answer("TWO"), "timestamp": "2026-12-24T10:01:01Z"},
]
value = json.dumps({"savedAt": now, "messages": msgs})
json.dump({"entries": {"studymd_chat_history:dp.md": {"value": value, "at": now}}}, open(sys.argv[1], "w"))
PY

# 3. The app (only this one is stopped at the end).
"$WORK/app/MyTinyLibrary" --no-browser >"$WORK/app.log" 2>&1 &
APP_PID=$!
trap 'kill $APP_PID 2>/dev/null || true; wait $APP_PID 2>/dev/null || true' EXIT
LAUNCH=""
for _ in $(seq 1 60); do
  LAUNCH="$(grep -o 'http://127.0.0.1:[0-9]*/?launch=[A-Za-z0-9_-]*' "$WORK/app.log" | head -1 || true)"
  [ -n "$LAUNCH" ] && break
  sleep 0.5
done
[ -n "$LAUNCH" ] || { cat "$WORK/app.log"; echo "FAIL: no launch link"; exit 1; }
PORT="$(echo "$LAUNCH" | sed -E 's#http://127.0.0.1:([0-9]+)/.*#\1#')"
echo "app on port $PORT"

# 4. The browser, in the Playwright container (notes folder mounted at the same path).
docker run --rm --add-host=host.docker.internal:host-gateway \
  -v "$HERE/..":/e2e:ro -v "$WORK":"$WORK" \
  -e MTL_PORT="$PORT" -e MTL_LAUNCH_URL="$LAUNCH" -e NOTES_DIR="$N" -e WORK="$WORK" \
  "$IMAGE" python3 /e2e/drop-pin/browser_check.py
echo "screenshots: $WORK/*.png"
