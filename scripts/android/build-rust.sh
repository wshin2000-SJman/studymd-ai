#!/usr/bin/env bash
# Builds libmtl.so (the phone server) with the NDK clang and copies it into the app.
# Usage: build-rust.sh [aarch64-linux-android | x86_64-linux-android]   (default: aarch64)
# Runs in CI (needs $ANDROID_NDK_HOME); not meant for a Mac without the NDK.
set -euo pipefail

: "${ANDROID_NDK_HOME:?set ANDROID_NDK_HOME to the NDK folder}"
API=29
TARGET="${1:-aarch64-linux-android}"
case "$TARGET" in
  aarch64-linux-android) ABI=arm64-v8a ;;
  x86_64-linux-android) ABI=x86_64 ;;
  *) echo "unsupported target: $TARGET" >&2; exit 1 ;;
esac
TARGET_ENV="${TARGET//-/_}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

case "$(uname -s)" in
  Linux) HOST_TAG=linux-x86_64 ;;
  Darwin) HOST_TAG=darwin-x86_64 ;;
  *) echo "unsupported host: $(uname -s)" >&2; exit 1 ;;
esac
TOOLCHAIN="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/$HOST_TAG/bin"
CLANG="$TOOLCHAIN/${TARGET}${API}-clang"
[ -x "$CLANG" ] || { echo "NDK clang not found: $CLANG" >&2; exit 1; }

export "CARGO_TARGET_$(echo "$TARGET_ENV" | tr '[:lower:]' '[:upper:]')_LINKER=$CLANG"
export "CC_$TARGET_ENV=$CLANG"
export "AR_$TARGET_ENV=$TOOLCHAIN/llvm-ar"

cd "$ROOT/rust-server"
rustup target list --installed | grep -qx "$TARGET" || rustup target add "$TARGET"
# The crate is an rlib everywhere else; only this build makes the shared library.
cargo rustc --lib --crate-type cdylib --locked --release --no-default-features --features mobile \
  --target "$TARGET" -- -C link-arg=-Wl,-soname,libmtl.so -C link-arg=-Wl,-z,max-page-size=16384

SO="$ROOT/rust-server/target/$TARGET/release/libmy_tiny_library.so"
DEST="$ROOT/android/app/src/main/jniLibs/$ABI"
mkdir -p "$DEST"
cp "$SO" "$DEST/libmtl.so"
echo "built $DEST/libmtl.so"
