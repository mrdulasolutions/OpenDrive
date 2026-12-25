#!/bin/bash
# Called by build.sh after stapling. Sign the final bytes users download.
set -euo pipefail
cd "$(dirname "$0")/.."
tools="$1/bin"
release="$2"
account=$(plutil -extract CFBundleIdentifier raw macos/Info.plist)
version=$(plutil -extract CFBundleShortVersionString raw macos/Info.plist)
if [[ "$("$tools/generate_keys" --account "$account" -p)" != "$(plutil -extract SUPublicEDKey raw macos/Info.plist)" ]]; then
  echo "The update key in Keychain does not match this app." >&2
  exit 1
fi
"$tools/generate_appcast" --account "$account" --maximum-deltas 0 \
  --download-url-prefix "https://github.com/mrdulasolutions/OpenDrive/releases/download/mac-v$version/" \
  -o "$release/appcast.xml" "$release"
bash macos/verify-release.sh "$1" "$release"
