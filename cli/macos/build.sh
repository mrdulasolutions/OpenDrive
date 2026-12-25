#!/bin/bash
# Build a universal app with no Go runtime dependency on the user's Mac.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p bin
out=$(mktemp -d "$PWD/bin/mac.XXXXXXXX")
app="$out/OpenDrive.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$out/OpenDrive.iconset"
cp macos/Info.plist "$app/Contents/"
cp ../LICENSE "$app/Contents/Resources/"
plutil -lint "$app/Contents/Info.plist"
swift macos/icon.swift "$out/OpenDrive.iconset"
iconutil -c icns "$out/OpenDrive.iconset" -o "$app/Contents/Resources/OpenDrive.icns"

origin=${OPENDRIVE_ORIGIN:-}
if [[ -n "$origin" && ! "$origin" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]]; then
  echo 'OPENDRIVE_ORIGIN must be an HTTPS origin' >&2
  exit 1
fi
export MACOSX_DEPLOYMENT_TARGET=13.0
for arch in arm64 amd64; do
  CGO_ENABLED=1 GOOS=darwin GOARCH="$arch" go build -trimpath \
    -ldflags "-s -w -X main.trustedOrigin=$origin" -o "$out/$arch" ./cmd/opendrive-mac
done
lipo -create "$out/arm64" "$out/amd64" -output "$app/Contents/MacOS/OpenDrive"
arches=$(lipo -archs "$app/Contents/MacOS/OpenDrive")
[[ " $arches " == *" arm64 "* && " $arches " == *" x86_64 "* ]] || exit 1
if [[ -n "${SIGN_IDENTITY:-}" ]]; then
  codesign --force --options runtime --timestamp --sign "$SIGN_IDENTITY" "$app"
else
  codesign --force --sign - "$app"
fi
codesign --verify --strict --verbose=2 "$app"
if [[ -n "${NOTARY_PROFILE:-}" ]]; then
  : "${SIGN_IDENTITY:?Set a Developer ID Application signing identity}"
  ditto -c -k --keepParent "$app" "$out/submission.zip"
  xcrun notarytool submit "$out/submission.zip" --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$app"
  xcrun stapler validate "$app"
  spctl --assess -t execute -vv "$app"
  ditto -c -k --keepParent "$app" "$out/OpenDrive-Mac.zip"
  shasum -a 256 "$out/OpenDrive-Mac.zip"
fi
echo "Application: $app"
