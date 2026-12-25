#!/bin/bash
# Build a universal app with no Go runtime dependency on the user's Mac.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p bin
out=$(mktemp -d "$PWD/bin/mac.XXXXXXXX")
sparkle=$(bash macos/sparkle.sh)
app="$out/OpenDrive.app"
resources="$app/Contents/Resources"
framework="$app/Contents/Frameworks/Sparkle.framework"
mkdir -p "$app/Contents/MacOS" "$resources" "$out/OpenDrive.iconset"
cp macos/Info.plist "$app/Contents/"
cp ../LICENSE ../NOTICE "$resources/"
cp "$sparkle/LICENSE" "$resources/Sparkle-LICENSE"
goroot=$(go env GOROOT)
if [[ ! -f "$goroot/LICENSE" ]]; then goroot="$(dirname "$goroot")"; fi # Homebrew
cp "$goroot/LICENSE" "$resources/Go-LICENSE"
go list -deps -f '{{with .Module}}{{if not .Main}}{{.Path}}|{{.Dir}}{{end}}{{end}}' ./cmd/opendrive-mac |
  sort -u | while IFS='|' read -r mod dir; do
    printf '\n%s\n\n' "$mod"
    cat "$dir"/LICENSE*
  done > "$resources/ThirdPartyLicenses.txt"
ditto "$sparkle/Sparkle.framework" "$framework"
# This non-sandboxed app does not use Sparkle's sandbox XPC services.
mv "$framework/Versions/B/XPCServices" "$out/unused-services"
plutil -lint "$app/Contents/Info.plist"
swift macos/icon.swift "$out/OpenDrive.iconset"
iconutil -c icns "$out/OpenDrive.iconset" -o "$app/Contents/Resources/OpenDrive.icns"

origin=${OPENDRIVE_ORIGIN:-}
if [[ -n "$origin" && ! "$origin" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]]; then
  echo 'OPENDRIVE_ORIGIN must be an HTTPS origin' >&2
  exit 1
fi
export MACOSX_DEPLOYMENT_TARGET=13.0
clang -fblocks -Wno-nonnull -DOPENDRIVE_SPARKLE -F"$sparkle" -framework Cocoa -framework Sparkle \
  -Wl,-rpath,"$sparkle" -Icmd/opendrive-mac cmd/opendrive-mac/updates_darwin.m \
  macos/test-updates.m -o "$out/test-updates"
"$out/test-updates"
for arch in arm64 amd64; do
  CGO_CFLAGS="\"-F$sparkle\"" CGO_LDFLAGS="\"-F$sparkle\" -framework Sparkle" \
    CGO_ENABLED=1 GOOS=darwin GOARCH="$arch" go build -tags sparkle -trimpath \
    -ldflags "-s -w -X main.trustedOrigin=$origin -extldflags=-Wl,-rpath,@executable_path/../Frameworks" -o "$out/$arch" ./cmd/opendrive-mac
done
lipo -create "$out/arm64" "$out/amd64" -output "$app/Contents/MacOS/OpenDrive"
arches=$(lipo -archs "$app/Contents/MacOS/OpenDrive")
[[ " $arches " == *" arm64 "* && " $arches " == *" x86_64 "* ]] || exit 1
otool -L "$app/Contents/MacOS/OpenDrive" | grep '@rpath/Sparkle.framework/'
sign=(--force --sign -)
if [[ -n "${SIGN_IDENTITY:-}" ]]; then
  sign=(--force --options runtime --timestamp --sign "$SIGN_IDENTITY")
fi
for target in "$framework/Versions/B/Autoupdate" "$framework/Versions/B/Updater.app" "$framework" "$app"; do
  codesign "${sign[@]}" "$target"
done
codesign --verify --deep --strict --verbose=2 "$app"
if [[ -n "${NOTARY_PROFILE:-}" ]]; then
  : "${SIGN_IDENTITY:?Set a Developer ID Application signing identity}"
  ditto -c -k --keepParent "$app" "$out/submission.zip"
  xcrun notarytool submit "$out/submission.zip" --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$app"
  xcrun stapler validate "$app"
  spctl --assess -t execute -vv "$app"
  mkdir "$out/release"
  ditto -c -k --keepParent "$app" "$out/release/OpenDrive-Mac.zip"
  bash macos/appcast.sh "$sparkle" "$out/release"
  echo "Release: $out/release"
fi
echo "Application: $app"
