#!/usr/bin/env bash
# Builds libmtl.so (the phone server) for arm64 with the NDK clang and copies it into the app.
# Runs in CI (needs $ANDROID_NDK_HOME); not meant for a Mac without the NDK.
set -euo pipefail

: "${ANDROID_NDK_HOME:?set ANDROID_NDK_HOME to the NDK folder}"
API=29
TARGET=aarch64-linux-android
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

case "$(uname -s)" in
  Linux) HOST_TAG=linux-x86_64 ;;
  Darwin) HOST_TAG=darwin-x86_64 ;;
  *) echo "unsupported host: $(uname -s)" >&2; exit 1 ;;
esac
TOOLCHAIN="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/$HOST_TAG/bin"
CLANG="$TOOLCHAIN/${TARGET}${API}-clang"
[ -x "$CLANG" ] || { echo "NDK clang not found: $CLANG" >&2; exit 1; }

export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$CLANG"
export CC_aarch64_linux_android="$CLANG"
export AR_aarch64_linux_android="$TOOLCHAIN/llvm-ar"

cd "$ROOT/rust-server"
rustup target add "$TARGET"
cargo build --locked --release --lib --target "$TARGET" --no-default-features --features mobile

SO="$ROOT/rust-server/target/$TARGET/release/libmy_tiny_library.so"
DEST="$ROOT/android/app/src/main/jniLibs/arm64-v8a"
mkdir -p "$DEST"
cp "$SO" "$DEST/libmtl.so"
echo "built $DEST/libmtl.so"
