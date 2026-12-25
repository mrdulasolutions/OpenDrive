#!/bin/bash
# Publish both assets together. A non-Mac release must use --latest=false.
set -euo pipefail
if [[ $# -ne 1 ]]; then
  echo 'Usage: bash cli/macos/publish.sh <release-directory>' >&2
  exit 1
fi
release=$(cd "$1" && pwd)
cd "$(dirname "$0")/.."
repo=mrdulasolutions/OpenDrive
sha=$(git rev-parse HEAD)
version=$(plutil -extract CFBundleShortVersionString raw macos/Info.plist)
build=$(plutil -extract CFBundleVersion raw macos/Info.plist)
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$build" =~ ^[0-9]+$ ]]
if [[ -n $(git status --porcelain) || "$(gh api "repos/$repo/commits/main" --jq .sha)" != "$sha" ]]; then
  echo "Publish from a clean checkout of the current upstream main commit." >&2
  exit 1
fi
previous=$(gh api "repos/$repo/releases/latest" --jq .tag_name)
old_build=$(gh api "repos/$repo/contents/cli/macos/Info.plist?ref=$previous" \
  -H 'Accept: application/vnd.github.raw+json' | plutil -extract CFBundleVersion raw -)
if (( build <= old_build )); then
  echo "Increment CFBundleVersion above $old_build before releasing." >&2
  exit 1
fi
sparkle=$(bash macos/sparkle.sh)
bash macos/verify-release.sh "$sparkle" "$release"
extracted=$(mktemp -d "$PWD/bin/verify.XXXXXXXX")
ditto -x -k "$release/OpenDrive-Mac.zip" "$extracted"
app="$extracted/OpenDrive.app"
codesign --verify --deep --strict "$app"
xcrun stapler validate "$app"
spctl --assess -t execute -vv "$app"
arches=$(lipo -archs "$app/Contents/MacOS/OpenDrive")
[[ " $arches " == *" arm64 "* && " $arches " == *" x86_64 "* ]] || { echo "Expected a universal app." >&2; exit 1; }
sum=$(shasum -a 256 "$release/OpenDrive-Mac.zip" | awk '{print $1}')
gh release create "mac-v$version" "$release/OpenDrive-Mac.zip" "$release/appcast.xml" \
  --repo "$repo" --target "$sha" --latest --title "OpenDrive for Mac $version" \
  --notes "Download OpenDrive-Mac.zip for macOS 13 or later, on Apple silicon or Intel.

This release fixes first-time login registration on Macs with no existing login item. OpenDrive can reconnect saved drives under Finder Locations after you log in. Choose Mount drive in the web app and turn on Reconnect at login for each drive you want to keep. The menu bar lets you open the web app, open or eject drives, reconnect and forget saved access. Temporary connections still last up to 12 hours.

OpenDrive 1.1 and later checks for signed updates daily and installs when all drives are ejected. Use the drive icon in the menu bar to check manually or turn off automatic updates. Users of 1.0.x need to eject their drives and replace the app once.

Licensed under Apache 2.0. Copyright 2026 MR Dula Enterprise, LLC d/b/a Carolina SI/AI.

ZIP SHA-256 $sum"
