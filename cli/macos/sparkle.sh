#!/bin/bash
# Run from cli/. Pin the framework and signing tools to one upstream release.
set -euo pipefail
version=2.11.1
digest=d1ab0b72bb04127d1bc3c530a65521a69399149c772d18937e4b5a18a73ade98
mkdir -p bin
archive="$PWD/bin/Sparkle-$version.tar.xz"
if [[ ! -f "$archive" ]]; then
  download=$(mktemp "$PWD/bin/download.XXXXXXXX")
  trap 'rm -f "$download"' EXIT
  curl --proto '=https' --proto-redir '=https' --fail --location --silent --show-error --retry 3 \
    "https://github.com/sparkle-project/Sparkle/releases/download/$version/Sparkle-$version.tar.xz" -o "$download"
  echo "$digest  $download" | shasum -a 256 -c - >&2
  mv "$download" "$archive"
fi
echo "$digest  $archive" | shasum -a 256 -c - >&2
out=$(mktemp -d "$PWD/bin/sparkle.XXXXXXXX")
tar -xf "$archive" -C "$out" ./bin ./LICENSE ./Sparkle.framework
echo "$out"
