#!/bin/bash
# Voice chat browser check: builds the plugin and a debug app server, serves a local plugin
# index and fake AI/voice servers on the Mac, then drives Chromium in the Playwright container.
# Usage: plugins/mtl-voice-chat/e2e/run.sh [chromium|webkit]
set -euo pipefail
BROWSER="${1:-chromium}"
HERE="$(cd "$(dirname "$0")" && pwd)"
PLUGIN="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$PLUGIN/../.." && pwd)"
# Not under /tmp: the app refuses system folders as the notes folder.
WORK="${E2E_WORK:-$HERE/.work/run-$(date +%Y%m%d-%H%M%S)}"
FAKE_PORT="${FAKE_PORT:-9101}"
CARGO="${CARGO:-$HOME/.cargo/bin/cargo}"
NM_VOLUME="${NM_VOLUME:-studymd-voice-nm}"
IMAGE="${PLAYWRIGHT_IMAGE:-sj-monolith-test:py312-node}"
echo "work dir: $WORK"
mkdir -p "$WORK/index" "$WORK/app"

# 1. Plugin build + package + local index (node runs in Docker; there is no node on the Mac).
#    The package is made from a copy of manifest.json + web/ (no package.json there, so
#    pack-plugin does not run `npm ci`: node_modules is a Docker volume).
docker run --rm -v "$REPO":/repo -v "$NM_VOLUME":/repo/plugins/mtl-voice-chat/node_modules -v "$WORK":/work \
  -w /repo/plugins/mtl-voice-chat -e FAKE_PORT="$FAKE_PORT" node:22-alpine sh -c '
    npm run build >/dev/null &&
    mkdir -p /work/pkg && cp -r manifest.json web /work/pkg/ &&
    node --input-type=module -e "
      import { packPlugin } from \"/repo/scripts/plugins/pack-plugin.mjs\";
      import { writeFileSync } from \"node:fs\";
      const r = packPlugin(\"/work/pkg\", \"/work/index\");
      // The app under test may still be 1.0.5 while the manifest asks for 1.0.6.
      const entry = { ...r.entry, min_app_version: \"\", url: \"http://127.0.0.1:\" + process.env.FAKE_PORT + \"/\" + r.file };
      writeFileSync(\"/work/index/entry.json\", JSON.stringify(entry));
    " &&
    node /repo/scripts/plugins/update-index.mjs /work/index/plugins-index.json /work/index/entry.json &&
    node /repo/e2e/sign_test_index.mjs /work/key /work/index/plugins-index.json'

# 2. Debug server in its own folder (its data/ and notes/ live next to the binary).
"$CARGO" build --manifest-path "$REPO/rust-server/Cargo.toml" >/dev/null
cp "$REPO/rust-server/target/debug/MyTinyLibrary" "$WORK/app/"

# 3. A spoken question: speech, then long silence (the fake mic loops the file).
say -v Yuna -o "$WORK/q.aiff" "트랜스포머에서 어텐션이 뭐야?"
afconvert -f WAVE -d LEI16@48000 -c 1 "$WORK/q.aiff" "$WORK/q-speech.wav"
python3 - "$WORK/q-speech.wav" "$WORK/question.wav" <<'PY'
import sys, wave
src, dst = sys.argv[1], sys.argv[2]
with wave.open(src) as w:
    params, frames = w.getparams(), w.readframes(w.getnframes())
silence = b"\0" * (params.sampwidth * params.nchannels * params.framerate)
with wave.open(dst, "wb") as o:
    o.setparams(params)
    o.writeframes(silence * 6 + frames + silence * 40)
PY

# 4. Fake servers and the app.
python3 "$HERE/fake_servers.py" --port "$FAKE_PORT" --static "$WORK/index" >"$WORK/fake.log" 2>&1 &
FAKE_PID=$!
# The index is signed with a throwaway key (SEC-M1); debug builds accept its public key here.
MTL_PLUGIN_INDEX_URL="http://127.0.0.1:$FAKE_PORT/plugins-index.json" \
  MTL_PLUGIN_INDEX_PUBKEY="$(cat "$WORK/key/public.b64")" "$WORK/app/MyTinyLibrary" --no-browser >"$WORK/app.log" 2>&1 &
APP_PID=$!
trap 'kill $APP_PID $FAKE_PID 2>/dev/null || true' EXIT
LAUNCH=""
for _ in $(seq 1 60); do
  LAUNCH="$(grep -o 'http://127.0.0.1:[0-9]*/?launch=[A-Za-z0-9_-]*' "$WORK/app.log" | head -1 || true)"
  [ -n "$LAUNCH" ] && break
  sleep 0.5
done
[ -n "$LAUNCH" ] || { cat "$WORK/app.log"; exit 1; }
PORT="$(echo "$LAUNCH" | sed -E 's#http://127.0.0.1:([0-9]+)/.*#\1#')"
echo "app on port $PORT"

# 5. The browser, in the Playwright container.
docker run --rm --add-host=host.docker.internal:host-gateway \
  -v "$HERE":/e2e:ro -v "$WORK":/work \
  -e MTL_PORT="$PORT" -e MTL_LAUNCH_URL="$LAUNCH" -e FAKE_PORT="$FAKE_PORT" \
  -e AUDIO_WAV=/work/question.wav -e NOTES_DIR=/work/app/notes -e BROWSER="$BROWSER" \
  "$IMAGE" python3 /e2e/browser_check.py
echo "--- fake server log ---"; cat "$WORK/fake.log"
