#!/bin/zsh
# Compile/sign only. Never starts, registers, kills or activates an application.
set -euo pipefail
if [[ $# -ne 2 || "$1" != --output-root || "$2" != /* ]]; then
  print -u2 'Usage: build.sh --output-root NEW_ABSOLUTE_DIRECTORY'
  exit 64
fi
fixture_root="${0:A:h}"
fixture_output="$2"
if [[ -e "$fixture_output" ]]; then
  print -u2 'Refusing to replace an existing output directory'
  exit 65
fi
mkdir -m 700 "$fixture_output"
mkdir -m 700 "$fixture_output/tmp" "$fixture_output/module-cache"
fixture_app="$fixture_output/NativeMessagingFixture.app"
mkdir -p "$fixture_app/Contents/MacOS"
cp "$fixture_root/Info.plist" "$fixture_app/Contents/Info.plist"
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
TMPDIR="$fixture_output/tmp" CLANG_MODULE_CACHE_PATH="$fixture_output/module-cache" \
  xcrun clang -c -target arm64-apple-macos14.0 -fobjc-arc -fmodules \
  -fmodules-cache-path="$fixture_output/module-cache" "$fixture_root/FixtureBridge.m" -o "$fixture_output/FixtureBridge.o"
TMPDIR="$fixture_output/tmp" CLANG_MODULE_CACHE_PATH="$fixture_output/module-cache" \
  xcrun swiftc -swift-version 6 -parse-as-library -target arm64-apple-macos14.0 \
  -module-cache-path "$fixture_output/module-cache" -framework AppKit -framework ApplicationServices \
  -import-objc-header "$fixture_root/FixtureBridge.h" "$fixture_root/Fixture.swift" "$fixture_output/FixtureBridge.o" -o "$fixture_app/Contents/MacOS/NativeMessagingFixture"
/usr/bin/plutil -lint "$fixture_app/Contents/Info.plist"
/usr/bin/codesign --force --sign - --timestamp=none "$fixture_app"
/usr/bin/codesign --verify --deep --strict --verbose=2 "$fixture_app"
/usr/bin/codesign --display --verbose=4 "$fixture_app" 2> "$fixture_output/signature.txt"
/usr/bin/otool -L "$fixture_app/Contents/MacOS/NativeMessagingFixture" > "$fixture_output/linked-libraries.txt"
print "$fixture_app"
