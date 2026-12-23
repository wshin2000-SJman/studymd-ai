#!/usr/bin/env bash
# 전용 화면 메모리·프레임 시간 측정(맥).
# 사용: measure-mem.sh <MyTinyLibrary 실행 파일(native-ui 빌드)> <큰 노트.md> [작업 폴더]
# 작업 폴더(기본: ./native-measure-tmp, 없어야 함)에 휴대용 모드(portable.txt)로 복사해 띄우므로
# 실제 노트·설정은 건드리지 않는다. 작업 폴더는 /var(맥 임시 폴더) 밖이어야 한다(노트 폴더 규칙이 /var를 막음).
# 끝나면 측정에 쓴 작업 폴더는 그대로 남긴다(앱이 만든 data/ 등). 필요 없으면 직접 지운다.
set -euo pipefail
BIN=$1
NOTE=$2
WORK=${3:-"$PWD/native-measure-tmp"}

if [[ -e "$WORK" ]]; then
  echo "작업 폴더가 이미 있습니다: $WORK (다른 이름을 주거나 지운 뒤 다시 실행)" >&2
  exit 1
fi
mkdir -p "$WORK/notes"
cp "$BIN" "$WORK/MyTinyLibrary"
touch "$WORK/portable.txt"
cp "$NOTE" "$WORK/notes/큰 노트.md"
printf '# 작은 노트\n\n본문\n' > "$WORK/notes/작은 노트.md"

mem() { # 활동 모니터의 "메모리"(footprint)와 RSS
  local rss fp
  rss=$(ps -o rss= -p "$1" | tr -d ' ')
  fp=$(footprint -p "$1" 2>/dev/null | grep -o 'Footprint: [0-9.]* [KMG]B' | sed 's/Footprint: //;s/ //')
  echo "footprint=$fp rss_mb=$((rss / 1024))"
}

OUT="$WORK/out.txt"
MTL_NATIVE_BENCH=1 "$WORK/MyTinyLibrary" --native >"$OUT" 2>&1 &
PID=$!
seen=""
while kill -0 "$PID" 2>/dev/null; do
  for stage in idle open typed; do
    if [[ " $seen " != *" $stage "* ]] && grep -q "BENCH stage=$stage" "$OUT"; then
      # idle: 시작 10초 뒤(노트 열기 전), open: 큰 노트 연 직후, typed: 200타 뒤
      echo "MEM $stage $(mem "$PID")"
      seen="$seen $stage"
    fi
  done
  sleep 0.2
done
grep -E "BENCH (text_bytes|.*_ms)" "$OUT" || true
echo "binary_bytes=$(stat -f %z "$BIN")"
